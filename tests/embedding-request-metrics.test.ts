import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const cwd = new URL("../", import.meta.url);
const model = "private-model-canary";
const apiKey = "private-credential-canary";
const source = "export function privateSourceCanary() { return 1; }\n";
const fileName = "private-file-canary.ts";
const projectName = "private-repo-canary";
const endpoint = "/private-endpoint-canary";
const itemsMetric = "ocbi_embedding_request_items";
const durationMetric = "ocbi_embedding_request_duration_seconds";

function samples(snapshot: string): Map<string, number> {
  const parsed = new Map<string, number>();
  for (const line of snapshot.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [metric, value] = line.split(" ");
    expect(metric).toMatch(/^ocbi_embedding_request_(?:items|duration_seconds)_(?:bucket|sum|count|max)\{provider="(?:custom|openai|ollama|google)",outcome="(?:success|failure)"(?:,le="(?:\d+(?:\.\d+)?|\+Inf)")?\}$/);
    expect(Number(value)).toBeGreaterThanOrEqual(0);
    expect(parsed.has(metric)).toBe(false);
    parsed.set(metric, Number(value));
  }
  return parsed;
}

function expectAttempts(
  metrics: Map<string, number>, outcome: "success" | "failure", count: number, items: number, max: number,
): void {
  const labels = `provider="custom",outcome="${outcome}"`;
  expect(metrics.get(`${itemsMetric}_count{${labels}}`)).toBe(count);
  expect(metrics.get(`${itemsMetric}_sum{${labels}}`)).toBe(items);
  expect(metrics.get(`${itemsMetric}_max{${labels}}`)).toBe(max);
  expect(metrics.get(`${itemsMetric}_bucket{${labels},le="+Inf"}`)).toBe(count);
  expect(metrics.get(`${durationMetric}_count{${labels}}`)).toBe(count);
  expect(metrics.get(`${durationMetric}_sum{${labels}}`)).toBeGreaterThan(0);
}

