import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as flushMicrotasks, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gatewayEnv, telemetryFixture } from "./fixtures/embedding-telemetry.mjs";
import { createEmbeddingProvider } from "../src/embeddings/provider.js";
import { CustomEmbeddingProvider } from "../src/embeddings/providers/custom.js";
import { GoogleEmbeddingProvider } from "../src/embeddings/providers/google.js";
import { OllamaEmbeddingProvider } from "../src/embeddings/providers/ollama.js";
import { OpenAIEmbeddingProvider } from "../src/embeddings/providers/openai.js";
import { startEmbeddingRequestTelemetry, type EmbeddingTelemetrySession } from "../src/embeddings/request-metrics.js";

const dist = process.env.OCBI_TEST_DIST ?? fileURLToPath(new URL("../dist/", import.meta.url));
const items = "ocbi_embedding_request_items";
const duration = "ocbi_embedding_request_duration_seconds";

function inspectSnapshot(body: string) {
  const values = new Map<string, number>();
  const metadata = [];
  expect(body.endsWith("\n")).toBe(true);
  for (const line of body.slice(0, -1).split("\n")) {
    if (line.startsWith("#")) { metadata.push(line); continue; }
    const match = /^(ocbi_embedding_request_(?:items_(?:bucket|sum|count|max)|duration_seconds_(?:bucket|sum|count)))\{provider="(custom|openai|google|ollama)"(?:,outcome="(success|error|timeout|cancelled)")?(?:,le="(\d+(?:\.\d+)?|\+Inf)")?\} (\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/.exec(line);
    expect(match, line).not.toBeNull();
    if (!match) throw new Error("Unrecognized metric sample");
    const [, metric, provider, outcome, bound, value] = match;
    expect([items, duration].some((prefix) => metric.startsWith(`${prefix}_`))).toBe(true);
    expect(["custom", "openai", "google", "ollama"]).toContain(provider);
    expect(metric.startsWith(duration)).toBe(outcome !== undefined);
    if (outcome) expect(["success", "error", "timeout", "cancelled"]).toContain(outcome);
    expect(metric.endsWith("_bucket")).toBe(bound !== undefined);
    const key = line.slice(0, line.lastIndexOf(" "));
    expect(values.has(key), key).toBe(false);
    expect(Number.isFinite(Number(value))).toBe(true);
    values.set(key, Number(value));
  }
  expect(metadata).toEqual([
    `# HELP ${items} Input items per embedding provider attempt.`,
    `# TYPE ${items} histogram`,
    `# HELP ${items}_max Largest observed input count per embedding provider attempt in this process.`,
    `# TYPE ${items}_max gauge`,
    `# HELP ${duration} Seconds spent on an embedding provider attempt.`,
    `# TYPE ${duration} histogram`,
  ]);
  const expectedItems = [...Array.from({ length: 129 }, (_, index) => String(index)), "256", "512", "1024", "+Inf"];
  const expectedSeconds = ["0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1", "2.5", "5", "10", "30", "120", "+Inf"];
  let expectedSamples = 0;
  for (const key of values.keys()) {
    if (!key.includes("_count{")) continue;
    const [metric, labels] = key.split("_count{");
    const buckets = [...values.keys()].filter((sample) => sample.startsWith(`${metric}_bucket{${labels.slice(0, -1)},`));
    const bounds = buckets.map((sample) => sample.match(/le="([^"]+)"/)?.[1]);
    expect(bounds).toEqual(metric === items ? expectedItems : expectedSeconds);
    const counts = buckets.map((sample) => values.get(sample)!);
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeGreaterThanOrEqual(counts[i - 1]);
    expect(counts.at(-1)).toBe(values.get(key));
    expect(values.get(`${metric}_sum{${labels}`)).toBeGreaterThanOrEqual(0);
    if (metric === items) {
      expect(values.has(`${metric}_max{${labels}`)).toBe(true);
      const completed = [...values].filter(([key]) => key.startsWith(`${duration}_count{${labels.slice(0, -1)},`))
        .reduce((sum, [, count]) => sum + count, 0);
      expect(completed).toBeLessThanOrEqual(values.get(key)!);
    } else {
      expect(values.has(`${items}_count{${labels.split(",")[0]}}`)).toBe(true);
    }
    expectedSamples += buckets.length + (metric === items ? 3 : 2);
  }
  expect(values.size).toBe(expectedSamples);
  return values;
}

function totals(body: string, provider: string, count: number, sum: number, maximum: number, outcomes: Record<string, number>) {
  const samples = inspectSnapshot(body);
  const label = `provider="${provider}"`;
  expect(samples.get(`${items}_count{${label}}`)).toBe(count);
  expect(samples.get(`${items}_sum{${label}}`)).toBe(sum);
  expect(samples.get(`${items}_max{${label}}`)).toBe(maximum);
  for (const outcome of ["success", "error", "timeout", "cancelled"]) {
    expect(samples.get(`${duration}_count{${label},outcome="${outcome}"}`) ?? 0).toBe(outcomes[outcome] ?? 0);
  }
  return samples;
}

describe("embedding request Pushgateway telemetry", () => {
  let fixture: Awaited<ReturnType<typeof telemetryFixture>>;
  let recorder: EmbeddingTelemetrySession | undefined;
  beforeEach(async () => { fixture = await telemetryFixture(); });
  afterEach(async () => {
    try {
      await recorder?.close();
    } finally {
      recorder = undefined;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fixture.close();
    }
  });

  function cli(project: { path: string; sourceArgs: string[] }, target?: string | null, tail: string[] = []) {
    return fixture.launch(process.execPath, [join(dist, "cbi.js"), "index", "--host", "jcode", ...project.sourceArgs, ...tail], project.path, target);
  }

  function stdio(project: { path: string; sourceArgs: string[] }, idle = "0") {
    return fixture.launch(process.execPath, [join(dist, "cli.js"), "--host", idle === "0" ? "jcode" : "codex", "--mcp-idle-timeout", idle, ...project.sourceArgs], project.path);
  }

  it.each(["cbi.js", "cli.js"])("holds %s index exit for the completed final snapshot ACK", async (binary) => {
    const project = await fixture.project(1);
    fixture.backend.push(() => {});
    fixture.collector.push(() => {});
    const run = fixture.launch(process.execPath, [join(dist, binary), "index", "--host", "jcode", ...project.sourceArgs], project.path);
    const request = await fixture.next(fixture.requests, 0);
    expect(JSON.parse(request.body).input).toHaveLength(1);
    expect(fixture.pushes).toHaveLength(0);
    fixture.embed(request);
    const push = await Promise.race([
      fixture.next(fixture.pushes, 0),
      run.result.then(({ code, stderr }) => { throw new Error(`CLI exited before final Pushgateway delivery (${code}): ${stderr}`); }),
    ]);
    expect(push.method).toBe("PUT");
    expect(push.path).toBe("/metrics/job/ocbi_index");
    expect(push.body).toContain('ocbi_embedding_request_items_count{provider="custom"} 1\n');
    expect(push.body).toContain('ocbi_embedding_request_items_sum{provider="custom"} 1\n');
    expect(push.body).toContain('ocbi_embedding_request_items_max{provider="custom"} 1\n');
    expect(push.body).toContain('ocbi_embedding_request_duration_seconds_count{provider="custom",outcome="success"} 1\n');
    // Deliberately keep the complete request unacknowledged for a bounded window.
    expect(await Promise.race([run.result.then(() => "exited"), delay(100, "still running")])).toBe("still running");
    push.reply(200, "");
    const result = await run.result;
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("1 new chunks embedded");
    expect(result.stdout).not.toContain("ocbi_embedding_request_");
    expect(fixture.pushes).toHaveLength(1);
  });

  async function launchResolverFixture(scenario: "stall" | "ipc" | "invalid-only" | "debug") {
    const project = await fixture.project(1);
    const target = new URL(fixture.gateway);
    target.hostname = scenario === "stall" ? "stalled-collector.test" : "localhost";
    const marker = join(fixture.root, "dns-started");
    const preload = fileURLToPath(new URL("./fixtures/telemetry-dns-stall.mjs", import.meta.url));
    const launcherOptions = scenario === "debug"
      ? "--inspect=127.0.0.1:0 --dns-result-order=ipv4first --import=data:text/javascript,globalThis.ocbiLauncherPreload%3Dtrue "
      : "";
    const runtimeArgs = scenario === "debug" ? ["--no-network-family-autoselection"] : [];
    const run = fixture.launch(process.execPath, [...runtimeArgs, join(dist, "cbi.js"), "index", "--host", "jcode", ...project.sourceArgs],
      project.path, target.origin, {
        NODE_OPTIONS: `${launcherOptions}--import ${JSON.stringify(preload)}`,
        OCBI_TEST_DNS_MARKER: marker,
        OCBI_TEST_DNS_SCENARIO: scenario,
      });
    return { run, target, marker };
  }

  it("bounds actual one-shot CLI exit when collector hostname lookup stalls", async () => {
    const { run, target, marker } = await launchResolverFixture("stall");
    const { pid } = await vi.waitFor(async () => JSON.parse(await readFile(marker, "utf8")), { timeout: 6000 });
    expect(Number.isInteger(pid)).toBe(true);
    expect(pid).not.toBe(run.child.pid);
    // The test resolver is referenced for 10 s; measure after lookup dispatch.
    const result = await Promise.race([run.result, delay(2500, undefined, { ref: false })]);
    expect(result, "CLI was still alive after its collector deadline").toBeDefined();
    expect(result?.code).toBe(0);
    expect(result?.stdout).toContain("1 new chunks embedded");
    expect(result?.stderr).toContain("Could not publish embedding request telemetry.");
    expect(result?.stderr).not.toContain(target.hostname);
    expect(fixture.pushes).toHaveLength(0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });

  it("collects after unrelated and malformed resolver IPC before the real reply", async () => {
    const { run, target } = await launchResolverFixture("ipc");
    const result = await run.result;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("1 new chunks embedded");
    expect(fixture.pushes).toHaveLength(1);
    expect(fixture.pushes[0].headers.host).toBe(target.host);
    totals(fixture.pushes[0].body, "custom", 1, 1, 1, { success: 1 });
  });

  it("preserves indexing if the resolver exits without a valid reply", async () => {
    const { run, marker } = await launchResolverFixture("invalid-only");
    const result = await run.result;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("1 new chunks embedded");
    expect(result.stderr).toContain("Could not publish embedding request telemetry.");
    expect(fixture.pushes).toHaveLength(0);
    const { pid } = JSON.parse(await readFile(marker, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });

  it("resolves with the launcher's DNS order but without its inspector and preloads", async () => {
    const { run, target, marker } = await launchResolverFixture("debug");
    const result = await run.result;
    expect(result.code, result.stderr).toBe(0);
    const launcher = JSON.parse(await readFile(`${marker}-launcher`, "utf8"));
    const helper = JSON.parse(await readFile(marker, "utf8"));
    expect(launcher).toMatchObject({ pid: run.child.pid, inspector: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:/), launcherPreload: true });
    expect(helper.pid).not.toBe(launcher.pid);
    expect(helper).toMatchObject({ inspector: null, launcherPreload: false, order: "ipv4first" });
    expect(fixture.pushes).toHaveLength(1);
    expect(fixture.pushes[0].headers.host).toBe(target.host);
    totals(fixture.pushes[0].body, "custom", 1, 1, 1, { success: 1 });
  });

  it("collects over a normally resolved hostname with the original Host header", async () => {
    const project = await fixture.project(1);
    const target = new URL(fixture.gateway);
    target.hostname = "localhost";
    expect((await cli(project, target.origin).result).code).toBe(0);
    expect(fixture.pushes).toHaveLength(1);
    expect(fixture.pushes[0].headers.host).toBe(target.host);
    totals(fixture.pushes[0].body, "custom", 1, 1, 1, { success: 1 });
  });

  it("counts split batches and replays on the wire, without exposing labels or payload canaries", async () => {
    const cold = await fixture.project(3);
    expect((await cli(cold).result).code).toBe(0);
    expect(fixture.requests.map(({ body }) => JSON.parse(body).input.length)).toEqual([2, 1]);
    totals(fixture.pushes[0].body, "custom", 2, 3, 2, { success: 2 });
    fixture.requests.length = 0;
    fixture.backend.push(fixture.embed, ({ reply }) => reply(503, "provider-error-canary"));
    const retry = await fixture.project(3, { indexing: { retries: 1 } });
    const output = await cli(retry).result;
    expect(output.code).toBe(0);
    expect(output.stdout).toContain("3 new chunks embedded");
    const status = await fixture.launch(process.execPath, [join(dist, "cbi.js"), "status", "--host", "jcode", ...retry.sourceArgs], retry.path).result;
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("Active branch catalog state: ready");
    const { requests, pushes } = fixture;
    expect(requests.map(({ body }) => JSON.parse(body).input.length)).toEqual([2, 1, 2, 1]);
    expect(requests.map(({ response }) => response.statusCode)).toEqual([200, 503, 200, 200]);
    expect(requests[0].body).toBe(requests[2].body);
    expect(requests[1].body).toBe(requests[3].body);
    expect(requests[0].headers.authorization).toBe("Bearer provider-key-canary");
    expect(requests[0].body).toContain("sourceCanary");
    expect(requests[0].path).toBe("/provider-path-canary/v1/embeddings");
    const snapshot = pushes[1];
    const stats = totals(snapshot.body, "custom", 4, 6, 2, { success: 3, error: 1 });
    expect([0, 1, 2, 128].map((bound) => stats.get(`${items}_bucket{provider="custom",le="${bound}"}`))).toEqual([0, 2, 4, 4]);
    expect(snapshot.path).toBe("/metrics/job/ocbi_index");
    expect(snapshot.method).toBe("PUT");
    expect(Object.keys(snapshot.headers).sort()).toEqual(["connection", "content-length", "content-type", "host"]);
    expect(snapshot.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(Number(snapshot.headers["content-length"])).toBe(Buffer.byteLength(snapshot.body));
    for (const canary of ["provider-key-canary", "provider-path-canary", "provider-error-canary", "collector-body-canary", "sourceCanary", "model-canary", fixture.root, fixture.provider, fixture.gateway]) {
      expect(snapshot.body).not.toContain(canary);
    }
    const normalOutput = (text: string) => text.replace(/Duration: \d+\.\ds/g, "Duration: <elapsed>");
    const wire = () => fixture.requests.map(({ method, path, headers, body }) => ({ method, path, headers, body }));
    const baseline = wire();
    for (const target of [null, ""]) {
      fixture.requests.length = 0;
      fixture.backend.push(fixture.embed, ({ reply }) => reply(503, "provider-error-canary"));
      const disabled = await fixture.project(3, { indexing: { retries: 1 }, config: { [gatewayEnv]: fixture.gateway } });
      const result = await cli(disabled, target).result;
      expect(result.code).toBe(0);
      expect(normalOutput(result.stdout)).toBe(normalOutput(output.stdout));
      expect(wire()).toEqual(baseline);
      expect(pushes).toHaveLength(2);
    }
  });

  it("indexes a distinct file with an already cached vector and sends no new PUT", async () => {
    const project = await fixture.project(1);
    expect((await cli(project).result).code).toBe(0);
    await copyFile(join(project.path, "file1.ts"), join(project.path, "same.ts"));
    const repeat = await cli(project).result;
    expect(repeat.code).toBe(0);
    expect(repeat.stdout).toContain("1 new chunks embedded");
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.pushes).toHaveLength(1);
  });

  it("does not advance telemetry for cache reuse within a live MCP worker", async () => {
    const project = await fixture.project(1);
    const run = stdio(project);
    const client = await fixture.mcp(run);
    expect((await client.index()).isError).not.toBe(true);
    await copyFile(join(project.path, "file1.ts"), join(project.path, "same.ts"));
    const repeat = await client.index();
    expect(repeat.isError).not.toBe(true);
    expect(JSON.stringify(repeat)).toContain("1 new chunks embedded");
    expect(fixture.requests).toHaveLength(1);
    run.child.stdin.end();
    expect((await run.result).code).toBe(0);
    expect(fixture.pushes).toHaveLength(1);
    expect(fixture.pushes[0].path).toBe("/metrics/job/ocbi_mcp");
    totals(fixture.pushes[0].body, "custom", 1, 1, 1, { success: 1 });
  });

  it.each(["invalid-origin", "userinfo", "redirect", "rejection", "no-ack"])("preserves index delivery on collector %s", async (failure) => {
    const project = await fixture.project(1);
    let target: string | undefined;
    if (failure === "invalid-origin") target = `${fixture.gateway}/url-canary?query=secret`;
    else if (failure === "userinfo") target = fixture.gateway.replace("://", "://credential-canary@");
    else if (failure === "redirect") fixture.collector.push(({ reply }) => reply(307, "collector-canary", { Location: `${fixture.provider}/trap` }));
    else if (failure === "rejection") fixture.collector.push(({ reply }) => reply(503, "collector-canary"));
    else fixture.collector.push(() => {});
    const run = cli(project, target);
    let received: number | undefined;
    if (failure === "no-ack") received = (await fixture.next(fixture.pushes, 0)).received;
    const result = await run.result;
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("1 new chunks embedded");
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0].method).toBe("POST");
    expect(fixture.pushes).toHaveLength(target ? 0 : 1);
    expect(result.stderr.match(/\[codebase-index\] (?:Could not publish embedding request telemetry|Invalid embedding request telemetry collector origin)\./g)).toHaveLength(1);
    for (const canary of ["collector-canary", "credential-canary", "url-canary", fixture.gateway]) expect(result.stderr).not.toContain(canary);
    if (received !== undefined) {
      expect(performance.now() - received).toBeGreaterThan(750);
      expect(performance.now() - received).toBeLessThan(2500);
    }
  });

  it.each(["error", "timeout"] as const)("classifies a failed index attempt as %s without masking the indexing result", async (failure) => {
    const project = await fixture.project(1, { customProvider: { timeoutMs: 200 } });
    fixture.backend.push(({ response, reply }) => {
      if (failure === "error") reply(200, '{"data":[{"embedding":[1]}]}', { "Content-Type": "application/json" });
      else {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write("{");
      }
    });
    fixture.collector.push(({ reply }) => reply(503, "collector-canary"));
    const enabled = await cli(project).result;
    totals(fixture.pushes[0].body, "custom", 1, 1, 1, { [failure]: 1 });
    const control = await fixture.project(1, { customProvider: { timeoutMs: 200 } });
    fixture.backend.push(({ response, reply }) => {
      if (failure === "error") reply(200, '{"data":[{"embedding":[1]}]}', { "Content-Type": "application/json" });
      else {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write("{");
      }
    });
    const disabled = await cli(control, null).result;
    expect(enabled.code).toBe(disabled.code);
    expect(enabled.stdout).toContain("failed to embed");
    expect(disabled.stdout).toContain("failed to embed");
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.pushes).toHaveLength(1);
  });

  it.each(["ack", "no-ack"] as const)("keeps stdio live and bounds shutdown with a periodic PUT awaiting %s", async (decision) => {
    const project = await fixture.project(1);
    fixture.collector.push(() => {});
    const run = stdio(project);
    const client = await fixture.mcp(run);
    expect((await client.index()).isError).not.toBe(true);
    const earlier = await fixture.next(fixture.pushes, 0);
    expect(earlier.path).toBe("/metrics/job/ocbi_mcp");
    totals(earlier.body, "custom", 1, 1, 1, { success: 1 });
    await writeFile(join(project.path, "file2.ts"), "export function second() { return 2; }\n");
    expect((await client.index()).isError).not.toBe(true);
    expect(fixture.requests).toHaveLength(2);
    expect(earlier.response.destroyed).toBe(false);
    run.child.stdin.end();
    if (decision === "ack") {
      // Hold the earlier ACK across EOF and reject a competing final PUT.
      expect(await Promise.race([run.result.then(() => "exited"), delay(100, "still running")])).toBe("still running");
      expect(fixture.pushes).toHaveLength(1);
      earlier.reply(200, "");
      const final = await fixture.next(fixture.pushes, 1, 3000);
      totals(final.body, "custom", 2, 2, 1, { success: 2 });
    }
    expect((await run.result).code).toBe(0);
    expect(fixture.pushes).toHaveLength(decision === "ack" ? 2 : 1);
    expect(performance.now() - earlier.received).toBeLessThan(2500);
    expect(client.invalid).toEqual([]);
  }, 20_000);

  it("finalizes an idle Codex engine and starts the next engine with fresh metrics", async () => {
    const project = await fixture.project(1);
    const run = stdio(project, "1");
    const client = await fixture.mcp(run);
    expect((await client.index()).isError).not.toBe(true);
    const first = await fixture.next(fixture.pushes, 0, 5000);
    expect(first.path).toBe("/metrics/job/ocbi_mcp");
    totals(first.body, "custom", 1, 1, 1, { success: 1 });
    await writeFile(join(project.path, "file2.ts"), "export function second() { return 2; }\n");
    expect((await client.index()).isError).not.toBe(true);
    const next = await fixture.next(fixture.pushes, 1, 5000);
    totals(next.body, "custom", 1, 1, 1, { success: 1 });
    run.child.stdin.end();
    expect((await run.result).code).toBe(0);
    expect(fixture.pushes).toHaveLength(2);
    expect(client.invalid).toEqual([]);
  });

  it("excludes structural, estimate-only, dry-run, and history-only paths", async () => {
    const project = await fixture.project(1);
    for (const flag of ["--estimate-only", "--dry-run"]) expect((await cli(project, undefined, [flag]).result).code).toBe(0);
    const structural = await fixture.project(1, { indexing: { mode: "structural" } });
    expect((await cli(structural).result).code).toBe(0);
    const history = fixture.launch(process.execPath, [join(dist, "cli.js"), "--history-only", "--project", project.path, "--host", "jcode"], project.path);
    await fixture.mcp(history);
    history.child.stdin.end();
    expect((await history.result).code).toBe(0);
    expect(fixture.requests).toHaveLength(0);
    expect(fixture.pushes).toHaveLength(0);
  });

  it("reports distinct HTTP shapes, legacy Ollama and truncation attempts, and cross-provider replica replays", async () => {
    vi.stubEnv(gatewayEnv, fixture.gateway);
    const session = recorder = startEmbeddingRequestTelemetry("ocbi_index")!;
    const credentials = { baseUrl: fixture.provider };
    const limits = { dimensions: 4, maxTokens: 4096 };
    const texts = Array.from({ length: 21 }, (_, i) => `text${i}`);
    const google = new GoogleEmbeddingProvider({ provider: "google", ...credentials }, { provider: "google", model: "gemini-embedding-001", taskAble: true, ...limits });
    const googleReply = ({ body, reply }: (typeof fixture.requests)[number]) =>
      reply(200, JSON.stringify({ embeddings: JSON.parse(body).requests.map(() => ({ values: [0.1, 0.2, 0.3, 0.4] })) }));
    fixture.backend.push(googleReply, googleReply);
    expect((await google.embedBatch(texts)).embeddings).toHaveLength(21);
    expect(fixture.requests.slice(0, 2).map(({ body }) => JSON.parse(body).requests.length).sort((a, b) => a - b)).toEqual([1, 20]);

    const openai = new OpenAIEmbeddingProvider({ provider: "openai", ...credentials }, { provider: "openai", model: "text-embedding-3-small", ...limits });
    const openaiReply = ({ body, reply }: (typeof fixture.requests)[number]) =>
      reply(200, JSON.stringify({ usage: { total_tokens: 4 }, data: JSON.parse(body).input.map(() => ({ embedding: [0.1, 0.2, 0.3, 0.4] })) }));
    fixture.backend.push(openaiReply);
    expect((await openai.embedBatch(["a", "b"])).embeddings).toHaveLength(2);
    expect(JSON.parse(fixture.requests[2].body).input).toHaveLength(2);

    const legacy = ({ reply }: (typeof fixture.requests)[number]) => reply(200, '{"embedding":[0.1,0.2,0.3,0.4]}');
    const ollama = new OllamaEmbeddingProvider({ provider: "ollama", ...credentials }, { provider: "ollama", model: "nomic-embed-text", ...limits });
    fixture.backend.push(({ reply }) => reply(404, "unavailable"), legacy, legacy, legacy, legacy, legacy,
      ({ reply }) => reply(400, "context length"), legacy);
    await ollama.embedBatch(["a", "b", "c"]);
    await ollama.embedBatch(["d", "e"]);
    await ollama.embedDocument("x".repeat(1500));
    const ollamaWire = fixture.requests.slice(3);
    expect(ollamaWire.map(({ path }) => path)).toEqual(["/api/embed", ...Array(7).fill("/api/embeddings")]);
    expect(JSON.parse(ollamaWire[0].body).input).toHaveLength(3);
    expect(JSON.parse(ollamaWire.at(-1)!.body).prompt.length).toBeLessThan(1500);

    const replica = createEmbeddingProvider({
      provider: "openai", credentials: { provider: "openai", ...credentials },
      modelInfo: { provider: "openai", model: "text-embedding-3-small", ...limits },
    }, { provider: "custom", model: "text-embedding-3-small", dimensions: 4, baseUrl: `${fixture.provider}/replica`, maxTokens: 4096 });
    fixture.backend.push(({ reply }) => reply(503, "replica canary"), fixture.embed);
    await replica.embedBatch(["r1", "r2"]);
    const replay = fixture.requests.slice(-2);
    expect(replay.map(({ path }) => path)).toEqual(["/embeddings", "/replica/embeddings"]);
    expect(replay[0].body).toBe(replay[1].body);
    await session.close();
    expect(fixture.pushes).toHaveLength(1);
    const snapshot = fixture.pushes[0].body;
    totals(snapshot, "google", 2, 21, 20, { success: 2 });
    totals(snapshot, "openai", 2, 4, 2, { success: 1, error: 1 });
    totals(snapshot, "ollama", 8, 10, 3, { success: 6, error: 2 });
    totals(snapshot, "custom", 1, 2, 2, { success: 1 });
  });

  it("does not count the real discovery probe to an overridden Ollama host", async () => {
    const project = await fixture.project(1, { config: { embeddingProvider: "ollama", embeddingModel: "nomic-embed-text" } });
    fixture.backend.push(...Array.from({ length: 5 }, () => ({ path, reply }: (typeof fixture.requests)[number]) => {
      if (path === "/api/tags") reply(200, '{"models":[{"name":"nomic-embed-text"}]}');
      else if (path === "/api/embeddings") reply(200, JSON.stringify({ embedding: Array(768).fill(0.1) }));
      else reply(404, "");
    }));
    const result = await fixture.launch(process.execPath, [join(dist, "cbi.js"), "index", "--host", "jcode", ...project.sourceArgs],
      project.path, fixture.gateway, { OLLAMA_HOST: fixture.provider }).result;
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("1 new chunks embedded");
    expect(fixture.requests.some(({ method, path }) => method === "GET" && path === "/api/tags")).toBe(true);
    expect(fixture.requests.filter(({ method, path }) => method === "POST" && path === "/api/embeddings")).toHaveLength(1);
    totals(fixture.pushes[0].body, "ollama", 1, 1, 1, { success: 1 });
  });

  it("counts caller interruption once and neither dispatches on pre-abort nor counts an empty batch", async () => {
    vi.stubEnv(gatewayEnv, fixture.gateway);
    const session = recorder = startEmbeddingRequestTelemetry("ocbi_index")!;
    // Hold a real response past cancellation at the I/O seam. The provider's
    // operation race must settle even if the transport ignores its signal.
    const consumed = Promise.withResolvers<void>();
    const fetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await fetch(input, { ...init, signal: undefined });
      const json = response.json.bind(response);
      response.json = async () => {
        const body = await json();
        consumed.resolve();
        return body;
      };
      return response;
    });
    try {
      const custom = new CustomEmbeddingProvider({ provider: "custom", baseUrl: fixture.provider }, {
        provider: "custom", model: "custom", maxTokens: 4096, dimensions: 4, timeoutMs: 2000,
      });
      const signal = new AbortController();
      fixture.backend.push(() => {});
      const rejected = expect(custom.embedBatch(["cancel me"], { signal: signal.signal })).rejects.toThrow("cancelled");
      const held = await fixture.next(fixture.requests, 0);
      signal.abort();
      await rejected;
      fixture.embed(held);
      await consumed.promise;
      await flushMicrotasks();
      await expect(custom.embedBatch(["not dispatched"], { signal: signal.signal })).rejects.toThrow("cancelled");
      expect((await custom.embedBatch([])).embeddings).toEqual([]);
      expect(fixture.requests).toHaveLength(1);
    } finally {
      await session.close();
    }
    totals(fixture.pushes[0].body, "custom", 1, 1, 1, { cancelled: 1 });
  });
});