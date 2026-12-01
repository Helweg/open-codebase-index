import type { ChildProcess } from "child_process";
import type { AddressInfo } from "net";
import { fork } from "child_process";
import * as fs from "fs";
import { createServer, type Server, type ServerResponse } from "http";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { acquireIndexLock, releaseIndexLock } from "../src/indexer/index-lock.js";
import { Database, InvertedIndex, VectorStore } from "../src/native/index.js";
import { getBackgroundWorkerLeasePath } from "../src/utils/background-worker.js";

interface WorkerMessage {
  type: string;
  ok?: boolean;
  code?: string;
  pid?: number;
  stats?: { indexedChunks?: number };
  owner?: { pid?: number; token?: string };
  message?: string;
}

interface Bm25PublicationBarrier {
  targetPath: string;
  readyPath: string;
  releasePath: string;
}

class WorkerController {
  readonly child: ChildProcess;
  readonly messages: WorkerMessage[] = [];
  private readonly waiters: Array<{
    predicate: (message: WorkerMessage) => boolean;
    resolve: (message: WorkerMessage) => void;
  }> = [];
  private readonly output: string[] = [];

  constructor(projectRoot: string, baseUrl: string, bm25Barrier?: Bm25PublicationBarrier) {
    const workerPath = fileURLToPath(new URL("./fixtures/multiprocess-index-worker.ts", import.meta.url));
    const execArgv = ["--import", "tsx"];
    if (bm25Barrier) {
      execArgv.push("--import", new URL("./fixtures/bm25-publication-barrier.mjs", import.meta.url).href);
    }
    this.child = fork(workerPath, [], {
      execArgv,
      env: {
        ...process.env,
        TEST_PROJECT_ROOT: projectRoot,
        TEST_EMBEDDING_BASE_URL: baseUrl,
        ...(bm25Barrier ? {
          TEST_BM25_TARGET_PATH: bm25Barrier.targetPath,
          TEST_BM25_READY_PATH: bm25Barrier.readyPath,
          TEST_BM25_RELEASE_PATH: bm25Barrier.releasePath,
        } : {}),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.child.stdout?.on("data", (chunk) => this.output.push(String(chunk)));
    this.child.stderr?.on("data", (chunk) => this.output.push(String(chunk)));
    this.child.on("message", (message: WorkerMessage) => {
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        if (!waiter.predicate(message)) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    });
  }

  send(message: Record<string, unknown>): void {
    if (!this.child.connected) return;
    this.child.send(message, (error) => {
      if (error && !["EPIPE", "ERR_IPC_CHANNEL_CLOSED"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        this.output.push(String(error));
      }
    });
  }

  async waitFor(predicate: (message: WorkerMessage) => boolean, timeoutMs = 5000): Promise<WorkerMessage> {
    const existing = this.messages.find(predicate);
    if (existing) return existing;

    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      this.waiters.push(waiter);
      const timeout = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`Worker timeout. Messages: ${JSON.stringify(this.messages)}\n${this.output.join("")}`));
      }, timeoutMs);
      const originalResolve = waiter.resolve;
      waiter.resolve = (message) => {
        clearTimeout(timeout);
        originalResolve(message);
      };
    });
  }

  async waitForReady(): Promise<void> {
    await this.waitFor((message) => message.type === "ready");
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.send({ type: "stop" });
    await this.waitForExit(1500).catch(() => {
      this.child.kill("SIGKILL");
    });
    await this.waitForExit();
  }

  async kill(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
    await this.waitForExit();
  }

  async waitForExit(timeoutMs = 5000): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker did not exit")), timeoutMs);
      this.child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
}

