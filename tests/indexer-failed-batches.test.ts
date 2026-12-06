import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { readFailedBatchRecords } from "../src/indexer/failed-state-persistence.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, VectorStore, hashContent } from "../src/native/index.js";
import { formatStatus } from "../src/tools/utils.js";
import { ProviderRequestError } from "../src/utils/operation-control.js";

function projectIdentityHash(projectRoot: string): string {
  return hashContent(fs.realpathSync.native(projectRoot)).slice(0, 16);
}

function readLogicalFailedBatches(filePath: string): unknown {
  // Preserve the legacy tests' logical batch assertions. Raw JSONL shape is
  // covered separately by failed-state persistence and file-batching tests.
  const latestById = new Map<string, {
    chunk: unknown;
    error: string;
    attemptCount: number;
    lastAttempt: string;
  }>();
  let anonymousId = 0;

  for (const record of readFailedBatchRecords<unknown>(filePath)) {
    for (const chunk of record.chunks) {
      const id = chunk && typeof chunk === "object" && typeof (chunk as { id?: unknown }).id === "string"
        ? (chunk as { id: string }).id
        : `anonymous-${anonymousId++}`;
      const existing = latestById.get(id);
      if (!existing || record.attemptCount >= existing.attemptCount) {
        latestById.set(id, {
          chunk,
          error: record.error,
          attemptCount: record.attemptCount,
          lastAttempt: record.lastAttempt,
        });
      }
    }
  }

  const grouped = new Map<string, {
    chunks: unknown[];
    error: string;
    attemptCount: number;
    lastAttempt: string;
  }>();
  for (const latest of latestById.values()) {
    const key = `${latest.attemptCount}:${latest.lastAttempt}:${latest.error}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.chunks.push(latest.chunk);
    } else {
      grouped.set(key, {
        chunks: [latest.chunk],
        error: latest.error,
        attemptCount: latest.attemptCount,
        lastAttempt: latest.lastAttempt,
      });
    }
  }
  return Array.from(grouped.values());
}

describe("indexer failed batch recovery", () => {
  let tempDir: string;
  let sourceFile: string;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let failEmbeddings = false;
  let _indexers: Indexer[] = [];
  let _dbs: Database[] = [];
  let _extraDirs: string[] = [];
  function trackDb(d: Database): Database { _dbs.push(d); return d; }

  beforeEach(() => {
    failEmbeddings = false;
    fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; prompt?: string };

      if (body.prompt) {
        if (body.prompt.includes("triggerFailure") && !body.prompt.includes("Part ")) {
          return new Response(JSON.stringify({ error: "the input length exceeds the context length" }), { status: 500 });
        }

        return new Response(JSON.stringify({
          embedding: Array.from({ length: 768 }, () => 0.1),
        }), { status: 200 });
      }

      const texts = Array.isArray(body.input) ? body.input : [];

      if (failEmbeddings) {
        return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
      }

      const data = texts.map((text) => {
        let seed = 0;
        for (const ch of text) {
          seed = (seed * 31 + ch.charCodeAt(0)) % 1000;
        }
        const embedding = Array.from({ length: 8 }, (_, idx) => ((seed + idx * 17) % 997) / 997);
        return { embedding };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "failed-batches-indexer-"));
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    sourceFile = path.join(tempDir, "src", "index.ts");
    fs.writeFileSync(
      sourceFile,
      [
        "export function alpha() {",
        "  return 'alpha';",
        "}",
        "",
        "export function beta() {",
        "  return alpha();",
        "}",
      ].join("\n"),
      "utf-8"
    );
  });

  afterEach(async () => {
    await Promise.all(_indexers.map((i) => i.close()));
    _indexers = [];
    _dbs.forEach((d) => d.close());
    _dbs = [];
    fetchSpy.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const dir of _extraDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    _extraDirs = [];
  });

  function createIndexer(overrides: Record<string, unknown> = {}): Indexer {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      debug: {
        enabled: true,
        logLevel: "warn",
        logSearch: false,
        logEmbedding: false,
        logCache: false,
        logGc: false,
        logBranch: false,
        metrics: false,
      },
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
      },
      ...overrides,
    });

    return _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
  }

  function createIncludeExcludedIndexer(exclude?: string[]): Indexer {
    const selectedPatterns = ["build-tools/**", "vendor/internal/**", ".github/**"];
    const rawConfig: Record<string, unknown> = {
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      include: selectedPatterns,
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
        includeExcluded: selectedPatterns,
      },
    };
    if (exclude !== undefined) rawConfig.exclude = exclude;

    return _indexers[_indexers.push(new Indexer(tempDir, parseConfig(rawConfig), "opencode")) - 1];
  }

  function writeIncludeExcludedSources(): string[] {
    const sources = [
      {
        filePath: path.join(tempDir, "build-tools", "generated", "retry.ts"),
        marker: "includeExcludedBuildRetryMarker",
      },
      {
        filePath: path.join(tempDir, "vendor", "internal", "generated", "retry.ts"),
        marker: "includeExcludedVendorRetryMarker",
      },
      {
        filePath: path.join(tempDir, ".github", "workflows", "retry.ts"),
        marker: "includeExcludedHiddenRetryMarker",
      },
    ];
    for (const source of sources) {
      fs.mkdirSync(path.dirname(source.filePath), { recursive: true });
      fs.writeFileSync(
        source.filePath,
        `export function ${source.marker}() { return "${source.marker}"; }\n`,
        "utf-8",
      );
    }
    return sources.map((source) => source.marker);
  }

  function captureSuccessfulEmbeddingTexts(): string[] {
    const embedTexts: string[] = [];
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; prompt?: string };
      const texts = Array.isArray(body.input) ? body.input : (body.prompt ? [body.prompt] : []);
      embedTexts.push(...texts);
      return new Response(JSON.stringify({
        data: texts.map(() => ({ embedding: Array.from({ length: 8 }, () => 0.1) })),
        usage: { total_tokens: Math.max(1, texts.length * 8) },
      }), { status: 200 });
    });
    return embedTexts;
  }

  function expectAllMarkersEmbedded(embedTexts: string[], markers: string[]): void {
    for (const marker of markers) {
      expect(embedTexts.some((text) => text.includes(marker))).toBe(true);
    }
  }

  function expectNoMarkersEmbedded(embedTexts: string[], markers: string[]): void {
    for (const marker of markers) {
      expect(embedTexts.some((text) => text.includes(marker))).toBe(false);
    }
  }

  function createLimitedBatchIndexer(maxBatchSize: number): Indexer {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
        maxBatchSize,
      },
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
      },
    });

    return _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
  }

  function createOllamaIndexer(): Indexer {
    const config = parseConfig({
      embeddingProvider: "ollama",
      embeddingModel: "nomic-embed-text",
      // These tests verify per-text recovery machinery (truncation, splitting,
      // attemptCount, same-run failure isolation), which requires one chunk per
      // batch. The batched /api/embed fast path is covered in ollama-embed.test.ts.
      embedding: { batch: { maxBatchItems: 1 } },
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
      },
    });

    return _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
  }

  // Ollama indexer with the DEFAULT batch size (no maxBatchItems pin). Used by
  // the recovery-isolation regression test, which needs the batched main run to
  // fail a whole batch and the recovery run to re-embed one chunk per request.
  function createBatchedOllamaIndexer(): Indexer {
    const config = parseConfig({
      embeddingProvider: "ollama",
      embeddingModel: "nomic-embed-text",
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
      },
    });

    return _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
  }

  it("retries saved failed batches on a later successful rerun without force", async () => {
    const indexer = createIndexer();

    failEmbeddings = true;
    const failedStats = await indexer.index();
    expect(failedStats.failedChunks).toBeGreaterThan(0);

    const failedStatus = await indexer.getStatus();
    expect(failedStatus.indexed).toBe(false);
    expect(failedStatus.failedBatchesCount).toBeGreaterThan(0);

    failEmbeddings = false;
    const recoveredStats = await indexer.index();
    expect(recoveredStats.failedChunks).toBe(0);
    expect(recoveredStats.indexedChunks).toBeGreaterThan(0);

    const recoveredStatus = await indexer.getStatus();
    expect(recoveredStatus.indexed).toBe(true);
    expect(recoveredStatus.failedBatchesCount).toBe(0);
    expect(recoveredStatus.failedBatchesPath).toBeUndefined();
  });

  it("forwards provider failures while preparing a missing branch index", async () => {
    const indexer = createIndexer();
    const onProviderError = vi.fn();
    failEmbeddings = true;

    const result = await indexer.indexBranchIfMissing(
      "default",
      "a".repeat(40),
      undefined,
      { onProviderError },
    );

    expect(result.prepared).toBe(true);
    expect(result.stats?.failedChunks).toBeGreaterThan(0);
    expect(onProviderError).toHaveBeenCalledWith(expect.any(ProviderRequestError));
  });

  it("drops excluded files from incremental retries of stale failed batches", async () => {
    fs.mkdirSync(path.join(tempDir, "toms_common"), { recursive: true });
    const excludedSql = path.join(tempDir, "toms_common", "huge.sql");
    fs.writeFileSync(excludedSql, "SELECT 1;\n".repeat(20), "utf-8");

    failEmbeddings = true;
    const firstIndexer = createIndexer();
    const failedStats = await firstIndexer.index();
    expect(failedStats.failedChunks).toBeGreaterThan(0);
    expect((await firstIndexer.getStatus()).failedBatchesCount).toBeGreaterThan(0);
    await firstIndexer.close();

    const embedTexts: string[] = [];
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; prompt?: string };
      const texts = Array.isArray(body.input) ? body.input : (body.prompt ? [body.prompt] : []);
      embedTexts.push(...texts);

      const data = texts.map((text) => {
        let seed = 0;
        for (const ch of text) {
          seed = (seed * 31 + ch.charCodeAt(0)) % 1000;
        }
        const embedding = Array.from({ length: 8 }, (_, idx) => ((seed + idx * 17) % 997) / 997);
        return { embedding };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    const secondIndexer = createIndexer({
      exclude: ["**/toms_common/**", "**/.opencode/**", "**/.git/**", "**/node_modules/**"],
    });
    const recoveredStats = await secondIndexer.index();
    expect(recoveredStats.failedChunks).toBe(0);
    expect(recoveredStats.skippedFiles.some((entry) => (
      entry.reason === "excluded" && entry.path.replace(/\\/g, "/").includes("toms_common")
    ))).toBe(true);

    const recoveredStatus = await secondIndexer.getStatus();
    expect(recoveredStatus.failedBatchesCount).toBe(0);
    expect(embedTexts.some((text) => text.includes("SELECT 1"))).toBe(false);

    const retry = await secondIndexer.retryFailedBatches();
    expect(retry.remaining).toBe(0);
    expect(retry.failed).toBe(0);
  });

  it("retryFailedBatches discards chunks whose files are now excluded", async () => {
    fs.mkdirSync(path.join(tempDir, "toms_common"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "toms_common", "huge.sql"), "SELECT 1;\n".repeat(20), "utf-8");

    failEmbeddings = true;
    const firstIndexer = createIndexer();
    await firstIndexer.index();
    expect((await firstIndexer.getStatus()).failedBatchesCount).toBeGreaterThan(0);
    await firstIndexer.close();

    const embedTexts: string[] = [];
    failEmbeddings = false;
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; prompt?: string };
      const texts = Array.isArray(body.input) ? body.input : (body.prompt ? [body.prompt] : []);
      embedTexts.push(...texts);

      const data = texts.map((text) => {
        let seed = 0;
        for (const ch of text) {
          seed = (seed * 31 + ch.charCodeAt(0)) % 1000;
        }
        const embedding = Array.from({ length: 8 }, (_, idx) => ((seed + idx * 17) % 997) / 997);
        return { embedding };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    const secondIndexer = createIndexer({
      exclude: ["**/toms_common/**", "**/.opencode/**", "**/.git/**", "**/node_modules/**"],
    });
    const retry = await secondIndexer.retryFailedBatches();
    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expect(embedTexts.some((text) => text.includes("SELECT 1"))).toBe(false);
    expect((await secondIndexer.getStatus()).failedBatchesCount).toBe(0);
  });

  it("keeps includeExcluded failed chunks eligible for incremental recovery with derived default excludes", async () => {
    const markers = writeIncludeExcludedSources();
    failEmbeddings = true;
    const firstIndexer = createIncludeExcludedIndexer();
    const failedStats = await firstIndexer.index();
    expect(failedStats.failedChunks).toBeGreaterThan(0);
    expect((await firstIndexer.getStatus()).failedBatchesCount).toBeGreaterThan(0);
    await firstIndexer.close();

    failEmbeddings = false;
    fetchSpy.mockClear();
    const embedTexts = captureSuccessfulEmbeddingTexts();
    const secondIndexer = createIncludeExcludedIndexer();
    const recoveredStats = await secondIndexer.index();

    expect(recoveredStats.failedChunks).toBe(0);
    expect(recoveredStats.indexedChunks).toBeGreaterThan(0);
    expectAllMarkersEmbedded(embedTexts, markers);
    expect((await secondIndexer.getStatus()).failedBatchesCount).toBe(0);
  });

  it("keeps includeExcluded failed chunks eligible for retryFailedBatches with derived default excludes", async () => {
    const markers = writeIncludeExcludedSources();
    failEmbeddings = true;
    const firstIndexer = createIncludeExcludedIndexer();
    await firstIndexer.index();
    expect((await firstIndexer.getStatus()).failedBatchesCount).toBeGreaterThan(0);
    await firstIndexer.close();

    failEmbeddings = false;
    fetchSpy.mockClear();
    const embedTexts = captureSuccessfulEmbeddingTexts();
    const secondIndexer = createIncludeExcludedIndexer();
    const retry = await secondIndexer.retryFailedBatches();

    expect(retry.succeeded).toBeGreaterThan(0);
    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expectAllMarkersEmbedded(embedTexts, markers);
    expect((await secondIndexer.getStatus()).failedBatchesCount).toBe(0);
  });

  it("incremental recovery discards includeExcluded stale retries when explicit excludes overlap", async () => {
    const markers = writeIncludeExcludedSources();
    failEmbeddings = true;
    const firstIndexer = createIncludeExcludedIndexer();
    await firstIndexer.index();
    expect((await firstIndexer.getStatus()).failedBatchesCount).toBeGreaterThan(0);
    await firstIndexer.close();

    failEmbeddings = false;
    fetchSpy.mockClear();
    const embedTexts = captureSuccessfulEmbeddingTexts();
    const secondIndexer = createIncludeExcludedIndexer([
      "build-tools/**",
      "vendor/internal/**",
      ".github/**",
    ]);
    const recoveredStats = await secondIndexer.index();

    expect(recoveredStats.failedChunks).toBe(0);
    expect(recoveredStats.indexedChunks).toBe(0);
    expectNoMarkersEmbedded(embedTexts, markers);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await secondIndexer.getStatus()).failedBatchesCount).toBe(0);
  });

  it("retryFailedBatches discards includeExcluded stale retries when explicit excludes overlap", async () => {
    const markers = writeIncludeExcludedSources();
    failEmbeddings = true;
    const firstIndexer = createIncludeExcludedIndexer();
    await firstIndexer.index();
    expect((await firstIndexer.getStatus()).failedBatchesCount).toBeGreaterThan(0);
    await firstIndexer.close();

    failEmbeddings = false;
    fetchSpy.mockClear();
    const embedTexts = captureSuccessfulEmbeddingTexts();
    const secondIndexer = createIncludeExcludedIndexer([
      "build-tools/**",
      "vendor/internal/**",
      ".github/**",
    ]);
    const retry = await secondIndexer.retryFailedBatches();

    expect(retry.succeeded).toBe(0);
    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expectNoMarkersEmbedded(embedTexts, markers);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await secondIndexer.getStatus()).failedBatchesCount).toBe(0);
  });

  it("clears stale failed batch warnings after a clean no-op run", async () => {
    const indexer = createIndexer();

    failEmbeddings = true;
    await indexer.index();

    failEmbeddings = false;
    await indexer.index();

    const recoveredStatus = await indexer.getStatus();
    expect(recoveredStatus.failedBatchesCount).toBe(0);

    const noopStats = await indexer.index();
    expect(noopStats.failedChunks).toBe(0);

    const noopStatus = await indexer.getStatus();
    expect(noopStatus.indexed).toBe(true);
    expect(noopStatus.failedBatchesCount).toBe(0);
    expect(noopStatus.failedBatchesPath).toBeUndefined();
  });

  it("recommends a normal rerun before force rebuilds in failed batch guidance", () => {
    const message = formatStatus({
      indexed: false,
      vectorCount: 0,
      provider: "google",
      model: "gemini-embedding-001",
      indexPath: "/tmp/index",
      currentBranch: "default",
      baseBranch: "default",
      compatibility: null,
      failedBatchesCount: 2,
      failedBatchesPath: "/tmp/index/failed-batches.json",
    });

    expect(message).toContain("rerun index_codebase normally");
    expect(message).toContain("retry the saved failed batches");
    expect(message).toContain("Use force=true only for a full rebuild or compatibility reset");
  });

  it("isolates ollama embedding failures to the offending chunk", async () => {
    const safeFile = path.join(tempDir, "src", "safe.ts");
    fs.writeFileSync(safeFile, "export function safeChunk() { return 'ok'; }\n", "utf-8");

    fs.writeFileSync(
      sourceFile,
      [
        "export const alpha = 'alpha';",
        "export const beta = 'beta';",
        "export const gamma = 'gamma';",
        "export const delta = 'delta';",
        "export const epsilon = 'epsilon';",
        "export const zeta = 'zeta';",
        "export const eta = 'eta';",
        "export const theta = 'theta';",
        "export const triggerFailure = 'triggerFailure';",
        "export const iota = 'iota';",
        "export const kappa = 'kappa';",
        "export const lambda = 'lambda';",
        "export const mu = 'mu';",
        "export const nu = 'nu';",
        "export const xi = 'xi';",
        "export const omicron = 'omicron';",
        "export const pi = 'pi';",
        "export const rho = 'rho';",
        "export const sigma = 'sigma';",
        "export const tau = 'tau';",
        "export const upsilon = 'upsilon';",
        "export const phi = 'phi';",
        "export const chi = 'chi';",
        "export const psi = 'psi';",
        "export const omega = 'omega';",
        "export const stillWorks = 'stillWorks';",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createOllamaIndexer();
    const stats = await indexer.index();

    expect(stats.indexedChunks).toBeGreaterThan(0);
    expect(stats.failedChunks).toBeGreaterThan(0);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBeGreaterThan(0);
  });

  it("splits oversized ollama chunks into pooled sub-requests before embedding", async () => {
    const embedPrompts: string[] = [];
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      const prompt = body.prompt ?? "";
      embedPrompts.push(prompt);

      if (prompt.length > 8200) {
        return new Response(JSON.stringify({ error: "the input length exceeds the context length" }), { status: 500 });
      }

      const seed = prompt.length % 17;
      return new Response(JSON.stringify({
        embedding: Array.from({ length: 768 }, (_, idx) => seed + idx / 1000),
      }), { status: 200 });
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function oversizedChunk() {",
        `  const blob = ${JSON.stringify("triggerFailure ".repeat(900))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createOllamaIndexer();
    const stats = await indexer.index();

    expect(stats.failedChunks).toBe(0);
    expect(stats.indexedChunks).toBeGreaterThan(0);
    expect(embedPrompts.length).toBeGreaterThan(1);
    expect(embedPrompts.some((prompt) => prompt.includes("Part 1/"))).toBe(true);
    expect(embedPrompts.some((prompt) => prompt.includes("Part 2/"))).toBe(true);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(0);
  });

  it("recovers split ollama chunks when provider retries need extra truncation below the estimated limit", async () => {
    const embedPrompts: string[] = [];
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      const prompt = body.prompt ?? "";
      embedPrompts.push(prompt);

      if (prompt.length > 6000) {
        return new Response(JSON.stringify({ error: "the input length exceeds the context length" }), { status: 500 });
      }

      const seed = prompt.length % 19;
      return new Response(JSON.stringify({
        embedding: Array.from({ length: 768 }, (_, idx) => seed + idx / 1000),
      }), { status: 200 });
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function denseOversizedChunk() {",
        `  const blob = ${JSON.stringify("dense<>symbols{}[]() ".repeat(1400))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createOllamaIndexer();
    const stats = await indexer.index();

    expect(stats.failedChunks).toBe(0);
    expect(stats.indexedChunks).toBeGreaterThan(0);
    expect(embedPrompts.length).toBeGreaterThan(1);
    expect(embedPrompts.some((prompt) => prompt.includes("Part 1/"))).toBe(true);
    expect(embedPrompts.some((prompt, idx) => idx > 0 && prompt.length < embedPrompts[0]!.length)).toBe(true);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(0);
  });

  it("rebuilds legacy failed-batch prompts with the current split strategy", async () => {
    const indexer = createOllamaIndexer();
    await indexer.initialize();

    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    fs.mkdirSync(path.dirname(failedBatchesPath), { recursive: true });
    fs.writeFileSync(
      failedBatchesPath,
      JSON.stringify([
        {
          chunks: [
            {
              id: "legacy-oversized",
              text: "triggerFailure legacy prompt",
              content: "triggerFailure ".repeat(900),
              contentHash: "legacy-hash",
              metadata: {
                filePath: sourceFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "legacy-hash",
                name: "legacyOversized",
              },
            },
          ],
          error: "legacy oversize failure",
          attemptCount: 1,
          lastAttempt: new Date().toISOString(),
        },
      ], null, 2),
      "utf-8"
    );

    const embedPrompts: string[] = [];
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      const prompt = body.prompt ?? "";
      embedPrompts.push(prompt);

      if (prompt.includes("triggerFailure") && !prompt.includes("Part ")) {
        return new Response(JSON.stringify({ error: "the input length exceeds the context length" }), { status: 500 });
      }

      return new Response(JSON.stringify({
        embedding: Array.from({ length: 768 }, () => 0.1),
      }), { status: 200 });
    });

    const retry = await indexer.retryFailedBatches();

    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expect(retry.succeeded).toBe(1);
    expect(embedPrompts.length).toBeGreaterThan(1);
    expect(embedPrompts.some((prompt) => prompt.includes("Part 1/"))).toBe(true);
    expect(embedPrompts.some((prompt) => prompt.includes("Part 2/"))).toBe(true);
  });

  it("rebuilds retryable legacy failed-batch prompts with the provider-aware split budget", async () => {
    const indexer = createOllamaIndexer();
    await indexer.initialize();

    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    fs.mkdirSync(path.dirname(failedBatchesPath), { recursive: true });
    fs.writeFileSync(
      failedBatchesPath,
      JSON.stringify([
        {
          chunks: [
            {
              id: "legacy-retryable",
              text: "triggerFailure legacy retryable prompt",
              content: "triggerFailure ".repeat(900),
              contentHash: "legacy-retryable-hash",
              metadata: {
                filePath: sourceFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "legacy-retryable-hash",
                name: "legacyRetryable",
              },
            },
          ],
          error: "legacy retryable oversize failure",
          attemptCount: 1,
          lastAttempt: new Date().toISOString(),
        },
      ], null, 2),
      "utf-8"
    );

    fs.writeFileSync(
      sourceFile,
      [
        "export function legacyRetryable() {",
        `  return ${JSON.stringify("triggerFailure ".repeat(900))};`,
        "}",
      ].join("\n"),
      "utf-8"
    );

    const embedPrompts: string[] = [];
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      const prompt = body.prompt ?? "";
      embedPrompts.push(prompt);

      if (prompt.includes("triggerFailure") && !prompt.includes("Part ")) {
        return new Response(JSON.stringify({ error: "the input length exceeds the context length" }), { status: 500 });
      }

      return new Response(JSON.stringify({
        embedding: Array.from({ length: 768 }, () => 0.1),
      }), { status: 200 });
    });

    const stats = await indexer.index();

    expect(stats.failedChunks).toBe(0);
    expect(stats.indexedChunks).toBeGreaterThan(0);
    expect(embedPrompts.length).toBeGreaterThan(1);
    expect(embedPrompts.some((prompt) => prompt.includes("Part 1/"))).toBe(true);
    expect(embedPrompts.some((prompt) => prompt.includes("Part 2/"))).toBe(true);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(0);
  });

  it("pools split custom-provider chunks across multiple embedBatch calls", async () => {
    const requestSizes: number[] = [];
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      requestSizes.push(texts.length);

      const data = texts.map((text, textIndex) => {
        const seed = (text.length + textIndex) % 23;
        return {
          embedding: Array.from({ length: 8 }, (_, idx) => seed + idx / 100),
        };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function oversizedCustomChunk() {",
        `  const blob = ${JSON.stringify("segment ".repeat(1500))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createLimitedBatchIndexer(1);
    const stats = await indexer.index();

    expect(stats.failedChunks).toBe(0);
    expect(stats.indexedChunks).toBe(1);
    expect(requestSizes.length).toBeGreaterThan(1);
    expect(requestSizes.every((size) => size <= 1)).toBe(true);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(0);
  });

  it("waits for all split parts before pooling when custom-provider calls complete out of order", async () => {
    let callCount = 0;
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      const currentCall = callCount++;

      if (currentCall === 0) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      const data = texts.map((text, textIndex) => {
        const seed = (text.length + textIndex + currentCall) % 31;
        return {
          embedding: Array.from({ length: 8 }, (_, idx) => seed + idx / 100),
        };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function outOfOrderSplitChunk() {",
        `  const blob = ${JSON.stringify("out-of-order ".repeat(1500))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createLimitedBatchIndexer(1);
    const stats = await indexer.index();

    expect(stats.failedChunks).toBe(0);
    expect(stats.indexedChunks).toBe(1);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(0);
  });

  it("retries split custom-provider failed batches across multiple embedBatch calls", async () => {
    let firstChunkAttempt = true;
    const requestSizes: number[] = [];
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      requestSizes.push(texts.length);

      if (firstChunkAttempt && texts.some((text) => text.includes("Part 1/"))) {
        firstChunkAttempt = false;
        return new Response(JSON.stringify({ error: "transient batch failure" }), { status: 500 });
      }

      const data = texts.map((text, textIndex) => {
        const seed = (text.length + textIndex) % 29;
        return {
          embedding: Array.from({ length: 8 }, (_, idx) => seed + idx / 100),
        };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function retryableSplitChunk() {",
        `  const blob = ${JSON.stringify("retryable ".repeat(1400))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createLimitedBatchIndexer(1);
    const failedStats = await indexer.index();

    expect(failedStats.failedChunks).toBe(1);
    expect(failedStats.indexedChunks).toBe(0);

    const retry = await indexer.retryFailedBatches();

    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expect(retry.succeeded).toBe(1);
    expect(requestSizes.length).toBeGreaterThan(1);
    expect(requestSizes.every((size) => size <= 1)).toBe(true);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(0);
  });

  it("waits for all split retry parts before pooling when retry calls complete out of order", async () => {
    let firstChunkAttempt = true;
    let callCount = 0;
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      const currentCall = callCount++;

      if (firstChunkAttempt && texts.some((text) => text.includes("Part 1/"))) {
        firstChunkAttempt = false;
        return new Response(JSON.stringify({ error: "transient batch failure" }), { status: 500 });
      }

      if (currentCall % 2 === 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      const data = texts.map((text, textIndex) => {
        const seed = (text.length + textIndex + currentCall) % 41;
        return {
          embedding: Array.from({ length: 8 }, (_, idx) => seed + idx / 100),
        };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function outOfOrderRetrySplitChunk() {",
        `  const blob = ${JSON.stringify("retry-out-of-order ".repeat(1400))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createLimitedBatchIndexer(1);
    const failedStats = await indexer.index();

    expect(failedStats.failedChunks).toBe(1);
    expect(failedStats.indexedChunks).toBe(0);

    const retry = await indexer.retryFailedBatches();

    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expect(retry.succeeded).toBe(1);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(0);
  });

  it("deduplicates repeated retry failures for the same split chunk", async () => {
    const requestSizes: number[] = [];
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      requestSizes.push(texts.length);

      return new Response(JSON.stringify({ error: "persistent split failure" }), { status: 500 });
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function persistentlyFailingSplitChunk() {",
        `  const blob = ${JSON.stringify("persistent ".repeat(1400))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createLimitedBatchIndexer(1);
    const failedStats = await indexer.index();

    expect(failedStats.failedChunks).toBe(1);
    expect(failedStats.indexedChunks).toBe(0);

    const retry = await indexer.retryFailedBatches();

    expect(retry.succeeded).toBe(0);
    expect(retry.failed).toBe(1);
    expect(retry.remaining).toBe(1);
    expect(requestSizes.length).toBeGreaterThan(1);
    expect(requestSizes.every((size) => size <= 1)).toBe(true);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(1);
  });

  it("increments attemptCount when the same split chunk fails multiple times in one index run", async () => {
    const embedPrompts: string[] = [];
    fetchSpy.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({
          models: [{ name: "nomic-embed-text" }],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      const prompt = body.prompt ?? "";
      embedPrompts.push(prompt);

      if (prompt.includes("same-run-failure")) {
        return new Response(JSON.stringify({ error: "persistent split failure" }), { status: 500 });
      }

      return new Response(JSON.stringify({
        embedding: Array.from({ length: 768 }, () => 0.1),
      }), { status: 200 });
    });

    fs.writeFileSync(
      sourceFile,
      [
        "export function persistentlyFailingSameRunSplitChunk() {",
        `  const blob = ${JSON.stringify("same-run-failure ".repeat(900))};`,
        "  return blob.length;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createOllamaIndexer();
    const failedStats = await indexer.index();

    expect(failedStats.failedChunks).toBe(1);
    expect(failedStats.indexedChunks).toBe(0);
    expect(embedPrompts.length).toBeGreaterThan(1);
    expect(embedPrompts.every((prompt) => prompt.includes("Part "))).toBe(true);

    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    const persistedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
      chunks: Array<{ id: string }>;
      attemptCount: number;
      error: string;
    }>;

    expect(persistedBatches).toHaveLength(1);
    expect(persistedBatches[0]?.chunks[0]?.id).toBeDefined();
    expect(persistedBatches[0]?.attemptCount).toBeGreaterThan(1);
    expect(persistedBatches[0]?.error).toBe("Ollama embedding provider returned HTTP 500.");
  });

  it("isolates a permanently-failing chunk from healthy chunks on the recovery run (batched ollama)", async () => {
    // A poison chunk deterministically fails with a NON-fallback error (HTTP 500,
    // not context-length). With the default 16-item batch, run 1 fails the whole
    // batch that contains the poison. The recovery run re-embeds one chunk per
    // request, so the poison fails alone and the healthy chunks that shared its
    // batch index. Without the recovery-path override this regresses: recovery
    // re-batches the failed chunks together and the poison fails them all again.
    fetchSpy.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "nomic-embed-text" }] }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[]; prompt?: string };
      const isPoison = (text: string) => text.includes("POISON");
      if (String(url).endsWith("/api/embed")) {
        const texts = Array.isArray(body.input) ? body.input : [];
        if (texts.some(isPoison)) {
          return new Response(JSON.stringify({ error: "persistent failure" }), { status: 500 });
        }
        return new Response(JSON.stringify({
          embeddings: texts.map(() => Array.from({ length: 768 }, () => 0.1)),
        }), { status: 200 });
      }
      if (String(url).endsWith("/api/embeddings")) {
        if (isPoison(body.prompt ?? "")) {
          return new Response(JSON.stringify({ error: "persistent failure" }), { status: 500 });
        }
        return new Response(JSON.stringify({ embedding: Array.from({ length: 768 }, () => 0.1) }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${String(url)}`);
    });

    const lines: string[] = [];
    for (let i = 0; i < 30; i++) {
      lines.push(`export const healthy${i} = 'healthy${i}';`);
    }
    lines.splice(15, 0, "export const POISON = 'POISON';");
    fs.writeFileSync(sourceFile, lines.join("\n"), "utf-8");

    const indexer = createBatchedOllamaIndexer();
    const first = await indexer.index();
    // Run 1: the batch containing POISON fails wholesale (non-fallback 500).
    expect(first.failedChunks).toBeGreaterThan(0);

    // Recovery run: failed chunks are re-embedded one per request, so only the
    // poison chunk stays failed and its healthy co-batch chunks get indexed.
    const recovered = await indexer.index();
    expect(recovered.indexedChunks).toBeGreaterThan(0);
    expect(recovered.failedChunks).toBe(1);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(1);
  });

  it("persists failed batches when storage fails after pooling embeddings", async () => {
    const addBatchSpy = vi.spyOn(VectorStore.prototype, "addBatch").mockImplementation(() => {
      throw new Error("vector store write failed");
    });

    try {
      const indexer = createIndexer();
      const failedStats = await indexer.index();

      expect(failedStats.failedChunks).toBe(1);
      expect(failedStats.indexedChunks).toBe(0);

      const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
      const persistedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
        chunks: Array<{ id: string }>;
        error: string;
        attemptCount: number;
      }>;

      expect(persistedBatches).toHaveLength(1);
      expect(persistedBatches.every((batch) => batch.error.includes("vector store write failed"))).toBe(true);
      expect(persistedBatches.every((batch) => batch.attemptCount === 1)).toBe(true);

      const status = await indexer.getStatus();
      expect(status.failedBatchesCount).toBe(1);
    } finally {
      addBatchSpy.mockRestore();
    }
  });

  it("does not double-count mixed request failures and storage failures during retry", async () => {
    let firstRetryRun = true;
    const addBatchSpy = vi.spyOn(VectorStore.prototype, "addBatch").mockImplementation(() => {
      if (firstRetryRun) {
        throw new Error("vector store write failed");
      }
    });

    try {
      fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
        const texts = Array.isArray(body.input) ? body.input : [];

        if (firstRetryRun && texts.some((text) => text.includes("Part 1/"))) {
          return new Response(JSON.stringify({ error: "transient batch failure" }), { status: 500 });
        }

        const data = texts.map((text, textIndex) => {
          const seed = (text.length + textIndex) % 37;
          return {
            embedding: Array.from({ length: 8 }, (_, idx) => seed + idx / 100),
          };
        });

        return new Response(
          JSON.stringify({
            data,
            usage: { total_tokens: Math.max(1, texts.length * 8) },
          }),
          { status: 200 }
        );
      });

      fs.writeFileSync(
        sourceFile,
        [
          "export function mixedRetryFailureChunk() {",
          `  const blob = ${JSON.stringify("retry-mixed ".repeat(1400))};`,
          "  return blob.length;",
          "}",
        ].join("\n"),
        "utf-8"
      );

      const indexer = createLimitedBatchIndexer(1);
      const failedStats = await indexer.index();

      expect(failedStats.failedChunks).toBe(1);
      expect(failedStats.indexedChunks).toBe(0);

      const retry = await indexer.retryFailedBatches();
      firstRetryRun = false;

      expect(retry.succeeded).toBe(0);
      expect(retry.failed).toBe(1);
      expect(retry.remaining).toBe(1);

      const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
      const persistedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
        chunks: Array<{ id: string }>;
        error: string;
        attemptCount: number;
      }>;

      expect(persistedBatches).toHaveLength(1);
      expect(persistedBatches[0]?.attemptCount).toBe(2);
      expect(persistedBatches[0]?.error).toBe("Custom embedding provider returned HTTP 500.");
    } finally {
      addBatchSpy.mockRestore();
    }
  });

  it("keeps a retried chunk in failed batches when storage fails after pooling", async () => {
    let failStorageOnRetry = false;
    const addBatchSpy = vi.spyOn(VectorStore.prototype, "addBatch").mockImplementation(() => {
      if (failStorageOnRetry) {
        throw new Error("vector store write failed");
      }
    });

    try {
      const indexer = createIndexer();
      const failedStats = await indexer.index();

      expect(failedStats.failedChunks).toBe(0);
      expect(failedStats.indexedChunks).toBeGreaterThan(0);

      const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
      fs.writeFileSync(
        failedBatchesPath,
        JSON.stringify([
          {
            chunks: [
              {
                id: "chunk_abc123",
                text: "export function alpha() { return 'alpha'; }",
                content: "export function alpha() { return 'alpha'; }",
                contentHash: "retry-hash",
                metadata: {
                  filePath: sourceFile,
                  startLine: 1,
                  endLine: 3,
                  language: "typescript",
                  chunkType: "function",
                  hash: "retry-hash",
                  name: "alpha",
                },
              },
            ],
            error: "previous failure",
            attemptCount: 1,
            lastAttempt: new Date().toISOString(),
          },
        ], null, 2),
        "utf-8"
      );

      failStorageOnRetry = true;
      const retry = await indexer.retryFailedBatches();

      expect(retry.succeeded).toBe(0);
      expect(retry.failed).toBe(1);
      expect(retry.remaining).toBe(1);

      const persistedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
        chunks: Array<{ id: string }>;
        error: string;
        attemptCount: number;
      }>;

      expect(persistedBatches).toHaveLength(1);
      expect(persistedBatches[0]?.chunks[0]?.id).toBe("chunk_abc123");
      expect(persistedBatches[0]?.error).toContain("vector store write failed");
      expect(persistedBatches[0]?.attemptCount).toBe(2);
    } finally {
      addBatchSpy.mockRestore();
    }
  });

  it("coalesces same-run failed chunks back into one persisted failed batch", async () => {
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];

      if (texts.length > 0) {
        return new Response(JSON.stringify({ error: "shared batch failure" }), { status: 500 });
      }

      return new Response(
        JSON.stringify({
          data: [],
          usage: { total_tokens: 0 },
        }),
        { status: 200 }
      );
    });

    const secondFile = path.join(tempDir, "src", "second.ts");
    fs.writeFileSync(
      sourceFile,
      [
        "export function alpha() {",
        "  return 'alpha';",
        "}",
        "",
        "export function beta() {",
        "  return alpha();",
        "}",
      ].join("\n"),
      "utf-8"
    );
    fs.writeFileSync(
      secondFile,
      [
        "export function gamma() {",
        "  return 'gamma';",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const indexer = createIndexer();
    const failedStats = await indexer.index();

    expect(failedStats.failedChunks).toBe(2);
    expect(failedStats.indexedChunks).toBe(0);

    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    const persistedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
      chunks: Array<{ id: string }>;
      error: string;
      attemptCount: number;
    }>;

    expect(persistedBatches).toHaveLength(1);
    expect(persistedBatches[0]?.chunks).toHaveLength(2);
    expect(persistedBatches[0]?.error).toBe("Custom embedding provider returned HTTP 500.");
    expect(persistedBatches[0]?.attemptCount).toBe(1);

    const status = await indexer.getStatus();
    expect(status.failedBatchesCount).toBe(1);
  });

  it("reports remaining failed batches using the coalesced persisted count", async () => {
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];

      if (texts.length > 0) {
        return new Response(JSON.stringify({ error: "shared retry failure" }), { status: 500 });
      }

      return new Response(
        JSON.stringify({
          data: [],
          usage: { total_tokens: 0 },
        }),
        { status: 200 }
      );
    });

    const secondFile = path.join(tempDir, "src", "retry-second.ts");
    fs.writeFileSync(sourceFile, "export function alpha() { return 'alpha'; }\n", "utf-8");
    fs.writeFileSync(secondFile, "export function beta() { return 'beta'; }\n", "utf-8");

    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    fs.mkdirSync(path.dirname(failedBatchesPath), { recursive: true });
    fs.writeFileSync(
      failedBatchesPath,
      JSON.stringify([
        {
          chunks: [
            {
              id: "chunk_alpha",
              text: "export function alpha() { return 'alpha'; }",
              content: "export function alpha() { return 'alpha'; }",
              contentHash: "retry-alpha-hash",
              metadata: {
                filePath: sourceFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "retry-alpha-hash",
                name: "alpha",
              },
            },
            {
              id: "chunk_beta",
              text: "export function beta() { return 'beta'; }",
              content: "export function beta() { return 'beta'; }",
              contentHash: "retry-beta-hash",
              metadata: {
                filePath: secondFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "retry-beta-hash",
                name: "beta",
              },
            },
          ],
          error: "previous grouped failure",
          attemptCount: 1,
          lastAttempt: new Date().toISOString(),
        },
      ], null, 2),
      "utf-8"
    );

    const indexer = createIndexer();
    await indexer.initialize();

    const retry = await indexer.retryFailedBatches();
    const status = await indexer.getStatus();
    const persistedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
      chunks: Array<{ id: string }>;
      error: string;
      attemptCount: number;
    }>;

    expect(retry.succeeded).toBe(0);
    expect(retry.failed).toBe(2);
    expect(retry.remaining).toBe(1);
    expect(status.failedBatchesCount).toBe(1);
    expect(persistedBatches).toHaveLength(1);
    expect(persistedBatches[0]?.chunks).toHaveLength(2);
    expect(persistedBatches[0]?.error).toBe("Custom embedding provider returned HTTP 500.");
  });

  it("preserves foreign legacy failed batches without rewriting them during global scoped saves", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "failed-batches-global-home-"));
    _extraDirs.push(tempHome);
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);

    const projectA = path.join(tempDir, "project-a");
    const projectB = path.join(tempDir, "project-b");
    const projectAFile = path.join(projectA, "src", "a.ts");
    const projectBFile = path.join(projectB, "src", "b.ts");
    fs.mkdirSync(path.dirname(projectAFile), { recursive: true });
    fs.mkdirSync(path.dirname(projectBFile), { recursive: true });
    fs.writeFileSync(projectAFile, "export function alpha() { return 'a'; }\n", "utf-8");
    fs.writeFileSync(projectBFile, "export function beta() { return 'b'; }\n", "utf-8");

    const globalFailedBatchesPath = path.join(tempHome, ".opencode", "global-index", "failed-batches.json");
    fs.mkdirSync(path.dirname(globalFailedBatchesPath), { recursive: true });
    fs.writeFileSync(
      globalFailedBatchesPath,
      JSON.stringify([
        {
          chunks: [
            {
              id: "foreign-legacy",
              text: "triggerFailure foreign legacy prompt",
              content: "triggerFailure ".repeat(900),
              contentHash: "foreign-legacy-hash",
              metadata: {
                filePath: projectBFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "foreign-legacy-hash",
                name: "foreignLegacy",
              },
            },
          ],
          error: "foreign legacy oversize failure",
          attemptCount: 1,
          lastAttempt: new Date().toISOString(),
        },
      ], null, 2),
      "utf-8"
    );

    const indexer = _indexers[_indexers.push(new Indexer(projectA, parseConfig({
      embeddingProvider: "ollama",
      embeddingModel: "nomic-embed-text",
      scope: "global",
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
      },
    }), "opencode")) - 1];

    const stats = await indexer.index();
    expect(stats.failedChunks).toBe(0);

    const persistedBatches = readLogicalFailedBatches(globalFailedBatchesPath) as Array<{
      chunks: Array<{ metadata: { filePath: string }; text?: string; texts?: unknown[] }>;
    }>;
    const foreignChunk = persistedBatches
      .flatMap((batch) => batch.chunks)
      .find((chunk) => chunk.metadata.filePath === projectBFile);

    expect(foreignChunk).toBeDefined();
    expect(typeof foreignChunk?.text).toBe("string");
    expect(foreignChunk?.texts).toBeUndefined();
  });

  it("retries failed batches for a global-scope project beneath a hidden directory", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "failed-batches-hidden-parent-home-"));
    _extraDirs.push(tempHome);
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);

    const projectRoot = path.join(tempDir, ".work", "project");
    const projectFile = path.join(projectRoot, "src", "a.ts");
    const excludedFile = path.join(projectRoot, ".hidden", "ignored.ts");
    fs.mkdirSync(path.dirname(projectFile), { recursive: true });
    fs.mkdirSync(path.dirname(excludedFile), { recursive: true });
    fs.writeFileSync(projectFile, "export function alpha() { return 'a'; }\n", "utf-8");
    fs.writeFileSync(excludedFile, "export function ignored() { return 'hidden'; }\n", "utf-8");

    const globalFailedBatchesPath = path.join(tempHome, ".opencode", "global-index", "failed-batches.json");
    fs.mkdirSync(path.dirname(globalFailedBatchesPath), { recursive: true });
    fs.writeFileSync(
      globalFailedBatchesPath,
      JSON.stringify([
        {
          chunks: [
            {
              id: "hidden-parent-valid",
              text: "export function alpha() { return 'a'; }",
              content: "export function alpha() { return 'a'; }",
              contentHash: "hidden-parent-valid-hash",
              metadata: {
                filePath: projectFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "hidden-parent-valid-hash",
                name: "alpha",
              },
            },
            {
              id: "hidden-parent-excluded",
              text: "export function ignored() { return 'hidden'; }",
              content: "export function ignored() { return 'hidden'; }",
              contentHash: "hidden-parent-excluded-hash",
              metadata: {
                filePath: excludedFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "hidden-parent-excluded-hash",
                name: "ignored",
              },
            },
          ],
          error: "previous hidden-parent failure",
          attemptCount: 1,
          lastAttempt: new Date().toISOString(),
        },
      ], null, 2),
      "utf-8"
    );

    const indexer = _indexers[_indexers.push(new Indexer(projectRoot, parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      scope: "global",
      indexing: {
        watchFiles: false,
        retries: 0,
        retryDelayMs: 1,
      },
    }), "opencode")) - 1];

    await indexer.initialize();
    const retry = await indexer.retryFailedBatches();

    expect(retry.succeeded).toBe(1);
    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expect(fs.existsSync(globalFailedBatchesPath)).toBe(false);
  });

  it("logs a warning when persisted failed batches are malformed", async () => {
    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    fs.mkdirSync(path.dirname(failedBatchesPath), { recursive: true });
    fs.writeFileSync(failedBatchesPath, "{", "utf-8");
    const indexer = createIndexer();
    await indexer.initialize();
    await indexer.getStatus();

    const logs = indexer.getLogger().getLogs().filter((entry) => entry.level === "warn");
    expect(logs.some((entry) =>
      entry.message === "Failed to load failed batch state, skipping persisted retries"
      && entry.data?.failedBatchesPath === failedBatchesPath
    )).toBe(true);
  });

  it("does not retry custom-provider non-retryable errors during retryFailedBatches()", async () => {
    let embedCallCount = 0;
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      if (Array.isArray(body.input)) {
        embedCallCount += 1;
      }

      return new Response(JSON.stringify({ error: "invalid api key" }), { status: 401 });
    });

    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    fs.mkdirSync(path.dirname(failedBatchesPath), { recursive: true });
    fs.writeFileSync(
      failedBatchesPath,
      JSON.stringify([
        {
          chunks: [
            {
              id: "non-retryable-custom-provider-chunk",
              text: "export function alpha() { return 'alpha'; }",
              content: "export function alpha() { return 'alpha'; }",
              contentHash: "non-retryable-custom-provider-hash",
              metadata: {
                filePath: sourceFile,
                startLine: 1,
                endLine: 1,
                language: "typescript",
                chunkType: "function",
                hash: "non-retryable-custom-provider-hash",
                name: "alpha",
              },
            },
          ],
          error: "previous custom provider failure",
          attemptCount: 1,
          lastAttempt: new Date().toISOString(),
        },
      ], null, 2),
      "utf-8"
    );

    const retryingIndexer = _indexers[_indexers.push(new Indexer(tempDir, parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
        retries: 3,
        retryDelayMs: 1,
      },
    }), "opencode")) - 1];

    await retryingIndexer.initialize();
    const retry = await retryingIndexer.retryFailedBatches();

    expect(embedCallCount).toBe(1);
    expect(retry.succeeded).toBe(0);
    expect(retry.failed).toBe(1);
    expect(retry.remaining).toBe(1);

    const persistedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
      attemptCount: number;
      error: string;
    }>;
    expect(persistedBatches[0]?.attemptCount).toBe(2);
    expect(persistedBatches[0]?.error).toBe("Custom embedding provider returned HTTP 401.");
  });

  it("clears pending global force re-embed metadata after retryFailedBatches() recovers all remaining chunks", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "failed-batches-force-reembed-home-"));
    _extraDirs.push(tempHome);
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);

    const projectA = path.join(tempDir, "project-a");
    const projectB = path.join(tempDir, "project-b");
    const kbDir = path.join(tempDir, "shared-kb");
    const projectAFile = path.join(projectA, "src", "a.ts");
    const projectBFile = path.join(projectB, "src", "b.ts");
    const kbFile = path.join(kbDir, "docs", "shared.ts");

    fs.mkdirSync(path.dirname(projectAFile), { recursive: true });
    fs.mkdirSync(path.dirname(projectBFile), { recursive: true });
    fs.mkdirSync(path.dirname(kbFile), { recursive: true });
    fs.writeFileSync(projectAFile, "export function alpha() { return sharedDoc(); }\n", "utf-8");
    fs.writeFileSync(projectBFile, "export function beta() { return sharedDoc(); }\n", "utf-8");
    fs.writeFileSync(kbFile, "export function sharedDoc() { return 'shared'; }\n", "utf-8");
    const canonicalKbFile = fs.realpathSync.native(kbFile);

    const kbPrompt = "export function sharedDoc() { return 'shared'; }";
    let failSharedKbEmbedding = false;
    fetchSpy.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];

      if (failSharedKbEmbedding && texts.some((text) => text.includes(kbPrompt))) {
        return new Response(JSON.stringify({ error: "simulated shared kb failure" }), { status: 500 });
      }

      const data = texts.map((text) => {
        let seed = 0;
        for (const ch of text) {
          seed = (seed * 31 + ch.charCodeAt(0)) % 1000;
        }
        const embedding = Array.from({ length: 8 }, (_, idx) => ((seed + idx * 17) % 997) / 997);
        return { embedding };
      });

      return new Response(
        JSON.stringify({
          data,
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }),
        { status: 200 }
      );
    });

    const createGlobalKbIndexer = (projectRoot: string) => {
      const idx = new Indexer(projectRoot, parseConfig({
        embeddingProvider: "custom",
        customProvider: {
          baseUrl: "http://localhost:11434/v1",
          model: "mock-8d",
          dimensions: 8,
        },
        scope: "global",
        knowledgeBases: [kbDir],
        indexing: {
          watchFiles: false,
          retries: 0,
          retryDelayMs: 1,
        },
      }), "opencode");
      _indexers.push(idx);
      return idx;
    };

    await createGlobalKbIndexer(projectA).index();
    await createGlobalKbIndexer(projectB).index();

    const dbPath = path.join(tempHome, ".opencode", "global-index", "codebase.db");
    const db = trackDb(new Database(dbPath));
    const projectHash = projectIdentityHash(projectA);
    const projectABranch = `${projectHash}:default`;
    db.setMetadata(`index.embeddingStrategyVersion.${projectHash}`, "1");

    const resettingIndexer = createGlobalKbIndexer(projectA);
    await resettingIndexer.clearIndex();

    failSharedKbEmbedding = true;
    const failedStats = await resettingIndexer.index();
    expect(failedStats.failedChunks).toBeGreaterThan(0);
    expect(db.getMetadata(`index.forceReembed.${projectHash}`)).toBe("true");
    expect(db.getMetadata(`index.embeddingStrategyVersion.${projectHash}`)).toBeNull();

    const sharedChunkId = db.getChunksByFile(canonicalKbFile)[0]?.chunkId;
    expect(sharedChunkId).toBeTruthy();
    expect(db.chunkExistsOnBranch(projectABranch, sharedChunkId!)).toBe(false);

    failSharedKbEmbedding = false;
    const retryingIndexer = createGlobalKbIndexer(projectA);
    const retry = await retryingIndexer.retryFailedBatches();

    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expect(retry.succeeded).toBeGreaterThan(0);
    expect(db.getMetadata(`index.forceReembed.${projectHash}`)).toBeNull();
    expect(db.getMetadata(`index.embeddingStrategyVersion.${projectHash}`)).toBe("2");
    expect(db.chunkExistsOnBranch(projectABranch, sharedChunkId!)).toBe(true);
  });

  it("preserves previously indexed chunk in branch catalog when stale failed-batch retry fails", async () => {
    const indexer = createIndexer();

    // Step 1: Initial successful index
    const initialStats = await indexer.index();
    expect(initialStats.failedChunks).toBe(0);
    expect(initialStats.indexedChunks).toBeGreaterThan(0);

    // Step 2: Capture the actual indexed chunk id from the database
    const dbPath = path.join(tempDir, ".opencode", "index", "codebase.db");
    const dbBefore = trackDb(new Database(dbPath));
    const branches = dbBefore.getAllBranches();
    const branchKey = branches.find((b) => b.includes("default")) || branches[0];
    expect(branchKey).toBeDefined();

    const branchChunksBefore = dbBefore.getBranchChunkIds(branchKey!);
    expect(branchChunksBefore.length).toBeGreaterThan(0);
    const existingChunkId = branchChunksBefore[0];
    expect(existingChunkId).toBeDefined();

    // Step 3: Manually write a stale failed-batch entry for that same unchanged chunk
    const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
    fs.writeFileSync(
      failedBatchesPath,
      JSON.stringify([
        {
          chunks: [
            {
              id: existingChunkId,
              text: "export function alpha() { return 'alpha'; }",
              content: "export function alpha() { return 'alpha'; }",
              contentHash: "stale-hash",
              metadata: {
                filePath: "src/index.ts",
                startLine: 1,
                endLine: 3,
                language: "typescript",
                chunkType: "function",
                hash: "stale-hash",
                name: "alpha",
              },
            },
          ],
          error: "stale previous failure",
          attemptCount: 1,
          lastAttempt: new Date().toISOString(),
        },
      ], null, 2),
      "utf-8"
    );

    // Step 4: Make the later index() rerun fail embedding for that retryable chunk
    failEmbeddings = true;
    const retryStats = await indexer.index();

    // Step 5: Assert the failed batch persists AND the branch catalog still contains that chunk id
    expect(retryStats.failedChunks).toBeGreaterThan(0);

    const failedBatchesAfter = readLogicalFailedBatches(failedBatchesPath) as Array<{
      chunks: Array<{ id: string }>;
      error: string;
    }>;
    expect(failedBatchesAfter.length).toBeGreaterThan(0);
    expect(failedBatchesAfter.some((batch) => batch.chunks.some((c) => c.id === existingChunkId))).toBe(true);

    const dbAfter = trackDb(new Database(dbPath));
    const branchChunksAfter = dbAfter.getBranchChunkIds(branchKey!);
    expect(branchChunksAfter).toContain(existingChunkId);
  });

  it("restores recovered chunks to the branch catalog during retryFailedBatches()", async () => {
    failEmbeddings = true;
    const initialIndexer = createIndexer();
    const failedStats = await initialIndexer.index();
    expect(failedStats.failedChunks).toBeGreaterThan(0);

    const dbPath = path.join(tempDir, ".opencode", "index", "codebase.db");
    const dbBefore = trackDb(new Database(dbPath));
    const branchKey = "default";
    expect(dbBefore.getBranchChunkIds(branchKey)).toHaveLength(0);

    failEmbeddings = false;
    const retryIndexer = createIndexer();
    const retry = await retryIndexer.retryFailedBatches();

    expect(retry.failed).toBe(0);
    expect(retry.remaining).toBe(0);
    expect(retry.succeeded).toBeGreaterThan(0);

    const dbAfter = trackDb(new Database(dbPath));
    const branchChunksAfter = dbAfter.getBranchChunkIds(branchKey);
    expect(branchChunksAfter.length).toBe(retry.succeeded);
    for (const chunkId of branchChunksAfter) {
      expect(dbAfter.getChunk(chunkId)).not.toBeNull();
    }
  });

  it("rolls back vectors and excludes failed chunks from branch when database upsert fails during index()", async () => {
    const originalUpsert = Database.prototype.upsertEmbeddingsBatch;
    let callCount = 0;
    const removeSpy = vi.spyOn(VectorStore.prototype, "remove").mockImplementation(() => {
      throw new Error("native remove should not be called during index rollback");
    });

    try {
      vi.spyOn(Database.prototype, "upsertEmbeddingsBatch").mockImplementation(
        function (
          this: Database,
          items: Array<{ contentHash: string; embedding: Buffer; chunkText: string; model: string }>
        ) {
          callCount += 1;
          if (callCount === 1) {
            throw new Error("database write failed");
          }
          return originalUpsert.call(this, items);
        }
      );

      const indexer = createIndexer();
      const stats = await indexer.index();

      expect(stats.failedChunks).toBeGreaterThan(0);
      expect(stats.indexedChunks).toBe(0);
      expect(removeSpy).not.toHaveBeenCalled();

      const status = await indexer.getStatus();
      expect(status.indexed).toBe(false);
      expect(status.failedBatchesCount).toBeGreaterThan(0);

      const dbPath = path.join(tempDir, ".opencode", "index", "codebase.db");
      const dbAfter = trackDb(new Database(dbPath));
      const branches = dbAfter.getAllBranches();
      const branchKey = branches.find((b) => b.includes("default")) || branches[0];
      if (branchKey) {
        const branchChunks = dbAfter.getBranchChunkIds(branchKey);
        expect(branchChunks.length).toBe(0);
      }

      const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
      if (fs.existsSync(failedBatchesPath)) {
        const failedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
          error: string;
        }>;
        expect(failedBatches.length).toBeGreaterThan(0);
        expect(failedBatches[0]?.error).toContain("database write failed");
      }
    } finally {
      removeSpy.mockRestore();
    }
  });

  it("rolls back vectors and excludes failed chunks from branch when database upsert fails during retryFailedBatches()", async () => {
    const indexer = createIndexer();

    failEmbeddings = true;
    await indexer.index();

    failEmbeddings = false;

    const originalUpsert = Database.prototype.upsertEmbeddingsBatch;
    let callCount = 0;
    const removeSpy = vi.spyOn(VectorStore.prototype, "remove").mockImplementation(() => {
      throw new Error("native remove should not be called during retry rollback");
    });

    try {
      vi.spyOn(Database.prototype, "upsertEmbeddingsBatch").mockImplementation(
        function (
          this: Database,
          items: Array<{ contentHash: string; embedding: Buffer; chunkText: string; model: string }>
        ) {
          callCount += 1;
          if (callCount === 1) {
            throw new Error("database write failed during retry");
          }
          return originalUpsert.call(this, items);
        }
      );

      const retry = await indexer.retryFailedBatches();

      expect(retry.succeeded).toBe(0);
      expect(retry.failed).toBeGreaterThan(0);
      expect(removeSpy).not.toHaveBeenCalled();

      const status = await indexer.getStatus();
      expect(status.failedBatchesCount).toBeGreaterThan(0);

      const dbPath = path.join(tempDir, ".opencode", "index", "codebase.db");
      const dbAfter = trackDb(new Database(dbPath));
      const branches = dbAfter.getAllBranches();
      const branchKey = branches.find((b) => b.includes("default")) || branches[0];
      if (branchKey) {
        const branchChunks = dbAfter.getBranchChunkIds(branchKey);
        expect(branchChunks.length).toBe(0);
      }

      const failedBatchesPath = path.join(tempDir, ".opencode", "index", "failed-batches.json");
      if (fs.existsSync(failedBatchesPath)) {
        const failedBatches = readLogicalFailedBatches(failedBatchesPath) as Array<{
          error: string;
        }>;
        expect(failedBatches.length).toBeGreaterThan(0);
        expect(failedBatches[0]?.error).toContain("database write failed during retry");
      }
    } finally {
      removeSpy.mockRestore();
    }
  });
});