describe("embedding request metrics textfile", () => {
  let root: string;
  let project: string;
  let collectorDirectory: string;
  let textfile: string;
  let baseUrl: string;
  let provider: ReturnType<typeof createServer>;
  let failNext: boolean;
  let requests: { input: string[]; url: string | undefined; authorization: string | undefined }[];

  function childEnv(metricsFile: string | undefined): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "config-home"),
    };
    if (metricsFile === undefined) delete env.OCBI_EMBEDDING_METRICS_FILE;
    else env.OCBI_EMBEDDING_METRICS_FILE = metricsFile;
    return env;
  }

  function cliIndex(metricsFile: string | undefined) {
    return exec(process.execPath, ["--import", "tsx", "src/cbi.ts", "index", "--host", "codex", "--project", project], {
      cwd, env: childEnv(metricsFile), timeout: 10_000,
    });
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(join(tmpdir(), "ocbi-embedding-metrics-test-"));
    project = join(root, projectName);
    collectorDirectory = join(root, "collector");
    textfile = join(collectorDirectory, "ocbi.prom");
    fs.mkdirSync(collectorDirectory);
    fs.mkdirSync(join(project, ".codebase-index"), { recursive: true });
    fs.writeFileSync(join(project, fileName), source);
    requests = [];
    failNext = false;
    provider = createServer(async (request, response) => {
      try {
        const body = await Array.fromAsync(request, (chunk: Buffer) => chunk);
        const { input } = JSON.parse(Buffer.concat(body).toString()) as { input: string[] };
        requests.push({ input, url: request.url, authorization: request.headers.authorization });
        if (failNext) {
          failNext = false;
          response.writeHead(503).end("private-error-body-canary");
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          data: input.map(() => ({ embedding: [0.1, 0.2, 0.3, 0.4] })),
        }));
      } catch {
        response.writeHead(400).end();
      }
    });
    const listening = once(provider, "listening");
    provider.listen(0, "127.0.0.1");
    await listening;
    baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}${endpoint}`;
    fs.writeFileSync(join(project, ".codebase-index", "config.json"), JSON.stringify({
      embeddingProvider: "custom",
      customProvider: { baseUrl, apiKey, model, dimensions: 4, maxTokens: 4096, maxBatchSize: 3, requestIntervalMs: 0 },
      indexing: { watchFiles: false, requireProjectMarker: false, retries: 1, retryDelayMs: 1 },
      include: ["**/*.ts"],
    }));
  });

  afterEach(async () => {
    const closed = once(provider, "close");
    provider.close();
    provider.closeAllConnections();
    await closed;
    fs.rmSync(root, { force: true, recursive: true });
  });

  it("publishes a standalone CLI's last one-item request before the collector reads after exit", async () => {
    await cliIndex(textfile);
    const snapshot = fs.readFileSync(textfile, "utf8");
    expectAttempts(samples(snapshot), "success", 1, 1, 1);
    expect(requests.map(({ input }) => input.length)).toEqual([1]);
    expect(fs.readdirSync(collectorDirectory)).toEqual(["ocbi.prom"]);
  });

  it("exports separate three-item attempts for a real failed request and retry, and no attempts for a cache hit", async () => {
    fs.writeFileSync(join(project, "two.ts"), "export function second() { return 2; }\n");
    fs.writeFileSync(join(project, "three.ts"), "export function third() { return 3; }\n");
    failNext = true;
    await cliIndex(textfile);
    expect(requests.map(({ input }) => input.length)).toEqual([3, 3]);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0].authorization).toBe(`Bearer ${apiKey}`);
    expect(requests[0].url).toBe(`${endpoint}/embeddings`);
    expect(requests[0].input.join("\n")).toContain("privateSourceCanary");

    const snapshot = fs.readFileSync(textfile, "utf8");
    const metrics = samples(snapshot);
    for (const outcome of ["failure", "success"] as const) {
      expectAttempts(metrics, outcome, 1, 3, 3);
      const labels = `provider="custom",outcome="${outcome}"`;
      expect(metrics.get(`${itemsMetric}_bucket{${labels},le="2"}`)).toBe(0);
      expect(metrics.get(`${itemsMetric}_bucket{${labels},le="3"}`)).toBe(1);
    }
    for (const canary of [apiKey, model, baseUrl, endpoint, fileName, projectName, root, "privateSourceCanary", "private-error-body-canary"]) {
      expect(snapshot).not.toContain(canary);
    }

    fs.writeFileSync(join(project, "copied.ts"), source);
    const cacheRun = await cliIndex(textfile);
    expect(cacheRun.stdout).toContain("1 new chunks embedded.");
    expect(requests).toHaveLength(2);
    expect(samples(fs.readFileSync(textfile, "utf8")).size).toBe(0);
  });

  it("measures actual custom HTTP payloads when the provider splits one invocation", async () => {
    await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { CustomEmbeddingProvider } from './src/embeddings/providers/custom.ts';
      const provider = new CustomEmbeddingProvider({ provider: 'custom', baseUrl: process.argv[1] }, {
        provider: 'custom', model: 'test', dimensions: 4, maxTokens: 4096, maxBatchSize: 3, timeoutMs: 2000,
      });
      await provider.embedBatch(['one', 'two', 'three', 'four']);
      process.exit(0);
    `, baseUrl], { cwd, env: childEnv(textfile), timeout: 10_000 });
    expect(requests.map(({ input }) => input.length)).toEqual([3, 1]);
    expectAttempts(samples(fs.readFileSync(textfile, "utf8")), "success", 2, 4, 3);
  });

  it.each([undefined, ""])("does not export without opt-in (%s)", async (setting) => {
    await cliIndex(setting);
    expect(requests.map(({ input }) => input.length)).toEqual([1]);
    expect(fs.readdirSync(collectorDirectory)).toEqual([]);
  });

  it("does not fail indexing when the collector directory is missing", async () => {
    await cliIndex(join(root, "missing", "ocbi.prom"));
    expect(requests.map(({ input }) => input.length)).toEqual([1]);
    expect(fs.existsSync(join(root, "missing"))).toBe(false);
  });
});