class FakeEmbeddingServer {
  private server: Server | null = null;
  private blocked = false;
  private pendingResponses: Array<() => void> = [];
  private countWaiters: Array<{ count: number; resolve: () => void }> = [];
  requestCount = 0;
  active = 0;
  maxActive = 0;
  inputs: string[] = [];

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      if (request.method !== "POST" || request.url !== "/v1/embeddings") {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => { void this.respond(body, response); });
    });
    await new Promise<void>((resolve, reject) => {
      const server = this.server!;
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
  }

  get baseUrl(): string {
    const address = this.server?.address() as AddressInfo | null;
    if (!address) throw new Error("Server is not listening");
    return `http://127.0.0.1:${address.port}/v1`;
  }

  block(): void {
    this.blocked = true;
  }

  release(): void {
    this.blocked = false;
    for (const resolve of this.pendingResponses.splice(0)) resolve();
  }

  reset(): void {
    if (this.active !== 0) throw new Error("Cannot reset with active requests");
    this.requestCount = 0;
    this.maxActive = 0;
    this.inputs = [];
  }

  async waitForRequestCount(count: number, timeoutMs = 5000): Promise<void> {
    if (this.requestCount >= count) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = { count, resolve };
      this.countWaiters.push(waiter);
      const timeout = setTimeout(() => {
        const index = this.countWaiters.indexOf(waiter);
        if (index >= 0) this.countWaiters.splice(index, 1);
        reject(new Error(`Expected ${count} requests, received ${this.requestCount}`));
      }, timeoutMs);
      waiter.resolve = () => {
        clearTimeout(timeout);
        resolve();
      };
    });
  }

  async waitForIdle(timeoutMs = 5000): Promise<void> {
    const startedAt = Date.now();
    while (this.active > 0) {
      if (Date.now() - startedAt > timeoutMs) throw new Error(`Server still has ${this.active} active requests`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async close(): Promise<void> {
    this.release();
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private async respond(body: string, response: ServerResponse): Promise<void> {
    const parsed = JSON.parse(body) as { input?: unknown };
    const requestInputs = Array.isArray(parsed.input) ? parsed.input.map(String) : [String(parsed.input ?? "")];
    this.inputs.push(...requestInputs);
    this.requestCount += 1;
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    for (const waiter of [...this.countWaiters]) {
      if (this.requestCount < waiter.count) continue;
      this.countWaiters.splice(this.countWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.active -= 1;
    };
    response.once("close", finish);

    if (this.blocked) await new Promise<void>((resolve) => this.pendingResponses.push(resolve));
    if (response.destroyed) {
      finish();
      return;
    }

    const data = requestInputs.map((input, index) => ({
      object: "embedding",
      index,
      embedding: Array.from({ length: 8 }, (_, dimension) => ((input.length + dimension * 17) % 97) / 97),
    }));
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data, usage: { total_tokens: requestInputs.length } }), finish);
  }
}

describe("multiprocess indexing", () => {
  let tempDir: string;
  let projectRoot: string;
  let sourcePath: string;
  let embeddingServer: FakeEmbeddingServer;
  let workers: WorkerController[];
  let mcpClients: Client[];
  let localIndexers: Indexer[];

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "multiprocess-index-"));
    projectRoot = path.join(tempDir, "project");
    sourcePath = path.join(projectRoot, "src", "index.ts");
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "package.json"), JSON.stringify({ name: "fixture" }));
    fs.writeFileSync(sourcePath, "export function alpha() { return 'alpha'; }\nexport function beta() { return alpha(); }\n");
    embeddingServer = new FakeEmbeddingServer();
    await embeddingServer.start();
    workers = [];
    mcpClients = [];
    localIndexers = [];
  });

  afterEach(async () => {
    embeddingServer?.release();
    await Promise.all((mcpClients ?? []).map((client) => client.close().catch(() => {})));
    await Promise.all((workers ?? []).map((worker) => worker.stop()));
    await Promise.all((localIndexers ?? []).map((indexer) => indexer.close().catch(() => {})));
    await embeddingServer?.close();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function createWorker(bm25Barrier?: Bm25PublicationBarrier): Promise<WorkerController> {
    const worker = new WorkerController(projectRoot, embeddingServer.baseUrl, bm25Barrier);
    workers.push(worker);
    await worker.waitForReady();
    return worker;
  }

  async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
    const startedAt = Date.now();
    while (!fs.existsSync(filePath)) {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`Timed out waiting for ${filePath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function createMcpClient(
    configPath: string,
    host: "claude" | "codex" | "jcode" | "opencode" | "pi" = "opencode",
    options: {
      builtCli?: boolean;
      mcpIdleTimeout?: number;
      environment?: Record<string, string>;
      preloads?: string[];
    } = {},
  ): Promise<{
    client: Client;
    transport: StdioClientTransport;
    stderr: string[];
  }> {
    const stderr: string[] = [];
    const cliPath = fileURLToPath(new URL(
      options.builtCli ? "../dist/cli.js" : "../src/cli.ts",
      import.meta.url,
    ));
    const args = options.builtCli ? [] : ["--import", "tsx"];
    for (const preload of options.preloads ?? []) args.push("--import", preload);
    args.push(cliPath, "--project", projectRoot, "--config", configPath, "--host", host);
    // Existing lease and crash tests intentionally address the engine PID directly.
    args.push("--mcp-idle-timeout", String(options.mcpIdleTimeout ?? 0));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      cwd: path.dirname(cliPath),
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)), ...options.environment },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
    const client = new Client({ name: "multiprocess-test-client", version: "1.0.0" });
    mcpClients.push(client);
    try {
      await client.connect(transport);
    } catch (error) {
      throw new Error(`MCP client failed to connect: ${stderr.join("")}`, { cause: error });
    }
    return { client, transport, stderr };
  }

  async function seedIndex(): Promise<void> {
    const worker = await createWorker();
    worker.send({ type: "run", operation: "index" });
    const result = await worker.waitFor((message) => message.type === "result");
    expect(result.ok).toBe(true);
    await worker.waitForExit();
    await embeddingServer.waitForIdle();
  }

  async function waitForCondition(
    condition: () => boolean,
    description: string,
    timeoutMs = 10_000,
  ): Promise<void> {
    const startedAt = Date.now();
    while (!condition()) {
      if (Date.now() - startedAt > timeoutMs) throw new Error(`Timed out waiting for ${description}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function waitForProcessExit(pid: number, timeoutMs = 5_000): Promise<void> {
    const startedAt = Date.now();
    while (true) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
        throw error;
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`Process ${pid} did not exit`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  function writeBackgroundMcpConfig(
    configPath: string,
    indexingOverrides: Record<string, unknown> = {},
  ): ReturnType<typeof parseConfig> {
    const rawConfig = {
      embeddingProvider: "custom",
      scope: "project",
      customProvider: {
        baseUrl: embeddingServer.baseUrl,
        model: "multiprocess-test",
        dimensions: 8,
        timeoutMs: 5000,
        maxBatchSize: 64,
        concurrency: 1,
        requestIntervalMs: 0,
      },
      include: ["**/*.ts"],
      exclude: ["**/.codebase-index/**", "**/.opencode/**", "**/.git/**", "**/node_modules/**"],
      indexing: {
        autoIndex: true,
        autoIndexWaitMs: 5000,
        autoIndexMaxRetries: 3,
        autoIndexRetryDelayMs: 10,
        watchFiles: true,
        autoGc: false,
        retries: 0,
        retryDelayMs: 1,
        gitBlame: { enabled: false },
        ...indexingOverrides,
      },
      debug: { enabled: false },
    };
    fs.writeFileSync(configPath, JSON.stringify(rawConfig));
    return parseConfig(rawConfig);
  }

  function writeForegroundMcpConfig(configPath: string): void {
    fs.writeFileSync(configPath, JSON.stringify({
      embeddingProvider: "custom",
      scope: "project",
      customProvider: {
        baseUrl: embeddingServer.baseUrl,
        model: "multiprocess-test",
        dimensions: 8,
        timeoutMs: 30_000,
        maxBatchSize: 64,
        concurrency: 1,
        requestIntervalMs: 0,
      },
      include: ["**/*.ts"],
      exclude: ["**/.opencode/**", "**/.git/**", "**/node_modules/**"],
      indexing: {
        autoIndex: false,
        watchFiles: false,
        autoGc: false,
        retries: 0,
        retryDelayMs: 1,
        gitBlame: { enabled: false },
      },
      mcp: { stallTimeoutMs: 1000 },
      debug: { enabled: false },
    }));
  }

  function createLocalIndexer(
    autoGc = false,
    search?: {
      fusionStrategy?: "weighted" | "rrf";
      hybridWeight?: number;
      minScore?: number;
    },
  ): Indexer {
    const config = parseConfig({
      embeddingProvider: "custom",
      scope: "project",
      customProvider: {
        baseUrl: embeddingServer.baseUrl,
        model: "multiprocess-test",
        dimensions: 8,
        timeoutMs: 5000,
        maxBatchSize: 64,
        concurrency: 1,
        requestIntervalMs: 0,
      },
      include: ["**/*.ts"],
      exclude: ["**/.opencode/**", "**/.git/**", "**/node_modules/**"],
      indexing: {
        autoIndex: false,
        watchFiles: false,
        autoGc,
        retries: 0,
        retryDelayMs: 1,
        gitBlame: { enabled: false },
      },
      search,
      debug: { enabled: false },
    });
    const indexer = new Indexer(projectRoot, config, "opencode");
    localIndexers.push(indexer);
    return indexer;
  }

  function readOwner(): string {
    return fs.readFileSync(path.join(projectRoot, ".opencode", "index", "indexing.lock", "owner.json"), "utf-8");
  }

  function assertIndexIntegrity(): void {
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const database = new Database(path.join(indexPath, "codebase.db"));
    const stats = database.getStats();
    const branchChunkIds = database.getBranchChunkIds("default");
    expect(stats?.chunkCount).toBeGreaterThan(0);
    expect(stats?.embeddingCount).toBeGreaterThan(0);
    expect(stats?.branchChunkCount).toBe(branchChunkIds.length);
    expect(branchChunkIds.length).toBe(stats?.chunkCount);
    for (const chunkId of branchChunkIds) {
      const chunk = database.getChunk(chunkId);
      expect(chunk).not.toBeNull();
      expect(chunk!.filePath).toBe("src/index.ts");
      expect(database.getEmbedding(chunk!.contentHash)).not.toBeNull();
    }
    database.close();

    const vectors = new VectorStore(path.join(indexPath, "vectors"), 8);
    vectors.load();
    expect(vectors.count()).toBe(stats?.chunkCount);
    const vectorMetadata = vectors.getAllMetadata();
    expect(vectorMetadata.map(({ key }) => key).sort()).toEqual([...branchChunkIds].sort());
    expect(vectorMetadata.every(({ metadata }) => metadata.filePath === "src/index.ts")).toBe(true);

    const inverted = new InvertedIndex(path.join(indexPath, "inverted-index.json"));
    inverted.load();
    expect(inverted.getDocumentCount()).toBe(stats?.chunkCount);
    expect(Array.from(inverted.search("function", 20).keys()).some((chunkId) => branchChunkIds.includes(chunkId))).toBe(true);
    const hashes = JSON.parse(fs.readFileSync(path.join(indexPath, "file-hashes.json"), "utf-8")) as Record<string, string>;
    expect(Object.keys(hashes)).toEqual(["src/index.ts"]);
    expect(hashes["src/index.ts"]).toBeTypeOf("string");
    expect(fs.existsSync(path.join(indexPath, "failed-batches.json"))).toBe(false);
    expect(fs.existsSync(path.join(indexPath, "indexing.lock"))).toBe(false);
    expect(fs.readdirSync(indexPath).some((name) => name.includes(".tmp.") || name.includes(".bak.") || name.startsWith("indexing.lock."))).toBe(false);
  }

  it("allows only one normal indexer to embed", async () => {
    embeddingServer.block();
    const first = await createWorker();
    const second = await createWorker();
    first.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);
    const ownerBefore = readOwner();
    second.send({ type: "run", operation: "index" });
    const busy = await second.waitFor((message) => message.type === "result");

    expect(busy.code).toBe("INDEX_BUSY");
    expect(embeddingServer.requestCount).toBe(1);
    expect(readOwner()).toBe(ownerBefore);

    embeddingServer.release();
    const success = await first.waitFor((message) => message.type === "result");
    expect(success.ok).toBe(true);
    await first.waitForExit();
    await second.waitForExit();
    expect(embeddingServer.requestCount).toBe(1);
    expect(new Set(embeddingServer.inputs).size).toBe(embeddingServer.inputs.length);
    expect(embeddingServer.maxActive).toBe(1);
    assertIndexIntegrity();
  });

  it("keeps the active lease when the same Indexer receives an overlapping mutation", async () => {
    const indexer = createLocalIndexer();
    embeddingServer.block();
    const firstIndex = indexer.index();
    await embeddingServer.waitForRequestCount(1);
    const ownerBefore = readOwner();

    await expect(indexer.index()).rejects.toMatchObject({ code: "INDEX_BUSY" });
    expect(readOwner()).toBe(ownerBefore);
    expect(embeddingServer.requestCount).toBe(1);

    embeddingServer.release();
    await expect(firstIndex).resolves.toMatchObject({ indexedChunks: expect.any(Number) });
    await embeddingServer.waitForIdle();
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);
    assertIndexIntegrity();
  });

  it("does not create index artifacts for a cold status read", async () => {
    const indexPath = path.join(projectRoot, ".opencode", "index");
    expect(fs.existsSync(indexPath)).toBe(false);

    const status = await createLocalIndexer().getStatus();

    expect(status.indexed).toBe(false);
    expect(status.vectorCount).toBe(0);
    expect(fs.existsSync(indexPath)).toBe(false);
    expect(embeddingServer.requestCount).toBe(0);
  });

  it("refreshes the same cold reader after the first writer publishes the index", async () => {
    embeddingServer.block();
    const worker = await createWorker();
    worker.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);
    const indexer = createLocalIndexer();

    const statusDuringWrite = await indexer.getStatus();
    expect(statusDuringWrite.indexed).toBe(false);
    expect(statusDuringWrite.vectorCount).toBe(0);

    embeddingServer.release();
    const result = await worker.waitFor((message) => message.type === "result");
    expect(result.ok).toBe(true);
    await worker.waitForExit();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const statusAfterWrite = await indexer.getStatus();
    expect(statusAfterWrite.indexed).toBe(true);
    expect(statusAfterWrite.warning).toBeUndefined();
    expect(embeddingServer.requestCount).toBe(0);

    const results = await indexer.search("alpha");
    expect(results.length).toBeGreaterThan(0);
    expect(embeddingServer.inputs).toEqual(["alpha"]);
    assertIndexIntegrity();
  });

  it("keeps a held hybrid reader's call graph readable after an in-place v8 upgrade", async () => {
    await seedIndex();
    const dbPath = path.join(projectRoot, ".opencode", "index", "codebase.db");
    const legacy = new DatabaseSync(dbPath);
    try {
      // Restore the v8 flat graph with no v9 view, selectors or tables.
      legacy.exec(`
        BEGIN;
        INSERT INTO call_edges (id, from_symbol_id, target_name, to_symbol_id, call_type, confidence, line, col, is_resolved)
        SELECT id, from_symbol_id, target_name, to_symbol_id, call_type, confidence, line, col, is_resolved
        FROM catalog_call_edges WHERE branch = 'default';
        DROP VIEW catalog_call_edges;
        DROP TRIGGER gc_call_set_after_branch_symbol_delete;
        DROP TRIGGER gc_call_set_after_branch_symbol_update;
        DROP INDEX idx_branch_symbols_set;
        ALTER TABLE branch_symbols DROP COLUMN edge_set_id;
        DROP TABLE shared_call_edges;
        DROP TABLE call_edge_sets;
        UPDATE metadata SET value = '8' WHERE key = 'schema_version';
        DELETE FROM metadata WHERE key GLOB 'index.callGraphStorageVersion.*';
        COMMIT;
      `);
    } finally {
      legacy.close();
    }
    const { dev, ino } = fs.statSync(dbPath);
    const reader = createLocalIndexer();
    expect(await reader.getCallers("alpha")).toEqual([
      expect.objectContaining({ fromSymbolName: "beta", targetName: "alpha", isResolved: true }),
    ]);

    fs.writeFileSync(sourcePath, "export function gamma() { return 42; }\nexport function beta() { return gamma(); }\n");
    await seedIndex();
    expect(fs.statSync(dbPath)).toMatchObject({ dev, ino });

    const symbols = await reader.getCallGraphSymbols();
    const caller = symbols.find((symbol) => symbol.name === "beta")!;
    const target = symbols.find((symbol) => symbol.name === "gamma")!;
    expect(await reader.getCallees(caller.id)).toEqual([
      expect.objectContaining({ targetName: "gamma", toSymbolId: target.id, isResolved: true, line: 2 }),
    ]);
    expect(await reader.getCallers("gamma")).toEqual([
      expect.objectContaining({ fromSymbolId: caller.id, toSymbolId: target.id, isResolved: true }),
    ]);
    expect((await reader.findCallPathBySymbolIds(caller.id, target.id)).map((hop) => hop.symbolId))
      .toEqual([caller.id, target.id]);
  });

  it("keeps an unreadable BM25 artifact untouched under a live writer lease", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const invertedIndexPath = path.join(indexPath, "inverted-index.json");
    const readableBm25 = fs.readFileSync(invertedIndexPath, "utf-8");
    const unreadableBm25 = "{partial";
    fs.writeFileSync(invertedIndexPath, unreadableBm25);
    const lease = acquireIndexLock(indexPath, "index");
    const ownerBefore = readOwner();

    try {
      const indexer = createLocalIndexer();
      const status = await indexer.getStatus();
      const results = await indexer.search("alpha");

      expect(status.indexed).toBe(true);
      expect(status.vectorCount).toBeGreaterThan(0);
      expect(status.warning).toMatch(/keyword.*index_codebase with force=true/i);
      expect(results.length).toBeGreaterThan(0);
      expect(fs.readFileSync(invertedIndexPath, "utf-8")).toBe(unreadableBm25);
      expect(readOwner()).toBe(ownerBefore);
      expect(embeddingServer.requestCount).toBe(1);
      expect(embeddingServer.inputs).toEqual(["alpha"]);
      expect(fs.readdirSync(indexPath).filter((name) => name.startsWith("indexing.lock.recovery."))).toEqual([]);

      fs.writeFileSync(invertedIndexPath, readableBm25);
      const recoveredStatus = await indexer.getStatus();
      expect(recoveredStatus.indexed).toBe(true);
      expect(recoveredStatus.warning).toBeUndefined();
      expect(embeddingServer.requestCount).toBe(1);
    } finally {
      releaseIndexLock(lease);
    }
  });

  it("falls back to semantic-only ranking when weighted BM25 is unavailable", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const invertedIndexPath = path.join(indexPath, "inverted-index.json");
    const unreadableBm25 = "{partial";
    fs.writeFileSync(invertedIndexPath, unreadableBm25);
    const indexer = createLocalIndexer(false, {
      fusionStrategy: "weighted",
      hybridWeight: 1,
      minScore: 0.1,
    });

    const results = await indexer.search("conceptual behavior flow");

    expect(results.length).toBeGreaterThan(0);
    expect(fs.readFileSync(invertedIndexPath, "utf-8")).toBe(unreadableBm25);
    expect(embeddingServer.inputs).toEqual(["conceptual behavior flow"]);
  });

  it("reports an unreadable vector store without replacing it", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const vectorPath = path.join(indexPath, "vectors");
    const metadataPath = path.join(indexPath, "vectors.meta.json");
    const vectorBefore = fs.readFileSync(vectorPath);
    const metadataBefore = fs.readFileSync(metadataPath, "utf-8");
    const unreadableMetadata = "{partial";
    fs.writeFileSync(metadataPath, unreadableMetadata);
    const indexer = createLocalIndexer();

    const status = await indexer.getStatus();

    expect(status.indexed).toBe(false);
    expect(status.warning).toMatch(/vector.*remove this checkout's local index directory.*index_codebase/i);
    expect(fs.readFileSync(vectorPath)).toEqual(vectorBefore);
    expect(fs.readFileSync(metadataPath, "utf-8")).toBe(unreadableMetadata);
    await expect(indexer.search("alpha")).rejects.toThrow(/vector.*index_codebase/i);
    expect(embeddingServer.requestCount).toBe(0);

    fs.writeFileSync(metadataPath, metadataBefore);
    const recoveredStatus = await indexer.getStatus();
    expect(recoveredStatus.indexed).toBe(true);
    expect(recoveredStatus.warning).toBeUndefined();
    expect(embeddingServer.requestCount).toBe(0);
  });

  it("rejects a valid vector metadata file from a different publication", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const vectorPath = path.join(indexPath, "vectors");
    const metadataPath = `${vectorPath}.meta.json`;
    const originalMetadata = fs.readFileSync(metadataPath);
    const published = new VectorStore(vectorPath, 8);
    published.loadStrict();
    const foreignPath = path.join(tempDir, "foreign-vectors");
    const foreign = new VectorStore(foreignPath, 8);
    published.getAllMetadata().forEach(({ metadata }, index) => {
      foreign.add(
        `foreign-${index}`,
        Array.from({ length: 8 }, (_, dimension) => index + dimension / 10),
        { ...metadata, hash: `foreign-hash-${index}` },
      );
    });
    foreign.save();
    fs.copyFileSync(`${foreignPath}.meta.json`, metadataPath);
    const reader = createLocalIndexer();

    const mismatchedStatus = await reader.getStatus();
    expect(mismatchedStatus.indexed).toBe(false);
    expect(mismatchedStatus.warning).toMatch(/vector.*fingerprint.*index_codebase/i);
    await expect(reader.search("alpha")).rejects.toThrow(/vector.*fingerprint.*index_codebase/i);
    expect(embeddingServer.requestCount).toBe(0);

    fs.writeFileSync(metadataPath, originalMetadata);
    const recoveredStatus = await reader.getStatus();
    expect(recoveredStatus.indexed).toBe(true);
    expect(recoveredStatus.warning).toBeUndefined();
    expect(embeddingServer.requestCount).toBe(0);
  });

  it("requires a writer to fingerprint a structurally valid legacy vector pair", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const metadataPath = path.join(indexPath, "vectors.meta.json");
    const legacyMetadata = JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as Record<string, unknown>;
    delete legacyMetadata.vector_fingerprint;
    fs.writeFileSync(metadataPath, JSON.stringify(legacyMetadata));
    const reader = createLocalIndexer();

    const legacyStatus = await reader.getStatus();

    expect(legacyStatus.indexed).toBe(false);
    expect(legacyStatus.warning).toMatch(/vector.*fingerprint.*index_codebase/i);
    expect(embeddingServer.requestCount).toBe(0);
    expect((JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as Record<string, unknown>).vector_fingerprint).toBeUndefined();

    const writer = await createWorker();
    writer.send({ type: "run", operation: "index" });
    expect((await writer.waitFor((message) => message.type === "result")).ok).toBe(true);
    await writer.waitForExit();
    expect(embeddingServer.requestCount).toBe(0);
    expect((JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as Record<string, unknown>).vector_fingerprint).toBeTypeOf("string");

    const recoveredStatus = await reader.getStatus();
    expect(recoveredStatus.indexed).toBe(true);
    expect(recoveredStatus.warning).toBeUndefined();
    expect(embeddingServer.requestCount).toBe(0);
  });

  it("fingerprints an empty legacy vector pair after a successful writer publication", async () => {
    await seedIndex();
    embeddingServer.reset();
    fs.rmSync(sourcePath);
    await createLocalIndexer().index();
    expect(embeddingServer.requestCount).toBe(0);

    const indexPath = path.join(projectRoot, ".opencode", "index");
    const metadataPath = path.join(indexPath, "vectors.meta.json");
    const legacyMetadata = JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as Record<string, unknown>;
    delete legacyMetadata.vector_fingerprint;
    fs.writeFileSync(metadataPath, JSON.stringify(legacyMetadata));
    const reader = createLocalIndexer();
    expect((await reader.getStatus()).warning).toMatch(/vector.*fingerprint.*index_codebase/i);

    const writer = await createWorker();
    writer.send({ type: "run", operation: "index" });
    expect((await writer.waitFor((message) => message.type === "result")).ok).toBe(true);
    await writer.waitForExit();

    expect((JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as Record<string, unknown>).vector_fingerprint).toBeTypeOf("string");
    expect(embeddingServer.requestCount).toBe(0);
  });

  it.each(["vectors", "vectors.meta.json"])(
    "reports an incomplete vector publication when %s is missing",
    async (missingName) => {
      await seedIndex();
      embeddingServer.reset();
      const indexPath = path.join(projectRoot, ".opencode", "index");
      const missingPath = path.join(indexPath, missingName);
      const retainedPath = path.join(
        indexPath,
        missingName === "vectors" ? "vectors.meta.json" : "vectors",
      );
      const retainedBefore = fs.readFileSync(retainedPath);
      fs.rmSync(missingPath, { force: true });
      const indexer = createLocalIndexer();

      const status = await indexer.getStatus();

      expect(status.indexed).toBe(false);
      expect(status.vectorCount).toBe(0);
      expect(status.warning).toMatch(/vector.*remove this checkout's local index directory.*index_codebase/i);
      expect(fs.existsSync(missingPath)).toBe(false);
      expect(fs.readFileSync(retainedPath)).toEqual(retainedBefore);
      await expect(indexer.search("alpha")).rejects.toThrow(/vector.*index_codebase/i);
      expect(embeddingServer.requestCount).toBe(0);
    },
  );

  it.each(["vectors", "vectors.meta.json"])(
    "rejects an incomplete vector publication during fresh writer initialization when %s is missing",
    async (missingName) => {
      await seedIndex();
      embeddingServer.reset();
      const indexPath = path.join(projectRoot, ".opencode", "index");
      const missingPath = path.join(indexPath, missingName);
      const retainedPath = path.join(
        indexPath,
        missingName === "vectors" ? "vectors.meta.json" : "vectors",
      );
      const retainedBefore = fs.readFileSync(retainedPath);
      const databasePath = path.join(indexPath, "codebase.db");
      const database = new Database(databasePath);
      const statsBefore = database.getStats();
      const branchChunkIdsBefore = database.getBranchChunkIds("default");
      database.close();
      fs.rmSync(missingPath, { force: true });

      const writer = await createWorker();
      writer.send({ type: "run", operation: "index" });
      const result = await writer.waitFor((message) => message.type === "result");
      await writer.waitForExit();

      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/incomplete vector publication/i);
      expect(embeddingServer.requestCount).toBe(0);
      expect(fs.existsSync(missingPath)).toBe(false);
      expect(fs.readFileSync(retainedPath)).toEqual(retainedBefore);
      const reloadedDatabase = new Database(databasePath);
      expect(reloadedDatabase.getStats()).toEqual(statsBefore);
      expect(reloadedDatabase.getBranchChunkIds("default")).toEqual(branchChunkIdsBefore);
      reloadedDatabase.close();
    },
  );

  it("reports an unreadable database without resetting published artifacts", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const dbPath = path.join(indexPath, "codebase.db");
    const vectorPath = path.join(indexPath, "vectors");
    const metadataPath = path.join(indexPath, "vectors.meta.json");
    const invertedIndexPath = path.join(indexPath, "inverted-index.json");
    const hashesPath = path.join(indexPath, "file-hashes.json");
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    const unreadableDatabase = Buffer.from("not a sqlite database");
    fs.writeFileSync(dbPath, unreadableDatabase);
    const artifactsBefore = new Map([
      [vectorPath, fs.readFileSync(vectorPath)],
      [metadataPath, fs.readFileSync(metadataPath)],
      [invertedIndexPath, fs.readFileSync(invertedIndexPath)],
      [hashesPath, fs.readFileSync(hashesPath)],
    ]);
    const indexer = createLocalIndexer();

    const status = await indexer.getStatus();

    expect(status.indexed).toBe(false);
    expect(status.vectorCount).toBeGreaterThan(0);
    expect(status.warning).toMatch(/database.*index_codebase/i);
    expect(fs.readFileSync(dbPath)).toEqual(unreadableDatabase);
    for (const [artifactPath, content] of artifactsBefore) {
      expect(fs.readFileSync(artifactPath)).toEqual(content);
    }
    await expect(indexer.search("alpha")).rejects.toThrow(/database.*index_codebase/i);
    expect(embeddingServer.requestCount).toBe(0);
  });

  it("degrades the same healthy reader when its database becomes unreadable", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const dbPath = path.join(indexPath, "codebase.db");
    const unreadableDatabase = Buffer.from("not a sqlite database");
    const indexer = createLocalIndexer();

    const healthyStatus = await indexer.getStatus();
    expect(healthyStatus.indexed).toBe(true);

    fs.writeFileSync(dbPath, unreadableDatabase);
    const degradedStatus = await indexer.getStatus();

    expect(degradedStatus.indexed).toBe(false);
    expect(degradedStatus.warning).toMatch(/database.*index_codebase/i);
    expect(fs.readFileSync(dbPath)).toEqual(unreadableDatabase);
    await expect(indexer.search("alpha")).rejects.toThrow(/database.*index_codebase/i);
    expect(embeddingServer.requestCount).toBe(0);
  });

  it("keeps a degraded reader snapshot blocked while the same Indexer upgrades to writer", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const dbPath = path.join(indexPath, "codebase.db");
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.writeFileSync(dbPath, "not a sqlite database");
    const indexer = createLocalIndexer();

    const status = await indexer.getStatus();
    expect(status.warning).toMatch(/database.*index_codebase/i);

    const searching = indexer.search("alpha");
    const indexing = indexer.index();

    await expect(searching).rejects.toThrow(/database.*index_codebase/i);
    await expect(indexing).resolves.toMatchObject({ indexedChunks: expect.any(Number) });
    expect(embeddingServer.inputs).not.toContain("alpha");
    assertIndexIntegrity();
  });

  it("requires a forced rebuild when only legacy vector artifacts remain", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const dbPath = path.join(indexPath, "codebase.db");
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    const indexer = createLocalIndexer();

    const readerStatus = await indexer.getStatus();

    expect(readerStatus.indexed).toBe(false);
    expect(readerStatus.vectorCount).toBeGreaterThan(0);
    expect(readerStatus.warning).toMatch(/database.*index_codebase/i);
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(embeddingServer.requestCount).toBe(0);

    await expect(indexer.index()).rejects.toThrow(/path storage format mismatch.*force=true/i);
    expect(embeddingServer.requestCount).toBe(0);

    const stats = await indexer.forceIndex();
    const writerStatus = await indexer.getStatus();
    const database = new Database(dbPath);
    try {
      expect(stats.indexedChunks).toBeGreaterThan(0);
      expect(writerStatus.indexed).toBe(true);
      expect(writerStatus.warning).toBeUndefined();
      expect(database.getStats().chunkCount).toBeGreaterThan(0);
      expect(database.getBranchChunkIds("default").length).toBeGreaterThan(0);
      expect(database.getMetadata("index.pathStorageVersion")).toBe("2");
      expect(embeddingServer.requestCount).toBeGreaterThan(0);
    } finally {
      database.close();
    }
    assertIndexIntegrity();
  });

  it("publishes BM25 atomically while a cold reader overlaps the writer save", async () => {
    await seedIndex();
    embeddingServer.reset();
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const invertedIndexPath = path.join(indexPath, "inverted-index.json");
    const readyPath = path.join(tempDir, "bm25-publication-ready.json");
    const releasePath = path.join(tempDir, "bm25-publication-release");
    const publishedBefore = fs.readFileSync(invertedIndexPath, "utf-8");
    fs.writeFileSync(
      sourcePath,
      "export function alpha() { return 'alpha'; }\nexport function publicationmarker() { return 'publicationmarker'; }\n",
    );
    const worker = await createWorker({
      targetPath: fs.realpathSync(invertedIndexPath),
      readyPath,
      releasePath,
    });
    worker.send({ type: "run", operation: "index" });

    try {
      await waitForFile(readyPath);
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; worker messages: ${JSON.stringify(worker.messages)}`);
    }
    const barrier = JSON.parse(fs.readFileSync(readyPath, "utf-8")) as { source: string; destination: string };
    const ownerBeforeRead = readOwner();
    const requestsBeforeRead = embeddingServer.requestCount;
    const inputsBeforeRead = [...embeddingServer.inputs];
    const reader = createLocalIndexer();

    try {
      const staged = new InvertedIndex(barrier.source);
      staged.load();
      expect(staged.search("publicationmarker").size).toBeGreaterThan(0);

      const published = new InvertedIndex(invertedIndexPath);
      published.load();
      expect(published.search("publicationmarker").size).toBe(0);
      expect(fs.readFileSync(invertedIndexPath, "utf-8")).toBe(publishedBefore);

      const status = await reader.getStatus();
      expect(status.indexed).toBe(true);
      expect(fs.readFileSync(invertedIndexPath, "utf-8")).toBe(publishedBefore);
      expect(fs.existsSync(barrier.source)).toBe(true);
      expect(readOwner()).toBe(ownerBeforeRead);
      expect(embeddingServer.requestCount).toBe(requestsBeforeRead);
      expect(fs.readdirSync(indexPath).filter((name) => name.startsWith("indexing.lock.recovery."))).toEqual([]);
    } finally {
      fs.writeFileSync(releasePath, "release");
    }

    const result = await worker.waitFor((message) => message.type === "result");
    expect(result.ok).toBe(true);
    await worker.waitForExit();

    const publishedAfter = new InvertedIndex(invertedIndexPath);
    publishedAfter.load();
    expect(fs.readFileSync(invertedIndexPath, "utf-8")).not.toBe(publishedBefore);
    expect(publishedAfter.search("publicationmarker").size).toBeGreaterThan(0);
    expect(fs.existsSync(barrier.source)).toBe(false);
    const finalStatus = await reader.getStatus();
    expect(finalStatus.indexed).toBe(true);
    expect(embeddingServer.requestCount).toBe(requestsBeforeRead);
    const searchResults = await reader.search("publicationmarker");
    expect(searchResults.some((searchResult) => searchResult.content.includes("publicationmarker"))).toBe(true);
    expect(embeddingServer.inputs).toEqual([...inputsBeforeRead, "publicationmarker"]);
    assertIndexIntegrity();
  });

  it("refreshes a first-publication BM25 reader after the atomic rename", async () => {
    const indexPath = path.join(projectRoot, ".opencode", "index");
    const invertedIndexPath = path.join(indexPath, "inverted-index.json");
    const readyPath = path.join(tempDir, "first-bm25-publication-ready.json");
    const releasePath = path.join(tempDir, "first-bm25-publication-release");
    const canonicalTargetPath = path.join(
      fs.realpathSync(projectRoot),
      ".opencode",
      "index",
      "inverted-index.json",
    );
    const worker = await createWorker({
      targetPath: canonicalTargetPath,
      readyPath,
      releasePath,
    });
    worker.send({ type: "run", operation: "index" });

    await waitForFile(readyPath);
    const reader = createLocalIndexer();
    const requestsBeforeRead = embeddingServer.requestCount;
    try {
      const statusBeforePublish = await reader.getStatus();

      expect(statusBeforePublish.indexed).toBe(true);
      expect(statusBeforePublish.warning).toMatch(/keyword.*semantic search/i);
      expect(fs.existsSync(invertedIndexPath)).toBe(false);
      expect(embeddingServer.requestCount).toBe(requestsBeforeRead);
    } finally {
      fs.writeFileSync(releasePath, "release");
    }

    const result = await worker.waitFor((message) => message.type === "result");
    expect(result.ok).toBe(true);
    await worker.waitForExit();

    const statusAfterPublish = await reader.getStatus();
    expect(statusAfterPublish.indexed).toBe(true);
    expect(statusAfterPublish.warning).toBeUndefined();
    expect(embeddingServer.requestCount).toBe(requestsBeforeRead);
    assertIndexIntegrity();
  });

  it("coordinates a cold reader and writer on the same Indexer", async () => {
    const indexer = createLocalIndexer();
    const [status, stats] = await Promise.all([
      indexer.getStatus(),
      indexer.index(),
    ]);

    expect(status.provider).toBe("custom");
    expect(stats.indexedChunks).toBeGreaterThan(0);
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);
    assertIndexIntegrity();
  });

  it("waits for writer-first initialization on the same Indexer", async () => {
    const indexer = createLocalIndexer();
    const indexing = indexer.index();
    const status = indexer.getStatus();
    const [stats, statusResult] = await Promise.all([indexing, status]);

    expect(stats.indexedChunks).toBeGreaterThan(0);
    expect(statusResult.compatibility).not.toBeNull();
    expect(embeddingServer.requestCount).toBe(1);
    assertIndexIntegrity();
  });

  it("refreshes a stale writer instance after another writer publishes", async () => {
    const indexer = createLocalIndexer();
    await indexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    fs.writeFileSync(
      sourcePath,
      "export function alpha() { return 'alpha'; }\nexport function publicationmarker() { return 'publicationmarker'; }\n",
    );
    const externalWriter = await createWorker();
    externalWriter.send({ type: "run", operation: "index" });
    expect((await externalWriter.waitFor((message) => message.type === "result")).ok).toBe(true);
    await externalWriter.waitForExit();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const results = await indexer.search("publicationmarker");
    expect(results.some((result) => result.name === "publicationmarker")).toBe(true);
    const removedResults = await indexer.search("beta");
    expect(removedResults.every((result) => result.name !== "beta")).toBe(true);
    expect(embeddingServer.inputs).toEqual(["publicationmarker", "beta"]);

    embeddingServer.reset();
    fs.appendFileSync(sourcePath, "export function writeragain() { return 'writeragain'; }\n");
    await expect(indexer.index()).resolves.toMatchObject({ indexedChunks: expect.any(Number) });
    expect(embeddingServer.inputs.some((input) => input.includes("writeragain"))).toBe(true);
    assertIndexIntegrity();
  });

  it("clears a lost local lease before refreshing a later external publication", async () => {
    const indexer = createLocalIndexer();
    embeddingServer.block();
    const indexing = indexer.index();
    await embeddingServer.waitForRequestCount(1);
    fs.rmSync(path.join(projectRoot, ".opencode", "index", "indexing.lock"), {
      recursive: true,
      force: true,
    });
    embeddingServer.release();
    await expect(indexing).rejects.toThrow(/lost ownership/i);
    expect(Reflect.get(indexer, "writerArtifactFingerprint")).toBeNull();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    fs.writeFileSync(sourcePath, "export function afterlostlease() { return 'afterlostlease'; }\n");
    const externalWriter = await createWorker();
    externalWriter.send({ type: "run", operation: "index" });
    expect((await externalWriter.waitFor((message) => message.type === "result")).ok).toBe(true);
    await externalWriter.waitForExit();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const results = await indexer.search("afterlostlease");
    expect(results.some((result) => result.name === "afterlostlease")).toBe(true);
    expect(embeddingServer.inputs).toEqual(["afterlostlease"]);
  });

  it("clears transient reader issues after a successful writer reload", async () => {
    const indexer = createLocalIndexer();
    await indexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();
    const invertedIndexPath = path.join(projectRoot, ".opencode", "index", "inverted-index.json");
    const readableBm25 = fs.readFileSync(invertedIndexPath);
    fs.writeFileSync(invertedIndexPath, "{partial");

    const degradedStatus = await indexer.getStatus();
    expect(degradedStatus.warning).toMatch(/keyword.*semantic search/i);

    fs.writeFileSync(invertedIndexPath, readableBm25);
    await indexer.index();
    const healthyStatus = await indexer.getStatus();
    expect(healthyStatus.warning).toBeUndefined();
    expect(embeddingServer.requestCount).toBe(0);
  });

  it("defers auto-GC from a cold reader to the next writer", async () => {
    const indexer = createLocalIndexer(true);
    const indexPath = path.join(projectRoot, ".opencode", "index");

    await indexer.getStatus();
    const databaseBeforeWriter = new Database(path.join(indexPath, "codebase.db"));
    expect(databaseBeforeWriter.getMetadata("lastGcTimestamp")).toBeNull();
    databaseBeforeWriter.close();
    expect(embeddingServer.requestCount).toBe(0);

    await indexer.index();
    const databaseAfterWriter = new Database(path.join(indexPath, "codebase.db"));
    expect(databaseAfterWriter.getMetadata("lastGcTimestamp")).not.toBeNull();
    databaseAfterWriter.close();
    assertIndexIntegrity();
  });

  it("leaves crashed-writer recovery to the next writer", async () => {
    await seedIndex();
    embeddingServer.reset();
    fs.writeFileSync(sourcePath, "export function recovered() { return 'after-crash'; }\n");
    embeddingServer.block();
    const crashed = await createWorker();
    crashed.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);
    await crashed.kill();
    embeddingServer.release();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const indexPath = path.join(projectRoot, ".opencode", "index");
    const ownerBeforeRead = readOwner();
    await createLocalIndexer().getStatus();

    expect(readOwner()).toBe(ownerBeforeRead);
    expect(embeddingServer.requestCount).toBe(0);
    expect(fs.readdirSync(indexPath).filter((name) => name.startsWith("indexing.lock.recovery."))).toEqual([]);

    await createLocalIndexer().index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const recoveredStatus = await createLocalIndexer().getStatus();
    expect(recoveredStatus.indexed).toBe(true);
    expect(embeddingServer.requestCount).toBe(0);
    assertIndexIntegrity();
  });

  it("sleeps after useful work across lease heartbeats while pings remain active", async () => {
    const configPath = path.join(tempDir, "supervised-heartbeat-config.json");
    writeBackgroundMcpConfig(configPath);
    const mcp = await createMcpClient(configPath, "codex", { mcpIdleTimeout: 6 });
    await embeddingServer.waitForRequestCount(1);
    await embeddingServer.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    fs.writeFileSync(sourcePath, "export function heartbeatRegression() { return 'updated-source'; }\n");
    await embeddingServer.waitForRequestCount(2);
    await embeddingServer.waitForIdle();
    const completedAt = Date.now();
    const deadline = completedAt + 10_000;
    while (!mcp.stderr.join("").includes("MCP engine sleeping")) {
      expect(Date.now(), "Engine must sleep despite its five-second lease heartbeat").toBeLessThan(deadline);
      await mcp.client.ping();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(Date.now() - completedAt).toBeGreaterThanOrEqual(5500);
    expect(embeddingServer.requestCount).toBe(2);
    await mcp.client.ping();
    expect(mcp.stderr.join("")).not.toContain("MCP engine resuming");
    const resumed = await mcp.client.callTool({ name: "index_status", arguments: {} });
    expect(resumed.isError).not.toBe(true);
    expect(mcp.stderr.join("")).toContain("MCP engine resuming");
  });

  it("shares one background writer across two supervised clients and leaves both asleep", async () => {
    const configPath = path.join(tempDir, "supervised-background-config.json");
    const config = writeBackgroundMcpConfig(configPath);
    const [first, second] = await Promise.all([
      createMcpClient(configPath, "codex", { mcpIdleTimeout: 1 }),
      createMcpClient(configPath, "codex", { mcpIdleTimeout: 1 }),
    ]);
    await embeddingServer.waitForRequestCount(1);
    await embeddingServer.waitForIdle();
    const leasePath = getBackgroundWorkerLeasePath(projectRoot, config, "codex");
    const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf8")) as { pid: number };
    expect(owner.pid).not.toBe(first.transport.pid);
    expect(owner.pid).not.toBe(second.transport.pid);
    await vi.waitFor(() => {
      expect(first.stderr.join("")).toContain("MCP engine sleeping");
      expect(second.stderr.join("")).toContain("MCP engine sleeping");
      expect(fs.existsSync(leasePath)).toBe(false);
    }, { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(first.stderr.join("")).not.toContain("MCP engine resuming");
    expect(second.stderr.join("")).not.toContain("MCP engine resuming");
    expect(embeddingServer.requestCount).toBe(1);
  });

  it("connects to a supervised source CLI with the inherited TypeScript loader", async () => {
    const configPath = path.join(tempDir, "source-supervisor-config.json");
    writeForegroundMcpConfig(configPath);
    const mcp = await createMcpClient(configPath, "codex", { mcpIdleTimeout: 1 });
    const initial = await mcp.client.callTool({ name: "index_status", arguments: {} });
    expect(initial.isError).not.toBe(true);
    await vi.waitFor(() => expect(mcp.stderr.join("")).toContain("MCP engine sleeping"), { timeout: 5000 });
    const resumed = await mcp.client.callTool({ name: "index_status", arguments: {} });
    expect(resumed.isError).not.toBe(true);
    expect(mcp.stderr.join("")).toContain("MCP engine resuming");
  });

  it("allows only one of two real MCP stdio servers to index", async () => {
    const configPath = path.join(tempDir, "mcp-config.json");
    writeForegroundMcpConfig(configPath);

    const first = await createMcpClient(configPath);
    const second = await createMcpClient(configPath);
    expect(first.transport.pid).not.toBeNull();
    expect(second.transport.pid).not.toBeNull();
    expect(first.transport.pid).not.toBe(second.transport.pid);

    embeddingServer.block();
    const firstResultPromise = first.client.callTool({ name: "index_codebase", arguments: {} });
    await embeddingServer.waitForRequestCount(1);
    const ownerBefore = readOwner();
    const busyResult = await second.client.callTool({ name: "index_codebase", arguments: {} });

    expect(busyResult.isError).toBe(true);
    expect((busyResult.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n")).toContain("INDEX_BUSY");
    expect(readOwner()).toBe(ownerBefore);
    expect(embeddingServer.requestCount).toBe(1);

    embeddingServer.release();
    const firstResult = await firstResultPromise;
    expect(firstResult.isError).not.toBe(true);
    await embeddingServer.waitForIdle();
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);

    await Promise.all([first.client.close(), second.client.close()]);
    mcpClients = [];
    assertIndexIntegrity();
  });

  it("does not report a clean stdio EOF as an interrupted operation", async () => {
    const configPath = path.join(tempDir, "mcp-clean-eof.json");
    writeForegroundMcpConfig(configPath);
    const first = await createMcpClient(configPath);
    const firstPid = first.transport.pid;
    if (firstPid === null) throw new Error("Expected an MCP stdio process");

    await first.client.close();
    mcpClients = mcpClients.filter((client) => client !== first.client);
    await waitForProcessExit(firstPid);

    const observer = await createMcpClient(configPath);
    const status = await observer.client.callTool({ name: "index_status", arguments: {} });
    const diagnostics = (status.structuredContent as {
      mcpDiagnostics?: {
        activeOperations?: unknown[];
        latestInterruptedOperation?: unknown;
      };
    } | undefined)?.mcpDiagnostics;
    expect(status.isError).not.toBe(true);
    expect(diagnostics?.activeOperations).toEqual([]);
    expect(diagnostics?.latestInterruptedOperation).toBeUndefined();

    await observer.client.close();
    mcpClients = mcpClients.filter((client) => client !== observer.client);
  });

  it("persists SIGKILL diagnostics and lets the next stdio server recover", async () => {
    await seedIndex();
    embeddingServer.reset();
    fs.writeFileSync(sourcePath, "export function recovered() { return 'after-mcp-crash'; }\n");
    const configPath = path.join(tempDir, "mcp-sigkill.json");
    writeForegroundMcpConfig(configPath);
    const crashed = await createMcpClient(configPath, "opencode", { builtCli: true });
    const crashedPid = crashed.transport.pid;
    if (crashedPid === null) throw new Error("Expected an MCP stdio process");
    const runtimeDirectory = path.join(projectRoot, ".opencode", "index", "mcp-runtime");

    embeddingServer.block();
    const interruptedCall = crashed.client.callTool({ name: "index_codebase", arguments: {} });
    let interruptedCallSettled = false;
    void interruptedCall.finally(() => {
      interruptedCallSettled = true;
    }).catch(() => undefined);
    void interruptedCall.catch(() => undefined);
    await embeddingServer.waitForRequestCount(1);
    await waitForCondition(() => {
      if (!fs.existsSync(runtimeDirectory)) return false;
      return fs.readdirSync(runtimeDirectory)
        .filter((name) => name.endsWith(".json"))
        .some((name) => {
          try {
            const state = JSON.parse(fs.readFileSync(path.join(runtimeDirectory, name), "utf8")) as {
              pid?: number;
              activeOperations?: Array<{ operation?: string; phase?: string }>;
            };
            return state.pid === crashedPid && state.activeOperations?.some(
              (operation) => operation.operation === "index_codebase" && operation.phase === "embedding",
            ) === true;
          } catch {
            return false;
          }
        });
    }, "persisted MCP embedding phase");
    expect(interruptedCallSettled).toBe(false);

    process.kill(crashedPid, "SIGKILL");
    await waitForProcessExit(crashedPid);
    await interruptedCall.catch(() => undefined);
    mcpClients = mcpClients.filter((client) => client !== crashed.client);
    embeddingServer.release();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const recovery = await createMcpClient(configPath, "opencode", { builtCli: true });
    const status = await recovery.client.callTool({ name: "index_status", arguments: {} });
    const diagnostics = (status.structuredContent as {
      mcpDiagnostics?: {
        activeOperations?: unknown[];
        latestInterruptedOperation?: {
          operation?: string;
          phase?: string;
          cause?: string;
        };
      };
    } | undefined)?.mcpDiagnostics;
    expect(status.isError).not.toBe(true);
    expect(diagnostics?.activeOperations).toEqual([]);
    expect(diagnostics?.latestInterruptedOperation).toMatchObject({
      operation: "index_codebase",
      phase: "embedding",
      cause: "process_exit",
    });

    const progress: Array<{ progress: number; total?: number }> = [];
    const recovered = await recovery.client.callTool(
      { name: "index_codebase", arguments: {} },
      undefined,
      {
        maxTotalTimeout: 30_000,
        onprogress: (update) => progress.push(update),
        resetTimeoutOnProgress: true,
      },
    );
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    expect(embeddingServer.inputs.some((input) => input.includes("after-mcp-crash"))).toBe(true);
    expect(progress[0]).toEqual(expect.objectContaining({ progress: 0, total: 100 }));
    expect(progress.at(-1)).toEqual(expect.objectContaining({ progress: 100, total: 100 }));
    expect(progress.every((update, index) => index === 0 || update.progress > progress[index - 1]!.progress)).toBe(true);
    await embeddingServer.waitForIdle();
    const context = await recovery.client.callTool({
      name: "codebase_context",
      arguments: { query: "recovered function", tokenBudget: 1000 },
    });
    expect(context.isError, JSON.stringify(context.content)).not.toBe(true);
    expect(JSON.stringify(context.content)).toMatch(/after-mcp-crash|recovered/);
    expect(fs.readdirSync(runtimeDirectory).some((name) => name.endsWith(".tmp"))).toBe(false);
    assertIndexIntegrity();

    await recovery.client.close();
    mcpClients = mcpClients.filter((client) => client !== recovery.client);
  });

  it("elects one Codex background worker, blocks a stale snapshot, and promotes a follower", async () => {
    const configPath = path.join(tempDir, "codex-background-worker.json");
    const parsedConfig = writeBackgroundMcpConfig(configPath, { autoIndexWaitMs: 0 });
    const seededIndexer = new Indexer(projectRoot, parsedConfig, "codex");
    localIndexers.push(seededIndexer);
    await seededIndexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const indexPath = path.join(projectRoot, ".codebase-index", "index");
    const readyPath = path.join(tempDir, "background-publication-ready.json");
    const releasePath = path.join(tempDir, "background-publication-release");
    const watcherEventsPath = path.join(tempDir, "watcher-events.log");
    const environment = {
      TEST_BM25_TARGET_PATH: fs.realpathSync(path.join(indexPath, "inverted-index.json")),
      TEST_BM25_READY_PATH: readyPath,
      TEST_BM25_RELEASE_PATH: releasePath,
      TEST_PROJECT_ROOT: projectRoot,
      TEST_WATCHER_EVENTS_PATH: watcherEventsPath,
    };
    const preloads = [
      new URL("./fixtures/bm25-publication-barrier.mjs", import.meta.url).href,
      new URL("./fixtures/watcher-probe.mjs", import.meta.url).href,
    ];

    const [first, second] = await Promise.all([
      createMcpClient(configPath, "codex", { environment, preloads }),
      createMcpClient(configPath, "codex", { environment, preloads }),
    ]);
    expect(first.transport.pid).not.toBeNull();
    expect(second.transport.pid).not.toBeNull();
    expect(first.transport.pid).not.toBe(second.transport.pid);

    const leasePath = getBackgroundWorkerLeasePath(projectRoot, parsedConfig, "codex");
    await waitForCondition(() => fs.existsSync(leasePath), "background worker lease");
    await waitForCondition(() => {
      if (!fs.existsSync(watcherEventsPath)) return false;
      const watcherStarts = fs.readFileSync(watcherEventsPath, "utf-8").trim().split("\n").filter(Boolean);
      return new Set(watcherStarts).size === 1;
    }, "watching from exactly one process");

    const firstOwner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
    expect([first.transport.pid, second.transport.pid]).toContain(firstOwner.pid);
    const initialWatcherStarts = fs.readFileSync(watcherEventsPath, "utf-8").trim().split("\n").filter(Boolean);
    expect(new Set(initialWatcherStarts)).toEqual(new Set([String(firstOwner.pid)]));
    const leader = first.transport.pid === firstOwner.pid ? first : second;
    const follower = leader === first ? second : first;

    fs.writeFileSync(sourcePath, "export function alpha() { return 'stale'; }\nexport function gamma() { return alpha(); }\n");
    await waitForFile(readyPath);
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);

    const searchResult = await follower.client.callTool({
      name: "codebase_search",
      arguments: { query: "beta" },
    });
    const searchText = (searchResult.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
    expect(searchResult.isError).toBe(true);
    expect(searchText).toContain("INDEX_UNAVAILABLE");
    expect(searchResult.structuredContent).toMatchObject({
      error: {
        code: "INDEX_UNAVAILABLE",
        operation: "codebase_search",
        retryable: true,
      },
    });
    expect(searchText).not.toContain("INDEX_BUSY");
    expect(embeddingServer.inputs.filter((input) => input.includes("stale"))).toHaveLength(1);

    fs.writeFileSync(releasePath, "release");
    await embeddingServer.waitForIdle();

    await vi.waitFor(async () => {
      const refreshedSearch = await follower.client.callTool({
        name: "codebase_search",
        arguments: { query: "gamma" },
      });
      const refreshedText = (refreshedSearch.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
      expect(refreshedSearch.isError).not.toBe(true);
      expect(refreshedText).toContain('function_declaration "gamma"');
    }, { timeout: 10_000 });

    process.kill(firstOwner.pid, "SIGKILL");
    // Promotion can create the lease directory before publishing owner.json.
    await vi.waitFor(() => {
      const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
      expect(owner.pid).toBe(follower.transport.pid);
    }, { timeout: 12_000, interval: 25 });

    await waitForCondition(() => {
      if (!fs.existsSync(watcherEventsPath)) return false;
      const watcherStarts = fs.readFileSync(watcherEventsPath, "utf-8").trim().split("\n").filter(Boolean);
      return watcherStarts.includes(String(follower.transport.pid));
    }, "promoted follower watcher activity", 12_000);
    expect(new Set(fs.readFileSync(watcherEventsPath, "utf-8").trim().split("\n").filter(Boolean))).toEqual(new Set([
      String(firstOwner.pid),
      String(follower.transport.pid),
    ]));

    await vi.waitFor(async () => {
      const status = await follower.client.callTool({ name: "index_status", arguments: {} });
      const statusText = (status.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
      expect(statusText).toContain("state: ready");
    }, { timeout: 10_000 });
    embeddingServer.reset();
    fs.writeFileSync(sourcePath, "export function recovered() { return 'after-leader-crash'; }\n");
    await embeddingServer.waitForRequestCount(1);
    await embeddingServer.waitForIdle();
    expect(embeddingServer.inputs).toEqual(expect.arrayContaining([
      expect.stringContaining("after-leader-crash"),
    ]));

    await follower.client.close();
    mcpClients = mcpClients.filter((client) => client !== follower.client && client !== leader.client);
  });

  it("promotes the remaining Codex process after a clean background-worker shutdown", async () => {
    const configPath = path.join(tempDir, "codex-clean-background-worker.json");
    const parsedConfig = writeBackgroundMcpConfig(configPath);
    const seededIndexer = new Indexer(projectRoot, parsedConfig, "codex");
    localIndexers.push(seededIndexer);
    await seededIndexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const indexPath = path.join(projectRoot, ".codebase-index", "index");
    const watcherEventsPath = path.join(tempDir, "clean-watcher-events.log");
    const environment = {
      TEST_PROJECT_ROOT: projectRoot,
      TEST_WATCHER_EVENTS_PATH: watcherEventsPath,
    };
    const preloads = [new URL("./fixtures/watcher-probe.mjs", import.meta.url).href];
    const [first, second] = await Promise.all([
      createMcpClient(configPath, "codex", { environment, preloads }),
      createMcpClient(configPath, "codex", { environment, preloads }),
    ]);
    const leasePath = getBackgroundWorkerLeasePath(projectRoot, parsedConfig, "codex");
    await waitForCondition(() => fs.existsSync(leasePath), "clean-shutdown background worker lease");
    const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
    const leader = first.transport.pid === owner.pid ? first : second;
    const follower = leader === first ? second : first;

    await leader.client.close();
    mcpClients = mcpClients.filter((client) => client !== leader.client);
    await vi.waitFor(() => {
      const replacement = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
      expect(replacement.pid).toBe(follower.transport.pid);
    }, { timeout: 12_000, interval: 25 });
    await waitForCondition(() => {
      if (!fs.existsSync(watcherEventsPath)) return false;
      const watcherStarts = fs.readFileSync(watcherEventsPath, "utf-8").split("\n").filter(Boolean);
      return watcherStarts.includes(String(follower.transport.pid));
    }, "clean promoted follower watcher activity", 12_000);

    fs.writeFileSync(sourcePath, "export function cleanhandoff() { return 'after-clean-handoff'; }\n");
    await embeddingServer.waitForRequestCount(1);
    await embeddingServer.waitForIdle();
    expect(embeddingServer.inputs).toEqual(expect.arrayContaining([
      expect.stringContaining("after-clean-handoff"),
    ]));

    await follower.client.close();
    mcpClients = mcpClients.filter((client) => client !== follower.client);
    expect(fs.existsSync(indexPath)).toBe(true);
  });

  it("allows a follower to force an explicit index while another process leads background work", async () => {
    const configPath = path.join(tempDir, "codex-manual-follower-index.json");
    const parsedConfig = writeBackgroundMcpConfig(configPath);
    const seededIndexer = new Indexer(projectRoot, parsedConfig, "codex");
    localIndexers.push(seededIndexer);
    await seededIndexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const [first, second] = await Promise.all([
      createMcpClient(configPath, "codex"),
      createMcpClient(configPath, "codex"),
    ]);
    const leasePath = getBackgroundWorkerLeasePath(projectRoot, parsedConfig, "codex");
    await waitForCondition(() => fs.existsSync(leasePath), "manual-follower background worker lease");
    const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
    const leader = first.transport.pid === owner.pid ? first : second;
    const follower = leader === first ? second : first;
    await vi.waitFor(async () => {
      const status = await leader.client.callTool({ name: "index_status", arguments: {} });
      const text = (status.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
      expect(text).toContain("state: ready");
    }, { timeout: 10_000 });

    const explicitForce = await follower.client.callTool({
      name: "index_codebase",
      arguments: { force: true },
    });
    expect(explicitForce.isError, JSON.stringify(explicitForce.content)).not.toBe(true);
    await embeddingServer.waitForIdle();
    expect(embeddingServer.requestCount).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8"))).toMatchObject({
      pid: owner.pid,
    });

    await Promise.all([first.client.close(), second.client.close()]);
    mcpClients = mcpClients.filter((client) => client !== first.client && client !== second.client);
  });

  it("releases a busy Codex leader lease before follower recovery", async () => {
    const configPath = path.join(tempDir, "codex-busy-shutdown.json");
    const parsedConfig = writeBackgroundMcpConfig(configPath);
    const seededIndexer = new Indexer(projectRoot, parsedConfig, "codex");
    localIndexers.push(seededIndexer);
    await seededIndexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const watcherReadyPath = path.join(tempDir, "busy-watcher-ready.log");
    const environment = {
      TEST_PROJECT_ROOT: projectRoot,
      TEST_WATCHER_READY_PATH: watcherReadyPath,
    };
    const preloads = [new URL("./fixtures/watcher-probe.mjs", import.meta.url).href];
    const [first, second] = await Promise.all([
      createMcpClient(configPath, "codex", { environment, preloads }),
      createMcpClient(configPath, "codex", { environment, preloads }),
    ]);
    const leasePath = getBackgroundWorkerLeasePath(projectRoot, parsedConfig, "codex");
    await waitForCondition(() => fs.existsSync(leasePath), "busy-shutdown background worker lease");
    const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
    const leader = first.transport.pid === owner.pid ? first : second;
    const follower = leader === first ? second : first;
    const leaderPid = leader.transport.pid;
    if (leaderPid === null) throw new Error("Expected an MCP leader process");
    await waitForCondition(() => fs.existsSync(watcherReadyPath)
      && fs.readFileSync(watcherReadyPath, "utf-8").split("\n").includes(String(leaderPid)),
    "busy leader watcher readiness");

    embeddingServer.block();
    fs.writeFileSync(sourcePath, "export function busyhandoff() { return 'before-bounded-shutdown'; }\n");
    await embeddingServer.waitForRequestCount(1);
    await leader.client.close().catch(() => undefined);
    mcpClients = mcpClients.filter((client) => client !== leader.client);
    await waitForProcessExit(leaderPid);

    await waitForCondition(() => {
      if (!fs.existsSync(leasePath)) return true;
      try {
        const currentOwner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
        return currentOwner.pid !== leaderPid;
      } catch {
        return true;
      }
    }, "busy leader lease release");
    embeddingServer.release();
    await embeddingServer.waitForIdle();

    await waitForCondition(() => {
      if (!fs.existsSync(leasePath)) return false;
      const replacement = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
      return replacement.pid === follower.transport.pid;
    }, "follower recovery after busy leader exit", 12_000);
    await vi.waitFor(async () => {
      const status = await follower.client.callTool({ name: "index_status", arguments: {} });
      const text = (status.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
      expect(text).toContain("state: ready");
    }, { timeout: 10_000 });
    await waitForCondition(() => fs.existsSync(watcherReadyPath)
      && fs.readFileSync(watcherReadyPath, "utf-8").split("\n").includes(String(follower.transport.pid)),
    "promoted busy follower watcher readiness");

    embeddingServer.reset();
    fs.writeFileSync(sourcePath, "export function recoveredbusyhandoff() { return 'after-bounded-shutdown'; }\n");
    await embeddingServer.waitForRequestCount(1);
    await embeddingServer.waitForIdle();
    expect(embeddingServer.inputs).toEqual(expect.arrayContaining([
      expect.stringContaining("after-bounded-shutdown"),
    ]));

    await follower.client.close();
    mcpClients = mcpClients.filter((client) => client !== follower.client);
  });

  it("indexes edits made before the initial and promoted Codex watchers become ready", async () => {
    const configPath = path.join(tempDir, "codex-startup-gap.json");
    const parsedConfig = writeBackgroundMcpConfig(configPath);
    const seededIndexer = new Indexer(projectRoot, parsedConfig, "codex");
    localIndexers.push(seededIndexer);
    await seededIndexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const releaseDirectory = path.join(tempDir, "watcher-start-releases");
    fs.mkdirSync(releaseDirectory);
    const heldPath = path.join(tempDir, "watcher-start-held.log");
    const readyPath = path.join(tempDir, "watcher-start-ready.log");
    const environment = {
      TEST_PROJECT_ROOT: projectRoot,
      TEST_WATCHER_START_RELEASE_DIRECTORY: releaseDirectory,
      TEST_WATCHER_HELD_PATH: heldPath,
      TEST_WATCHER_READY_PATH: readyPath,
    };
    const preloads = [new URL("./fixtures/watcher-probe.mjs", import.meta.url).href];
    const [first, second] = await Promise.all([
      createMcpClient(configPath, "codex", { environment, preloads }),
      createMcpClient(configPath, "codex", { environment, preloads }),
    ]);
    try {
      const leasePath = getBackgroundWorkerLeasePath(projectRoot, parsedConfig, "codex");
      await waitForCondition(() => fs.existsSync(leasePath), "startup-gap leader lease");
      const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
      const leader = first.transport.pid === owner.pid ? first : second;
      const follower = leader === first ? second : first;
      const phases = [
        { process: leader, name: "startupgap", marker: "before-initial-watcher-ready" },
        { process: follower, name: "promotiongap", marker: "before-promoted-watcher-ready" },
      ];
      for (const phase of phases) {
        const pid = phase.process.transport.pid;
        if (pid === null) throw new Error("Expected a live startup-gap MCP process");
        await waitForCondition(() => fs.existsSync(heldPath)
          && fs.readFileSync(heldPath, "utf-8").split("\n").includes(String(pid)),
        "controlled watcher startup hold", 12_000);
        await vi.waitFor(async () => {
          const status = await phase.process.client.callTool({ name: "index_status", arguments: {} });
          expect((status.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n"))
            .toContain("state: ready");
        }, { timeout: 10_000 });
        await embeddingServer.waitForIdle();
        embeddingServer.reset();

        fs.writeFileSync(sourcePath, `export function ${phase.name}() { return '${phase.marker}'; }\n`);
        fs.writeFileSync(path.join(releaseDirectory, String(pid)), "release");
        await embeddingServer.waitForRequestCount(1);
        await embeddingServer.waitForIdle();
        expect(embeddingServer.inputs).toEqual(expect.arrayContaining([expect.stringContaining(phase.marker)]));
        await vi.waitFor(async () => {
          const definition = await phase.process.client.callTool({
            name: "implementation_lookup", arguments: { query: phase.name, limit: 1 },
          });
          expect((definition.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n"))
            .toContain(phase.name);
        }, { timeout: 5000 });

        if (phase.process === leader) {
          await leader.client.close();
          mcpClients = mcpClients.filter((client) => client !== leader.client);
          await waitForCondition(() => {
            try {
              const replacement = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
              return replacement.pid === follower.transport.pid;
            } catch {
              return false;
            }
          }, "startup-gap follower promotion", 12_000);
        }
      }
    } finally {
      for (const process of [first, second]) {
        if (process.transport.pid !== null) {
          fs.writeFileSync(path.join(releaseDirectory, String(process.transport.pid)), "release");
        }
      }
    }
  });


  it("keeps watcher-driven indexing when auto-index startup is disabled", async () => {
    const configPath = path.join(tempDir, "codex-watcher-only.json");
    const parsedConfig = writeBackgroundMcpConfig(configPath, { autoIndex: false, watchFiles: true });
    const seededIndexer = new Indexer(projectRoot, parsedConfig, "codex");
    localIndexers.push(seededIndexer);
    await seededIndexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const mcp = await createMcpClient(configPath, "codex");
    const leasePath = getBackgroundWorkerLeasePath(projectRoot, parsedConfig, "codex");
    await waitForCondition(() => fs.existsSync(leasePath), "watcher-only background worker lease");
    fs.writeFileSync(sourcePath, "export function watcheronly() { return 'watcher-only-refresh'; }\n");
    await embeddingServer.waitForRequestCount(1);
    await embeddingServer.waitForIdle();
    expect(embeddingServer.inputs).toEqual(expect.arrayContaining([
      expect.stringContaining("watcher-only-refresh"),
    ]));

    await mcp.client.close();
    mcpClients = mcpClients.filter((client) => client !== mcp.client);
  });

  it("lets an auto-index-enabled follower request first-use indexing from a watcher-only leader", async () => {
    const leaderConfigPath = path.join(tempDir, "codex-watcher-only-leader.json");
    const followerConfigPath = path.join(tempDir, "codex-auto-index-follower.json");
    const leaderConfig = writeBackgroundMcpConfig(leaderConfigPath, {
      autoIndex: false,
      watchFiles: true,
    });
    writeBackgroundMcpConfig(followerConfigPath, {
      autoIndex: true,
      autoIndexWaitMs: 12_000,
      watchFiles: false,
    });

    const leader = await createMcpClient(leaderConfigPath, "codex");
    const leasePath = getBackgroundWorkerLeasePath(projectRoot, leaderConfig, "codex");
    await waitForCondition(() => fs.existsSync(leasePath), "watcher-only leader lease");
    expect(JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8"))).toMatchObject({
      pid: leader.transport.pid,
    });

    const follower = await createMcpClient(followerConfigPath, "codex");
    const lookup = follower.client.callTool({
      name: "call_graph",
      arguments: { direction: "callers", name: "alpha" },
    });
    await embeddingServer.waitForRequestCount(1, 12_000);
    await embeddingServer.waitForIdle();
    expect((await lookup).isError).not.toBe(true);
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);

    await Promise.all([leader.client.close(), follower.client.close()]);
    mcpClients = mcpClients.filter((client) => client !== leader.client && client !== follower.client);
  });

  it("has the leader refresh a stale index requested by a follower without file watching", async () => {
    const configPath = path.join(tempDir, "codex-follower-refresh.json");
    const parsedConfig = writeBackgroundMcpConfig(configPath, {
      autoIndex: true,
      autoIndexWaitMs: 0,
      watchFiles: false,
    });
    const seededIndexer = new Indexer(projectRoot, parsedConfig, "codex");
    localIndexers.push(seededIndexer);
    await seededIndexer.index();
    await embeddingServer.waitForIdle();
    embeddingServer.reset();

    const [first, second] = await Promise.all([
      createMcpClient(configPath, "codex"),
      createMcpClient(configPath, "codex"),
    ]);
    const leasePath = getBackgroundWorkerLeasePath(projectRoot, parsedConfig, "codex");
    await waitForCondition(() => fs.existsSync(leasePath), "follower-refresh background worker lease");
    const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf-8")) as { pid: number };
    const follower = first.transport.pid === owner.pid ? second : first;

    embeddingServer.block();
    fs.writeFileSync(sourcePath, "export function alpha() { return 'follower-refresh'; }\nexport function gamma() { return alpha(); }\n");
    const pendingSearch = follower.client.callTool({
      name: "codebase_search",
      arguments: { query: "beta" },
    });
    await embeddingServer.waitForRequestCount(1, 12_000);
    const search = await pendingSearch;
    const searchText = (search.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
    expect(search.isError).toBe(true);
    expect(searchText).toContain("INDEX_UNAVAILABLE");
    expect(search.structuredContent).toMatchObject({
      error: {
        code: "INDEX_UNAVAILABLE",
        operation: "codebase_search",
        retryable: true,
      },
    });
    expect(searchText).not.toContain("INDEX_BUSY");
    embeddingServer.release();
    await waitForCondition(
      () => embeddingServer.inputs.some((input) => input.includes("follower-refresh")),
      "leader refresh requested by follower",
      12_000,
    );
    await embeddingServer.waitForIdle();
    expect(embeddingServer.inputs).toEqual(expect.arrayContaining([
      expect.stringContaining("follower-refresh"),
    ]));

    await vi.waitFor(async () => {
      const refreshedSearch = await follower.client.callTool({
        name: "codebase_search",
        arguments: { query: "gamma" },
      });
      const refreshedText = (refreshedSearch.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
      expect(refreshedSearch.isError).not.toBe(true);
      expect(refreshedText).toContain('function_declaration "gamma"');
    }, { timeout: 10_000 });

    await Promise.all([first.client.close(), second.client.close()]);
    mcpClients = mcpClients.filter((client) => client !== first.client && client !== second.client);
  });

  it("supports first-use, healthy-skip, stale-refresh, and disabled auto-indexing over Jcode stdio", async () => {
    const configPath = path.join(tempDir, "jcode-auto-index.json");
    const writeConfig = (autoIndex: boolean) => {
      fs.writeFileSync(configPath, JSON.stringify({
        embeddingProvider: "custom",
        scope: "project",
        customProvider: {
          baseUrl: embeddingServer.baseUrl,
          model: "multiprocess-test",
          dimensions: 8,
          timeoutMs: 5000,
          maxBatchSize: 64,
          concurrency: 1,
          requestIntervalMs: 0,
        },
        include: ["**/*.ts"],
        exclude: ["**/.codebase-index/**", "**/.opencode/**", "**/.git/**", "**/node_modules/**"],
        indexing: {
          autoIndex,
          autoIndexWaitMs: 5000,
          autoIndexMaxRetries: 3,
          autoIndexRetryDelayMs: 10,
          watchFiles: false,
          autoGc: false,
          retries: 0,
          retryDelayMs: 1,
        },
        debug: { enabled: false },
      }));
    };
    const statusText = async (client: Client): Promise<string> => {
      const result = await client.callTool({ name: "index_status", arguments: {} });
      return (result.content as Array<{ text?: string }>).map(({ text }) => text ?? "").join("\n");
    };

    writeConfig(true);
    embeddingServer.block();
    const first = await createMcpClient(configPath, "jcode");
    await embeddingServer.waitForRequestCount(1);
    const firstCall = first.client.callTool({
      name: "call_graph",
      arguments: { name: "alpha", direction: "callers" },
    });
    const secondCall = first.client.callTool({
      name: "call_graph",
      arguments: { name: "alpha", direction: "callees" },
    });
    embeddingServer.release();
    const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);
    expect(firstResult.isError).not.toBe(true);
    expect(secondResult.isError).not.toBe(true);
    expect(embeddingServer.requestCount).toBe(1);
    await first.client.close();

    embeddingServer.reset();
    const healthy = await createMcpClient(configPath, "jcode");
    await vi.waitFor(async () => expect(await statusText(healthy.client)).toContain("state: ready"), { timeout: 5000 });
    expect(embeddingServer.requestCount).toBe(0);
    await healthy.client.close();

    fs.writeFileSync(sourcePath, "export function alpha() { return 'stale'; }\nexport function beta() { return alpha(); }\n");
    embeddingServer.reset();
    const stale = await createMcpClient(configPath, "jcode");
    await embeddingServer.waitForRequestCount(1);
    await vi.waitFor(async () => expect(await statusText(stale.client)).toContain("state: ready"), { timeout: 5000 });
    await stale.client.close();

    fs.rmSync(path.join(projectRoot, ".codebase-index", "index"), { recursive: true, force: true });
    embeddingServer.reset();
    writeConfig(false);
    const disabled = await createMcpClient(configPath, "jcode");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await statusText(disabled.client)).toContain("Auto-index: disabled (state: idle)");
    expect(embeddingServer.requestCount).toBe(0);
    await disabled.client.close();
  });

  it.each([
    ["force", "index"],
    ["index", "force"],
  ] as const)("keeps %s against %s under one lease", async (winningOperation, losingOperation) => {
    await seedIndex();
    embeddingServer.reset();
    fs.writeFileSync(sourcePath, "export function alpha() { return 'updated'; }\nexport function gamma() { return alpha(); }\n");
    embeddingServer.block();

    const winner = await createWorker();
    const loser = await createWorker();
    winner.send({ type: "run", operation: winningOperation });
    const firstEvent = await Promise.race([
      embeddingServer.waitForRequestCount(1).then(() => ({ type: "embedding" as const })),
      winner.waitFor((message) => message.type === "result").then((message) => ({ type: "result" as const, message })),
    ]);
    if (firstEvent.type === "result") {
      throw new Error(`Winner exited before embedding: ${JSON.stringify(firstEvent.message)}`);
    }
    const ownerBefore = readOwner();
    loser.send({ type: "run", operation: losingOperation });
    const busy = await loser.waitFor((message) => message.type === "result");

    expect(busy.code).toBe("INDEX_BUSY");
    expect(embeddingServer.requestCount).toBe(1);
    expect(readOwner()).toBe(ownerBefore);

    embeddingServer.release();
    expect((await winner.waitFor((message) => message.type === "result")).ok).toBe(true);
    await winner.waitForExit();
    await loser.waitForExit();
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);
    expect(new Set(embeddingServer.inputs).size).toBe(embeddingServer.inputs.length);
    assertIndexIntegrity();
  });

  it("recovers a crashed owner safely with two concurrent reclaimers", async () => {
    await seedIndex();
    embeddingServer.reset();
    fs.writeFileSync(sourcePath, "export function recovered() { return 'after-crash'; }\n");
    embeddingServer.block();
    const crashed = await createWorker();
    crashed.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);
    const crashedOwner = JSON.parse(readOwner()) as { pid: number; token: string };
    await crashed.kill();
    embeddingServer.release();
    await embeddingServer.waitForIdle();

    const indexPath = path.join(projectRoot, ".opencode", "index");
    for (const fileName of ["vectors", "vectors.meta.json"]) {
      const targetPath = path.join(indexPath, fileName);
      fs.renameSync(targetPath, `${targetPath}.bak.${crashedOwner.pid}.${crashedOwner.token}`);
    }
    fs.writeFileSync(
      path.join(indexPath, `file-hashes.json.tmp.${crashedOwner.pid}.${crashedOwner.token}.1`),
      "interrupted",
    );

    embeddingServer.reset();
    embeddingServer.block();

    const first = await createWorker();
    const second = await createWorker();
    first.send({ type: "run", operation: "index" });
    second.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);
    const newOwner = JSON.parse(readOwner()) as { token: string };
    expect(newOwner.token).not.toBe(crashedOwner.token);

    const firstResultPromise = first.waitFor((message) => message.type === "result");
    const secondResultPromise = second.waitFor((message) => message.type === "result");
    const busy = await Promise.race([firstResultPromise, secondResultPromise]);
    expect(busy.code).toBe("INDEX_BUSY");
    expect(embeddingServer.requestCount).toBe(1);

    embeddingServer.release();
    const results = await Promise.all([firstResultPromise, secondResultPromise]);
    expect(results.filter((result) => result.ok).length).toBe(1);
    expect(results.filter((result) => result.code === "INDEX_BUSY").length).toBe(1);
    await first.waitForExit();
    await second.waitForExit();
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);
    expect(new Set(embeddingServer.inputs).size).toBe(embeddingServer.inputs.length);
    assertIndexIntegrity();
  });

  it("recovers every pending owner after the recovery process also crashes", async () => {
    await seedIndex();
    embeddingServer.reset();
    fs.writeFileSync(sourcePath, "export function recoveredTwice() { return 'after-two-crashes'; }\n");
    embeddingServer.block();

    const firstCrashed = await createWorker();
    firstCrashed.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);
    const firstOwner = JSON.parse(readOwner()) as { token: string };
    await firstCrashed.kill();
    embeddingServer.release();
    await embeddingServer.waitForIdle();

    embeddingServer.reset();
    embeddingServer.block();
    const crashedRecovery = await createWorker();
    crashedRecovery.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);
    const secondOwner = JSON.parse(readOwner()) as { token: string };
    expect(secondOwner.token).not.toBe(firstOwner.token);
    await crashedRecovery.kill();
    embeddingServer.release();
    await embeddingServer.waitForIdle();

    embeddingServer.reset();
    embeddingServer.block();
    const finalRecovery = await createWorker();
    finalRecovery.send({ type: "run", operation: "index" });
    await embeddingServer.waitForRequestCount(1);

    const indexPath = path.join(projectRoot, ".opencode", "index");
    const pendingMarkers = fs.readdirSync(indexPath).filter((name) => name.startsWith("indexing.lock.recovery."));
    expect(pendingMarkers).toHaveLength(2);

    embeddingServer.release();
    expect((await finalRecovery.waitFor((message) => message.type === "result")).ok).toBe(true);
    await finalRecovery.waitForExit();
    await embeddingServer.waitForIdle();
    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);
    expect(fs.readdirSync(indexPath).filter((name) => name.startsWith("indexing.lock.recovery."))).toEqual([]);
    assertIndexIntegrity();
  });

  it("coalesces two watcher processes without duplicate embeddings", async () => {
    const first = await createWorker();
    const second = await createWorker();
    first.send({ type: "run", operation: "watch", pauseBeforeWatchIndex: true });
    second.send({ type: "run", operation: "watch", pauseBeforeWatchIndex: true });
    await Promise.all([
      first.waitFor((message) => message.type === "watcher-ready"),
      second.waitFor((message) => message.type === "watcher-ready"),
    ]);

    fs.writeFileSync(sourcePath, "export function watched() { return 'changed'; }\n");
    // Both actual watcher deliveries must reach indexing before a provider hold starts.
    await Promise.all([
      first.waitFor((message) => message.type === "watch-attempt"),
      second.waitFor((message) => message.type === "watch-attempt"),
    ]);
    expect(embeddingServer.requestCount).toBe(0);
    embeddingServer.block();
    first.send({ type: "resume-watch-index" });
    await embeddingServer.waitForRequestCount(1);
    const ownerBefore = readOwner();
    const busyResult = second.waitFor((message) => message.type === "watch-result" && message.code === "INDEX_BUSY");
    second.send({ type: "resume-watch-index" });
    const busy = await busyResult;
    expect(busy.code).toBe("INDEX_BUSY");
    expect(embeddingServer.requestCount).toBe(1);
    expect(readOwner()).toBe(ownerBefore);

    embeddingServer.release();
    await Promise.race([
      first.waitFor((message) => message.type === "watch-result" && message.ok === true),
      second.waitFor((message) => message.type === "watch-result" && message.ok === true),
    ]);
    await Promise.all([
      first.waitFor((message) => message.type === "watch-result" && message.ok === true),
      second.waitFor((message) => message.type === "watch-result" && message.ok === true),
    ]);

    expect(embeddingServer.requestCount).toBe(1);
    expect(embeddingServer.maxActive).toBe(1);
    expect(new Set(embeddingServer.inputs).size).toBe(embeddingServer.inputs.length);
    await Promise.all([first.stop(), second.stop()]);
    assertIndexIntegrity();
  });
});
