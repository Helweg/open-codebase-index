import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const gatewayEnv = "OCBI_EMBEDDING_METRICS_PUSHGATEWAY";

export async function telemetryFixture() {
  const root = await mkdtemp(join(tmpdir(), "ocbi-telemetry-project-canary-"));
  const children = new Set();
  const servers = [];
  const wire = new EventEmitter();
  const requests = [];
  const pushes = [];
  let projectCount = 0;
  const backend = [];
  const collector = [];

  async function listen(receipts, plan, defaultReply) {
    const server = createServer(async (req, res) => {
      try {
        const body = Buffer.concat(await Array.fromAsync(req)).toString();
        const reply = (status, data, headers) => res.writeHead(status, headers).end(data);
        const receipt = { method: req.method, path: req.url, headers: req.headers, body, reply, received: performance.now(), response: res };
        receipts.push(receipt);
        wire.emit("receipt");
        (plan.shift() ?? defaultReply)(receipt);
      } catch {
        res.destroy();
      }
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    servers.push(server);
    await listening;
    return `http://127.0.0.1:${server.address().port}`;
  }
  function embed(receipt) {
    const { input } = JSON.parse(receipt.body);
    receipt.reply(200, JSON.stringify({ data: input.map(() => ({ embedding: [0.1, 0.2, 0.3, 0.4] })) }), { "Content-Type": "application/json" });
  }
  const provider = await listen(requests, backend, embed);
  const gateway = await listen(pushes, collector, ({ reply }) => reply(200, "collector-body-canary"));

  async function project(count, options = {}) {
    const path = join(root, `project-${++projectCount}`);
    const config = join(path, ".codebase-index");
    await mkdir(config, { recursive: true });
    for (let i = 1; i <= count; i++) {
      await writeFile(join(path, `file${i}.ts`), `export function sourceCanary${i}() { return ${i}; }\n`);
    }
    const configPath = join(config, "config.json");
    await writeFile(configPath, JSON.stringify({
      embeddingProvider: "custom", embeddingFallback: false, include: ["**/*.ts"],
      ...options.config,
      customProvider: { baseUrl: `${provider}/provider-path-canary/v1`, apiKey: "provider-key-canary", model: "model-canary", dimensions: 4,
        maxTokens: 4096, maxBatchSize: 2, concurrency: 1, requestIntervalMs: 0, timeoutMs: 2000, ...options.customProvider },
      indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false, retries: 0, retryDelayMs: 1, ...options.indexing },
    }));
    return { path, configPath, sourceArgs: ["--project", path, "--config", configPath] };
  }

  function launch(command, args, path, target = gateway, extra = {}) {
    const env = { ...process.env, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: join(root, "global"), NODE_PATH: "", NODE_OPTIONS: "" };
    for (const key of Object.keys(env)) {
      if (/proxy|^OLLAMA_HOST$|^OCBI_EMBEDDING_METRICS_/i.test(key)) delete env[key];
    }
    if (target !== null) env[gatewayEnv] = target;
    Object.assign(env, extra);
    const child = spawn(command, args, { cwd: path, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stop = setTimeout(() => child.kill("SIGKILL"), 25_000).unref();
    const result = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr })).finally(() => clearTimeout(stop));
    void result.catch(() => {});
    const proc = { child, result };
    children.add(proc);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (value) => { stdout += value; });
    child.stderr.setEncoding("utf8").on("data", (value) => { stderr += value; });
    child.stdin.on("error", () => {});
    return proc;
  }

  async function next(receipts, index, timeout = 15_000) {
    const signal = AbortSignal.timeout(timeout);
    while (receipts.length <= index) await once(wire, "receipt", { signal });
    return receipts[index];
  }

  async function mcp(proc) {
    const messages = new Map();
    const lines = createInterface({ input: proc.child.stdout });
    const invalid = [];
    lines.on("line", (line) => {
      let message;
      try { message = JSON.parse(line); } catch { invalid.push(line); return; }
      if (message.jsonrpc !== "2.0") invalid.push(line);
      if (message.id !== undefined) messages.get(message.id)?.(message);
    });
    let id = 0;
    const send = (message) => proc.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    async function request(method, params, timeout = 8000) {
      const current = ++id;
      const { promise, resolve, reject } = Promise.withResolvers();
      const timer = setTimeout(() => reject(new Error(`No MCP response to ${method}`)), timeout);
      messages.set(current, resolve);
      send({ id: current, method, params });
      try {
        const message = await Promise.race([promise, proc.result.then(({ stderr, code }) => { throw new Error(`MCP exited ${code}: ${stderr}`); })]);
        assert.equal(message.error, undefined, JSON.stringify(message));
        return message.result;
      } finally {
        clearTimeout(timer);
        messages.delete(current);
      }
    }
    const initialized = await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ocbi-telemetry-fixture", version: "1" } });
    assert.ok(initialized.serverInfo);
    send({ method: "notifications/initialized" });
    return { request, invalid, index: (args = {}) => request("tools/call", { name: "index_codebase", arguments: args }) };
  }

  async function close() {
    for (const proc of children) {
      proc.child.stdin.end();
      if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill("SIGKILL");
    }
    await Promise.allSettled(Array.from(children, ({ result }) => result));
    await Promise.all(servers.map((server) => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      return closed;
    }));
    await rm(root, { force: true, recursive: true });
  }

  return { root, provider, gateway, requests, pushes, backend, collector, embed, project, launch, mcp, next, close };
}