import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { buildDeltaIndexes } from "../src/indexer/delta.js";
import { readFailedBatchRecords } from "../src/indexer/failed-state-persistence.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, VectorStore, hashContent } from "../src/native/index.js";

function writeSourceFile(filePath: string, functionNames: string[]): void {
  fs.writeFileSync(
    filePath,
    functionNames.map((name, index) => (
      `export function ${name}() {\n` +
      `  const value = ${index};\n` +
      `  return value * 2;\n` +
      `}\n`
    )).join("\n"),
    "utf8",
  );
}

function countEmbeddedTexts(fetchSpy: ReturnType<typeof vi.spyOn>, fromCall = 0): number {
  let total = 0;
  for (let index = fromCall; index < fetchSpy.mock.calls.length; index++) {
    const body = JSON.parse(String(fetchSpy.mock.calls[index][1]?.body ?? "{}")) as { input?: string[] };
    total += body.input?.length ?? 0;
  }
  return total;
}

function canonicalPath(filePath: string): string {
  return fs.realpathSync.native(filePath);
}

function projectIdentityHash(projectRoot: string): string {
  return hashContent(canonicalPath(projectRoot)).slice(0, 16);
}

describe("indexer checkpoint resume", () => {
  let projectDir: string;
  let indexDir: string;
  let indexers: Indexer[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let failEmbeddingText: string | null;
  let embeddingVector: number[] | undefined;

  function createIndexer(checkpointIntervalChunks?: number, indexPath = indexDir): Indexer {
    const indexer = new Indexer(projectDir, parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "checkpoint-test-model",
        dimensions: 8,
        maxBatchSize: 8,
        concurrency: 1,
        requestIntervalMs: 0,
      },
      indexing: {
        watchFiles: false,
        retries: 0,
        autoGc: false,
      },
    }), "opencode", {
      indexPath,
      checkpointIntervalChunks,
      // One file per batch so every batch triggers a checkpoint with
      // checkpointIntervalChunks: 1.
      fileBatchLimits: { maxFiles: 1, maxBytes: 8 * 1024 * 1024 },
    });
    indexers.push(indexer);
    return indexer;
  }

  function createGlobalIndexer(projectRoot: string, model: string, kbDir?: string, autoGc = false, indexPath = indexDir): Indexer {
    const indexer = new Indexer(projectRoot, parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model,
        dimensions: 8,
        maxBatchSize: 8,
        concurrency: 1,
        requestIntervalMs: 0,
      },
      scope: "global",
      knowledgeBases: kbDir ? [kbDir] : [],
      indexing: {
        watchFiles: false,
        retries: 0,
        autoGc,
      },
    }), "opencode", {
      indexPath,
      checkpointIntervalChunks: 1,
      fileBatchLimits: { maxFiles: 1, maxBytes: 8 * 1024 * 1024 },
    });
    indexers.push(indexer);
    return indexer;
  }

  function setupGlobalScope(): { projectBDir: string; kbDir: string } {
    const projectBDir = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-project-b-"));
    const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-kb-"));
    const projectAFile = path.join(projectDir, "src", "alpha.ts");
    const projectBFile = path.join(projectBDir, "src", "beta.ts");
    const kbFile = path.join(kbDir, "docs", "shared.ts");
    fs.mkdirSync(path.dirname(projectBFile), { recursive: true });
    fs.mkdirSync(path.dirname(kbFile), { recursive: true });
    writeSourceFile(projectAFile, ["alphaOne", "alphaTwo"]);
    writeSourceFile(projectBFile, ["betaOne", "betaTwo"]);
    writeSourceFile(kbFile, ["sharedOne", "sharedTwo"]);
    return { projectBDir, kbDir };
  }

  function getClearRecoveryState(
    model = "checkpoint-test-model",
    compatibilityDecision: "compatible" | "embedding-strategy-mismatch" | "incompatible" = "compatible",
  ): {
    phase: "clearing";
    embeddingProvider: "custom";
    embeddingModel: string;
    embeddingDimensions: number;
    embeddingStrategyVersion: string;
    compatibilityDecision: "compatible" | "embedding-strategy-mismatch" | "incompatible";
  } {
    return {
      phase: "clearing",
      embeddingProvider: "custom",
      embeddingModel: model,
      embeddingDimensions: 8,
      embeddingStrategyVersion: "2",
      compatibilityDecision,
    };
  }

  function writeInterruptedGlobalClearLease(kbDir: string): void {
    // The recorded scope belongs to A, not whichever project reclaims the lease.
    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "clear",
      token: "11111111-1111-4111-8111-111111111111",
      recoveryProtocolVersion: 1,
      projectRoot: projectDir,
      scopedRoots: [canonicalPath(projectDir), canonicalPath(kbDir)],
      clearRecovery: getClearRecoveryState(),
    }));
  }

  beforeEach(() => {
    failEmbeddingText = null;
    embeddingVector = undefined;
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-project-"));
    indexDir = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-index-"));
    indexers = [];
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });

    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = body.input ?? [];
      if (failEmbeddingText !== null && texts.some((text) => text.includes(failEmbeddingText))) {
        return new Response(JSON.stringify({ error: "simulated embedding failure" }), { status: 500 });
      }
      return new Response(JSON.stringify({
        data: texts.map((_text, index) => ({
          embedding: embeddingVector ?? Array.from({ length: 8 }, (_, dimension) => (index + dimension + 1) / 10),
        })),
        usage: { total_tokens: Math.max(1, texts.length) },
      }), { status: 200 });
    });
  });

  afterEach(async () => {
    await Promise.all(indexers.map((indexer) => indexer.close()));
    fetchSpy.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(indexDir, { recursive: true, force: true });
  });

  function setupOverlappingGlobalProjects(): {
    projectB: string;
    privateFile: string;
    overlapFile: string;
    branchA: string;
    branchB: string;
    model: string;
  } {
    const projectB = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-project-b-")));
    onTestFinished(() => fs.rmSync(projectB, { recursive: true, force: true }));
    const privateFile = path.join(projectDir, "src", "alpha.ts");
    const overlapFile = path.join(projectB, "src", "beta.ts");
    fs.mkdirSync(path.dirname(overlapFile), { recursive: true });
    writeSourceFile(privateFile, ["alphaPrivate"]);
    writeSourceFile(overlapFile, ["betaOverlap"]);
    return {
      projectB,
      privateFile: canonicalPath(privateFile),
      overlapFile: canonicalPath(overlapFile),
      branchA: `${projectIdentityHash(projectDir)}:default`,
      branchB: `${projectIdentityHash(projectB)}:default`,
      model: "checkpoint-test-model",
    };
  }

  it.each(["fresh store", "completed hash", "durable checkpoint", "pending failure"] as const)(
    "registers a global project with sibling-only evidence from %s",
    async (evidence) => {
      const { projectB, privateFile, overlapFile, branchA, branchB, model } = setupOverlappingGlobalProjects();
      const indexerA = createGlobalIndexer(canonicalPath(projectDir), model, projectB);
      if (evidence === "durable checkpoint") {
        writeSourceFile(path.join(projectB, "src", "zeta.ts"), ["zetaNotCheckpointed"]);
        await expect(indexerA.index((progress) => {
          if (progress.phase === "embedding" && progress.filesProcessed === progress.totalFiles) {
            throw new Error("simulated interruption after checkpoint");
          }
        })).rejects.toThrow("simulated interruption after checkpoint");
      } else {
        if (evidence === "pending failure") failEmbeddingText = "betaOverlap";
        const statsA = await indexerA.index();
        expect(statsA.failedChunks > 0).toBe(evidence === "pending failure");
        failEmbeddingText = null;
      }

      const hashesPath = path.join(indexDir, "file-hashes.json");
      const hashes = JSON.parse(fs.readFileSync(hashesPath, "utf8")) as Record<string, string>;
      expect(hashes[overlapFile]).toBeDefined();
      if (evidence === "durable checkpoint") {
        expect(Object.keys(hashes).sort()).toEqual([privateFile, overlapFile].sort());
      }
      const retriesPath = path.join(indexDir, "failed-batches.json");
      const siblingRetries = evidence === "pending failure" ? [...readFailedBatchRecords(retriesPath)] : [];
      if (evidence === "pending failure") {
        expect(siblingRetries.flatMap(({ chunks }) => chunks)).toContainEqual(
          expect.objectContaining({ metadata: expect.objectContaining({ filePath: overlapFile }) }),
        );
        delete hashes[overlapFile];
        fs.writeFileSync(hashesPath, JSON.stringify(hashes));
      }

      const db = new Database(path.join(indexDir, "codebase.db"));
      try {
        if (evidence !== "fresh store") db.setMetadata("index.embeddingStrategyVersion", "1");
        expect(db.getAllBranches()).not.toContain(branchB);
        const chunksA = db.getBranchChunkIds(branchA).sort();
        const symbolsA = db.getBranchSymbolIds(branchA).sort();
        expect(db.getBranchFilePaths(branchA)).toContain(privateFile);
        expect(db.getBranchFilePaths(branchA).includes(overlapFile)).toBe(evidence !== "pending failure");

        const indexerB = createGlobalIndexer(projectB, model);
        const before = await indexerB.getStatus();
        expect(before.branchReadiness).toMatchObject({ state: "missing", registeredCatalog: false });
        expect(before.compatibility?.compatible).toBe(evidence !== "pending failure");
        expect((await indexerB.index()).failedChunks).toBe(0);

        const after = await indexerB.getStatus();
        expect(after.branchReadiness).toMatchObject({ state: "ready", registeredCatalog: true });
        expect(after.compatibility?.compatible).toBe(true);
        const resultsB = await indexerB.search("betaOverlap", 5);
        expect(resultsB.map(({ filePath }) => filePath)).toContain(overlapFile);
        expect(resultsB.map(({ filePath }) => filePath)).not.toContain(privateFile);
        expect(db.getBranchChunkIds(branchA).sort()).toEqual(chunksA);
        expect(db.getBranchSymbolIds(branchA).sort()).toEqual(symbolsA);
        if (siblingRetries.length > 0) expect([...readFailedBatchRecords(retriesPath)]).toEqual(siblingRetries);
        if (evidence === "pending failure") {
          const ownFile = path.join(projectB, "src", "own.ts");
          writeSourceFile(ownFile, ["ownFailure"]);
          failEmbeddingText = "ownFailure";
          expect((await indexerB.index()).failedChunks).toBeGreaterThan(0);
          await indexerB.close();
          failEmbeddingText = null;
          const refreshB = createGlobalIndexer(projectB, model);
          await refreshB.index();
          expect([...readFailedBatchRecords(retriesPath)]).toEqual(siblingRetries);
          expect(db.getBranchFilePaths(branchB)).toContain(ownFile);
          await refreshB.close();

          writeSourceFile(overlapFile, ["ownFailureAgain"]);
          failEmbeddingText = "ownFailureAgain";
          const failB = createGlobalIndexer(projectB, model);
          expect((await failB.index()).failedChunks).toBeGreaterThan(0);
          await failB.close();
          failEmbeddingText = null;
          const retryB = createGlobalIndexer(projectB, model);
          expect(await retryB.retryFailedBatches()).toMatchObject({ succeeded: 1, failed: 0 });
          expect([...readFailedBatchRecords(retriesPath)]).toEqual(siblingRetries);
          expect(db.getChunksByName("ownFailureAgain").some(({ chunkId }) => db.chunkExistsOnBranch(branchB, chunkId))).toBe(true);
        }
        const reopenedA = createGlobalIndexer(canonicalPath(projectDir), model, projectB);
        expect((await reopenedA.search("alphaPrivate", 5)).map(({ filePath }) => filePath)).toContain(privateFile);
        expect(db.getMetadata("index.embeddingStrategyVersion")).toBe(evidence === "fresh store" ? null : "1");
      } finally {
        db.close();
      }
    },
  );

  it.each([
    "owned catalog", "ambiguous legacy catalog", "unattributed hash", "mixed unbranched catalog",
    "malformed legacy retry", "malformed JSONL retry", "newer hash", "newer retry",
  ] as const)(
    "rejects a global strategy mismatch with %s and preserves both tenants' evidence",
    async (evidence) => {
      const { projectB, privateFile, overlapFile, branchB, model } = setupOverlappingGlobalProjects();
      const noOverlap = evidence === "unattributed hash" || evidence === "mixed unbranched catalog";
      await createGlobalIndexer(canonicalPath(projectDir), model, noOverlap ? undefined : projectB).index();
      const db = new Database(path.join(indexDir, "codebase.db"));
      try {
        db.setMetadata("index.embeddingStrategyVersion", "1");
        const overlapChunkIds = db.getChunksByFile(overlapFile).map(({ chunkId }) => chunkId);
        expect(overlapChunkIds.length > 0).toBe(!noOverlap);
        const hashesPath = path.join(indexDir, "file-hashes.json");
        const retriesPath = path.join(indexDir, "failed-batches.json");
        const hashes = JSON.parse(fs.readFileSync(hashesPath, "utf8")) as Record<string, string>;
        if (evidence === "owned catalog") {
          db.addChunksToBranchBatch(branchB, overlapChunkIds);
          delete hashes[overlapFile];
          fs.writeFileSync(hashesPath, JSON.stringify(hashes));
        } else if (evidence === "ambiguous legacy catalog") {
          db.addChunksToBranchBatch("default", overlapChunkIds);
          // A startup GC must not retire ambiguous membership, even if its source disappeared.
          fs.unlinkSync(overlapFile);
        } else if (evidence === "mixed unbranched catalog") {
          db.upsertChunksBatch([{
            chunkId: "orphan-chunk", contentHash: "uncached", filePath: overlapFile,
            startLine: 1, endLine: 1, language: "typescript",
          }]);
          db.upsertSymbol({
            id: "orphan-symbol", filePath: overlapFile, name: "orphan", kind: "function_declaration",
            startLine: 1, startCol: 0, endLine: 1, endCol: 1, language: "typescript",
          });
          fs.unlinkSync(overlapFile);
        } else if (evidence === "malformed legacy retry" || evidence === "malformed JSONL retry") {
          fs.writeFileSync(retriesPath, evidence === "malformed legacy retry" ? '[{"chunks":null}]\n' : '{"chunks":null}\n');
        } else if (evidence === "newer retry") {
          writeSourceFile(overlapFile, ["newerOverlap"]);
          const retrySeedDir = path.join(indexDir, "newer-retry-seed");
          failEmbeddingText = "newerOverlap";
          expect((await createGlobalIndexer(canonicalPath(projectDir), model, projectB, false, retrySeedDir).index()).failedChunks).toBeGreaterThan(0);
          failEmbeddingText = null;
          fs.copyFileSync(path.join(retrySeedDir, "failed-batches.json"), retriesPath);
          delete hashes[overlapFile];
          fs.writeFileSync(hashesPath, JSON.stringify(hashes));
        } else {
          if (evidence === "newer hash") writeSourceFile(overlapFile, ["newerOverlap"]);
          hashes[overlapFile] = hashContent(fs.readFileSync(overlapFile, "utf8"));
          fs.writeFileSync(hashesPath, JSON.stringify(hashes));
        }

        const branchesBefore = db.getAllBranches().map((branch) => ({
          branch,
          chunks: db.getBranchChunkIds(branch).sort(),
          symbols: db.getBranchSymbolIds(branch).sort(),
        }));
        const chunksBefore = [privateFile, overlapFile].map((file) => db.getChunksByFile(file));
        const symbolsBefore = db.getSymbolsByFile(overlapFile);
        const vectorsBefore = db.getStats().embeddingCount;
        const hashesBefore = fs.readFileSync(hashesPath, "utf8");
        const retriesBefore = fs.existsSync(retriesPath) ? fs.readFileSync(retriesPath) : null;
        const gcBefore = db.getMetadata("lastGcTimestamp");
        const beforeCalls = fetchSpy.mock.calls.length;
        const indexerB = createGlobalIndexer(projectB, model, undefined, true);
        expect((await indexerB.getStatus()).compatibility).toMatchObject({
          compatible: false,
          reason: expect.stringContaining("Embedding strategy mismatch"),
        });
        await expect(indexerB.index()).rejects.toThrow("Embedding strategy mismatch");

        expect(fetchSpy.mock.calls).toHaveLength(beforeCalls);
        expect(db.getAllBranches().map((branch) => ({
          branch,
          chunks: db.getBranchChunkIds(branch).sort(),
          symbols: db.getBranchSymbolIds(branch).sort(),
        }))).toEqual(branchesBefore);
        expect([privateFile, overlapFile].map((file) => db.getChunksByFile(file))).toEqual(chunksBefore);
        expect(db.getSymbolsByFile(overlapFile)).toEqual(symbolsBefore);
        expect(db.getStats().embeddingCount).toBe(vectorsBefore);
        expect(fs.readFileSync(hashesPath, "utf8")).toBe(hashesBefore);
        expect(fs.existsSync(retriesPath) ? fs.readFileSync(retriesPath) : null).toEqual(retriesBefore);
        expect(db.getMetadata("lastGcTimestamp")).toBe(gcBefore);
        expect(db.getMetadata("index.embeddingStrategyVersion")).toBe("1");
        expect(db.getMetadata(`index.embeddingStrategyVersion.${projectIdentityHash(projectB)}`)).toBeNull();
      } finally {
        db.close();
      }
    },
  );

  it.each(["{broken", "[]", '{"unknown":1}', "unreadable directory"])("does not replace ambiguous shared hash bytes %s", async (evidence) => {
    const { projectB, branchB, model } = setupOverlappingGlobalProjects();
    failEmbeddingText = "betaOverlap";
    expect((await createGlobalIndexer(canonicalPath(projectDir), model, projectB).index()).failedChunks).toBeGreaterThan(0);
    failEmbeddingText = null;
    const db = new Database(path.join(indexDir, "codebase.db"));
    try {
      db.setMetadata("index.embeddingStrategyVersion", "1");
      const hashesPath = path.join(indexDir, "file-hashes.json");
      const retriesPath = path.join(indexDir, "failed-batches.json");
      const retries = fs.readFileSync(retriesPath);
      let evidencePath = hashesPath;
      if (evidence === "unreadable directory") {
        fs.unlinkSync(hashesPath);
        fs.mkdirSync(hashesPath);
        evidencePath = path.join(hashesPath, "sentinel");
      }
      fs.writeFileSync(evidencePath, evidence);
      const indexerB = createGlobalIndexer(projectB, model, undefined, true);
      expect((await indexerB.getStatus()).compatibility?.compatible).toBe(false);
      await expect(indexerB.index()).rejects.toThrow("Embedding strategy mismatch");
      expect(fs.readFileSync(evidencePath, "utf8")).toBe(evidence);
      expect(fs.readFileSync(retriesPath)).toEqual(retries);
      expect(db.getAllBranches()).not.toContain(branchB);
    } finally {
      db.close();
    }
  });

  it("does not admit an unproven retry on cold status or block on a FIFO", async ({ skip }) => {
    if (process.platform === "win32") skip();
    const { projectB, overlapFile, branchB, model } = setupOverlappingGlobalProjects();
    failEmbeddingText = "betaOverlap";
    expect((await createGlobalIndexer(canonicalPath(projectDir), model, projectB).index()).failedChunks).toBeGreaterThan(0);
    failEmbeddingText = null;
    const db = new Database(path.join(indexDir, "codebase.db"));
    try {
      db.setMetadata("index.embeddingStrategyVersion", "1");
      const indexerB = createGlobalIndexer(projectB, model);
      expect((await indexerB.getStatus()).compatibility?.compatible).toBe(false);
      fs.unlinkSync(overlapFile);
      execFileSync("mkfifo", [overlapFile]);
      await expect(indexerB.index()).rejects.toThrow("Embedding strategy mismatch");
      expect(db.getAllBranches()).not.toContain(branchB);
    } finally {
      db.close();
    }
  });

  it.each(["same vector slot", "different vector slots", "absent raw cache"] as const)(
    "protects actual incompatible vectors and cache entries for %s",
    async (overlap) => {
      const { projectB, privateFile, overlapFile, branchA, branchB, model } = setupOverlappingGlobalProjects();
      const v1 = [1, 0, 0, 0, 0, 0, 0, 0];
      const v2 = [0, 1, 0, 0, 0, 0, 0, 0];
      embeddingVector = v1;
      const indexerA = createGlobalIndexer(canonicalPath(projectDir), model, projectB);
      await indexerA.index();
      await indexerA.close();

      const db = new Database(path.join(indexDir, "codebase.db"));
      try {
        const sharedStrategy = "index.embeddingStrategyVersion";
        const strategyB = `${sharedStrategy}.${projectIdentityHash(projectB)}`;
        db.setMetadata(sharedStrategy, "1");
        db.deleteMetadata(`${sharedStrategy}.${projectIdentityHash(projectDir)}`);
        const chunksA = db.getBranchChunkIds(branchA);
        const symbolsA = db.getBranchSymbolIds(branchA);
        const rowsA = chunksA.map((id) => db.getChunk(id)!);
        const privateA = rowsA.find((chunk) => chunk.filePath === privateFile)!;
        const oldOverlap = rowsA.find((chunk) => chunk.filePath === overlapFile)!;
        const cachedA = rowsA.map(({ contentHash }) => db.getEmbedding(contentHash));
        expect(cachedA).toEqual(rowsA.map(() => Buffer.from(Float32Array.from(v1).buffer)));
        if (overlap === "absent raw cache") {
          execFileSync(process.execPath, ["--input-type=module", "-e", `
            import { DatabaseSync } from "node:sqlite";
            const db = new DatabaseSync(process.argv[1]);
            db.prepare("DELETE FROM embeddings WHERE content_hash = ?").run(process.argv[2]);
            db.close();
          `, path.join(indexDir, "codebase.db"), privateA.contentHash]);
          expect(db.getEmbedding(privateA.contentHash)).toBeNull();
        }
        expect(db.getBranchChunkIds(branchB)).toEqual([]);
        const vectorsPath = path.join(indexDir, "vectors");
        const hashesPath = path.join(indexDir, "file-hashes.json");
        const hashesBefore = fs.readFileSync(hashesPath, "utf8");
        const vectorArtifactsBefore = [vectorsPath, `${vectorsPath}.meta.json`].map((file) => fs.readFileSync(file));
        const gcBefore = db.getMetadata("lastGcTimestamp");

        const earlierFile = path.join(projectB, "src", "aa-copy.ts");
        fs.copyFileSync(privateFile, earlierFile);
        embeddingVector = v2;
        const indexerB = createGlobalIndexer(projectB, model, undefined, overlap === "same vector slot");
        const beforeCalls = fetchSpy.mock.calls.length;
        if (overlap === "same vector slot") {
          await expect(indexerB.index()).rejects.toThrow("shares an incompatible vector slot");
          expect(fetchSpy.mock.calls).toHaveLength(beforeCalls);
          expect(db.getBranchChunkIds(branchB)).toEqual([]);
          expect(db.getBranchSymbolIds(branchB)).toEqual([]);
          expect(db.getMetadata(strategyB)).toBeNull();
          expect(db.getMetadata("lastGcTimestamp")).toBe(gcBefore);
          expect(fs.readFileSync(hashesPath, "utf8")).toBe(hashesBefore);
          expect([vectorsPath, `${vectorsPath}.meta.json`].map((file) => fs.readFileSync(file))).toEqual(vectorArtifactsBefore);
        } else {
          const unrelatedOrphan = {
            id: "unrelated-orphan", filePath: privateFile, name: "orphan", kind: "function_declaration",
            startLine: 1, startCol: 0, endLine: 1, endCol: 1, language: "typescript",
          };
          db.upsertSymbol(unrelatedOrphan);
          const removable = path.join(projectB, "src", "z-remove.ts");
          writeSourceFile(removable, ["removable"]);
          // A's exact old hash is attributable, but B will use a different
          // chunk ID at the same path and a v1 raw-hash collision at aa-copy.
          writeSourceFile(overlapFile, ["newerOverlap"]);
          expect((await indexerB.index()).failedChunks).toBe(0);
          expect(db.getSymbolsByFile(privateFile)).toContainEqual(unrelatedOrphan);
          const overlapRowB = db.getChunksByFile(overlapFile).find(({ chunkId }) => db.chunkExistsOnBranch(branchB, chunkId))!;
          expect(overlapRowB.chunkId).not.toBe(oldOverlap.chunkId);
          const [copy] = db.getChunksByFile(earlierFile);
          expect(copy!.contentHash).toBe(privateA.contentHash);
          expect(copy!.chunkId).not.toBe(privateA.chunkId);
          expect(db.getMetadata(strategyB)).toBe("2");
          expect(JSON.parse(fs.readFileSync(hashesPath, "utf8"))[overlapFile]).toBe(JSON.parse(hashesBefore)[overlapFile]);
          const assertBothVectors = (vectors: VectorStore): void => {
            expect(vectors.search(v1, 1, [privateA.chunkId])[0]?.score).toBe(1);
            expect(vectors.search(v2, 1, [copy!.chunkId])[0]?.score).toBe(1);
            expect(vectors.search(v1, 1, [copy!.chunkId])[0]?.score).toBe(0);
          };
          const vectors = new VectorStore(vectorsPath, 8);
          vectors.loadStrict();
          assertBothVectors(vectors);
          for (const [branch, base, chunkId, vector] of [
            [branchA, branchB, privateA.chunkId, v1],
            [branchB, branchA, copy!.chunkId, v2],
          ] as const) {
            await buildDeltaIndexes(db, indexDir, branch, base, 8);
            const deltaVectors = new VectorStore(path.join(indexDir, `delta-${branch.replace(":", "_")}`, "vectors"), 8);
            deltaVectors.loadStrict();
            expect(deltaVectors.search(vector, 1, [chunkId])[0]?.score).toBe(1);
          }
          await indexerB.close();
          db.setMetadata("lastGcTimestamp", "1");
          db.upsertSymbol(unrelatedOrphan);
          const durableBefore = [hashesPath, vectorsPath, `${vectorsPath}.meta.json`].map((file) => fs.readFileSync(file));
          const branchBefore = db.getBranchChunkIds(branchB);
          writeSourceFile(overlapFile, ["betaOverlap"]);
          await expect(createGlobalIndexer(projectB, model, undefined, true).index()).rejects.toThrow("shares an incompatible vector slot");
          expect(db.getMetadata("lastGcTimestamp")).toBe("1");
          expect(db.getSymbolsByFile(privateFile)).toContainEqual(unrelatedOrphan);
          expect(db.getBranchChunkIds(branchB)).toEqual(branchBefore);
          expect([hashesPath, vectorsPath, `${vectorsPath}.meta.json`].map((file) => fs.readFileSync(file))).toEqual(durableBefore);
          writeSourceFile(overlapFile, ["newerOverlap"]);
          const reopenB = createGlobalIndexer(projectB, model);
          await reopenB.index();
          expect(JSON.parse(fs.readFileSync(hashesPath, "utf8"))[overlapFile]).toBe(JSON.parse(hashesBefore)[overlapFile]);
          fs.unlinkSync(removable);
          expect((await reopenB.index()).removedChunks).toBeGreaterThan(0);
          vectors.loadStrict();
          assertBothVectors(vectors);
        }
        expect(db.getMetadata(sharedStrategy)).toBe("1");
        expect(db.getMetadata(`${sharedStrategy}.${projectIdentityHash(projectDir)}`)).toBeNull();
        expect(db.getBranchChunkIds(branchA)).toEqual(chunksA);
        expect(db.getBranchSymbolIds(branchA)).toEqual(symbolsA);
        expect(chunksA.map((id) => db.getChunk(id))).toEqual(rowsA);
        expect(rowsA.map(({ contentHash }) => db.getEmbedding(contentHash))).toEqual(rowsA.map(({ contentHash }, i) =>
          overlap === "absent raw cache" && contentHash === privateA.contentHash
            ? Buffer.from(Float32Array.from(v2).buffer)
            : cachedA[i]));
      } finally {
        db.close();
      }
    },
  );

  it("does not consume source changed to a conflicting slot after preflight", async () => {
    const { projectB, overlapFile, branchB, model } = setupOverlappingGlobalProjects();
    await createGlobalIndexer(canonicalPath(projectDir), model, projectB).index();
    const db = new Database(path.join(indexDir, "codebase.db"));
    try {
      db.setMetadata("index.embeddingStrategyVersion", "1");
      db.deleteMetadata(`index.embeddingStrategyVersion.${projectIdentityHash(projectDir)}`);
      writeSourceFile(overlapFile, ["newerOverlap"]);
      const artifacts = ["file-hashes.json", "vectors", "vectors.meta.json"].map((file) => path.join(indexDir, file));
      const before = artifacts.map((file) => fs.readFileSync(file));
      const callsBefore = fetchSpy.mock.calls.length;
      await expect(createGlobalIndexer(projectB, model).index((progress) => {
        if (progress.phase === "parsing") writeSourceFile(overlapFile, ["betaOverlap"]);
      })).rejects.toThrow("Source changed after shared vector preflight");
      expect(fetchSpy.mock.calls).toHaveLength(callsBefore);
      expect(db.getBranchChunkIds(branchB)).toEqual([]);
      expect(artifacts.map((file) => fs.readFileSync(file))).toEqual(before);
    } finally {
      db.close();
    }
  });

  it("uses published slots for a removal rebuild during partial forced recovery", async () => {
    const { projectB, privateFile, overlapFile, branchA, branchB, model } = setupOverlappingGlobalProjects();
    const v1 = [1, 0, 0, 0, 0, 0, 0, 0];
    const v2 = [0, 1, 0, 0, 0, 0, 0, 0];
    const removable = path.join(projectB, "src", "remove.ts");
    const failing = path.join(projectB, "src", "failed.ts");
    fs.copyFileSync(privateFile, overlapFile);
    writeSourceFile(removable, ["removable"]);
    writeSourceFile(failing, ["failedRecovery"]);
    embeddingVector = v1;
    await createGlobalIndexer(canonicalPath(projectDir), model).index();
    await createGlobalIndexer(projectB, model).index();
    const db = new Database(path.join(indexDir, "codebase.db"));
    try {
      const strategy = "index.embeddingStrategyVersion";
      const pending = `index.forceReembed.${projectIdentityHash(projectB)}`;
      db.setMetadata(strategy, "1");
      db.deleteMetadata(`${strategy}.${projectIdentityHash(projectDir)}`);
      db.setMetadata(`${strategy}.${projectIdentityHash(projectB)}`, "1");
      embeddingVector = v2;
      failEmbeddingText = "failedRecovery";
      const indexerB = createGlobalIndexer(projectB, model);
      expect((await indexerB.forceIndex()).failedChunks).toBeGreaterThan(0);
      expect(db.getMetadata(pending)).toBe("true");
      const [oldSlot] = db.getBranchChunkIds(branchA);
      const newSlot = db.getBranchChunkIds(branchB).find((id) => db.getChunk(id)?.filePath === overlapFile)!;
      const vectors = new VectorStore(path.join(indexDir, "vectors"), 8);
      vectors.loadStrict();
      expect(vectors.search(v1, 1, [oldSlot])[0]?.score).toBe(1);
      expect(vectors.search(v2, 1, [newSlot])[0]?.score).toBe(1);
      fs.unlinkSync(removable);
      expect((await indexerB.healthCheck()).removed).toBe(1);
      vectors.loadStrict();
      expect(vectors.search(v1, 1, [oldSlot])[0]?.score).toBe(1);
      expect(vectors.search(v2, 1, [newSlot])[0]?.score).toBe(1);
      expect(db.getMetadata(pending)).toBe("true");
    } finally {
      db.close();
    }
  });

  it("interrupted run after a checkpoint resumes incrementally", async () => {
    const indexer = createIndexer(1);
    const sourceFiles = [
      path.join(projectDir, "src", "alpha.ts"),
      path.join(projectDir, "src", "beta.ts"),
      path.join(projectDir, "src", "gamma.ts"),
    ];
    for (const [fileIndex, filePath] of sourceFiles.entries()) {
      writeSourceFile(
        filePath,
        ["first", "second", "third", "fourth", "fifth", "sixth"].map((name) => `${name}${fileIndex}`),
      );
    }

    // The embedding progress for the last batch fires after every previous
    // batch has been checkpointed, so throwing there interrupts the run with
    // the first two batches already durable.
    await expect(indexer.index((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === progress.totalFiles) {
        throw new Error("simulated interruption after checkpoint");
      }
    })).rejects.toThrow("simulated interruption after checkpoint");

    const databasePath = path.join(indexDir, "codebase.db");
    const fileHashesPath = path.join(indexDir, "file-hashes.json");

    // The batch order is not guaranteed, so derive the committed files from
    // the partial hash cache: exactly two files were checkpointed before the
    // interruption, and the third remains pending.
    const partialHashes = JSON.parse(fs.readFileSync(fileHashesPath, "utf-8")) as Record<string, string>;
    const committedFiles = Object.keys(partialHashes);
    expect(committedFiles.length).toBe(2);
    const pendingFiles = sourceFiles
      .map((filePath) => path.relative(projectDir, filePath))
      .filter((filePath) => !committedFiles.includes(filePath));
    expect(pendingFiles.length).toBe(1);

    const after = Database.openReadOnly(databasePath);
    let committedChunks = 0;
    try {
      for (const filePath of committedFiles) {
        const chunks = after.getChunksByFile(filePath);
        expect(chunks.length).toBeGreaterThan(0);
        committedChunks += chunks.length;
      }
      expect(after.getChunksByFile(pendingFiles[0])).toEqual([]);
    } finally {
      after.close();
    }

    expect(fs.existsSync(path.join(indexDir, "vectors"))).toBe(true);

    const callsAfterRun1 = fetchSpy.mock.calls.length;
    const run1EmbeddedTexts = countEmbeddedTexts(fetchSpy, 0);

    const run2Stats = await indexer.index();
    expect(run2Stats.failedChunks).toBe(0);

    const run2EmbeddedTexts = countEmbeddedTexts(fetchSpy, callsAfterRun1);
    expect(run2EmbeddedTexts).toBeGreaterThan(0);
    expect(run2EmbeddedTexts).toBeLessThan(run1EmbeddedTexts);
    expect(run2Stats.indexedChunks).toBe(run2EmbeddedTexts);
    expect(run2Stats.existingChunks).toBe(committedChunks);

    const finalHashes = JSON.parse(fs.readFileSync(fileHashesPath, "utf-8")) as Record<string, string>;
    for (const filePath of [...committedFiles, ...pendingFiles]) {
      expect(finalHashes[filePath]).toBeDefined();
    }

    const finalDb = Database.openReadOnly(databasePath);
    try {
      for (const filePath of [...committedFiles, ...pendingFiles]) {
        expect(finalDb.getChunksByFile(filePath).length).toBeGreaterThan(0);
      }
    } finally {
      finalDb.close();
    }
  });

  it("checkpoint persists failed batches", async () => {
    const indexer = createIndexer(1);
    const sourceFiles = [
      path.join(projectDir, "src", "alpha.ts"),
      path.join(projectDir, "src", "beta.ts"),
      path.join(projectDir, "src", "gamma.ts"),
    ];
    // The batch order is not guaranteed, so every file contains a failing
    // chunk: whichever files are checkpointed before the interruption carry a
    // persisted failure record.
    writeSourceFile(
      sourceFiles[0],
      ["first", "second", "triggerFailure", "fourth", "fifth", "sixth"].map((name) => `${name}0`),
    );
    writeSourceFile(
      sourceFiles[1],
      ["first", "second", "triggerFailure", "fourth", "fifth", "sixth"].map((name) => `${name}1`),
    );
    writeSourceFile(
      sourceFiles[2],
      ["first", "second", "triggerFailure", "fourth", "fifth", "sixth"].map((name) => `${name}2`),
    );

    failEmbeddingText = "triggerFailure";
    await expect(indexer.index((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === progress.totalFiles) {
        throw new Error("simulated interruption after failed batch checkpoint");
      }
    })).rejects.toThrow("simulated interruption after failed batch checkpoint");

    const failedBatchesPath = path.join(indexDir, "failed-batches.json");
    expect(fs.existsSync(failedBatchesPath)).toBe(true);
    const persistedChunks = Array.from(readFailedBatchRecords<{ content?: string }>(failedBatchesPath))
      .flatMap((record) => record.chunks);
    expect(persistedChunks.length).toBeGreaterThan(0);
    expect(persistedChunks.some((chunk) => chunk.content?.includes("triggerFailure"))).toBe(true);
    const failedIds = Array.from(readFailedBatchRecords<{ id: string }>(failedBatchesPath))
      .flatMap((record) => record.chunks.map(({ id }) => id));
    const checkpoint = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      const published = new Set(checkpoint.getBranchChunkIds("default"));
      for (const id of failedIds) {
        expect(checkpoint.getChunk(id)).not.toBeNull();
        expect(published.has(id)).toBe(false);
      }
    } finally {
      checkpoint.close();
    }

    failEmbeddingText = null;
    const callsBeforeRun2 = fetchSpy.mock.calls.length;
    await indexer.close();
    const run2Stats = await createIndexer(1).index();
    expect(run2Stats.failedChunks).toBe(0);
    expect(run2Stats.indexedChunks).toBeGreaterThan(0);

    const run2Texts = fetchSpy.mock.calls.slice(callsBeforeRun2).flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    });
    expect(run2Texts.some((text) => text.includes("triggerFailure"))).toBe(true);
    expect(fs.existsSync(failedBatchesPath)).toBe(false);

    const finalDb = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      const published = new Set(finalDb.getBranchChunkIds("default"));
      for (const id of failedIds) {
        expect(finalDb.getChunk(id)).not.toBeNull();
        expect(published.has(id)).toBe(true);
      }
      for (const filePath of ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]) {
        expect(finalDb.getChunksByFile(filePath).length).toBeGreaterThan(0);
      }
    } finally {
      finalDb.close();
    }
  });

  it("full run result is unchanged by checkpoints", async () => {
    const sourceFiles = [
      path.join(projectDir, "src", "alpha.ts"),
      path.join(projectDir, "src", "beta.ts"),
      path.join(projectDir, "src", "gamma.ts"),
    ];
    for (const [fileIndex, filePath] of sourceFiles.entries()) {
      writeSourceFile(
        filePath,
        ["first", "second", "third", "fourth", "fifth", "sixth"].map((name) => `${name}${fileIndex}`),
      );
    }

    const checkpointedIndexDir = path.join(indexDir, "checkpointed");
    const plainIndexDir = path.join(indexDir, "plain");
    fs.mkdirSync(checkpointedIndexDir, { recursive: true });
    fs.mkdirSync(plainIndexDir, { recursive: true });

    const checkpointedIndexer = createIndexer(1, checkpointedIndexDir);
    const plainIndexer = createIndexer(undefined, plainIndexDir);

    const checkpointedStats = await checkpointedIndexer.index();
    const plainStats = await plainIndexer.index();

    expect(checkpointedStats.totalChunks).toBe(plainStats.totalChunks);
    expect(checkpointedStats.indexedChunks).toBe(plainStats.indexedChunks);
    expect(checkpointedStats.existingChunks).toBe(plainStats.existingChunks);
    expect(checkpointedStats.removedChunks).toBe(plainStats.removedChunks);
    expect(checkpointedStats.failedChunks).toBe(plainStats.failedChunks);
    expect(checkpointedStats.tokensUsed).toBe(plainStats.tokensUsed);

    const checkpointedDb = Database.openReadOnly(path.join(checkpointedIndexDir, "codebase.db"));
    const plainDb = Database.openReadOnly(path.join(plainIndexDir, "codebase.db"));
    try {
      expect(checkpointedDb.getStats()).toEqual(plainDb.getStats());
      for (const filePath of ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]) {
        expect(checkpointedDb.getChunksByFile(filePath)).toEqual(plainDb.getChunksByFile(filePath));
      }
    } finally {
      checkpointedDb.close();
      plainDb.close();
    }
  });

  it("interrupted run on an existing branch keeps checkpointed chunks in the branch catalog after resume", async () => {
    const indexer = createIndexer(1);
    const alphaFile = path.join(projectDir, "src", "alpha.ts");
    writeSourceFile(alphaFile, ["alphaOne", "alphaTwo"]);

    // Full initial index publishes the branch catalog.
    await indexer.index();

    // Add two new files and interrupt the run after the first checkpoint.
    const betaFile = path.join(projectDir, "src", "beta.ts");
    const gammaFile = path.join(projectDir, "src", "gamma.ts");
    writeSourceFile(betaFile, ["betaOne", "betaTwo"]);
    writeSourceFile(gammaFile, ["gammaOne", "gammaTwo"]);
    await expect(indexer.index((progress) => {
      // `totalFiles` covers the indexed project, including unchanged alpha.
      // Interrupt after the first newly indexed file checkpoint instead.
      if (progress.phase === "embedding" && progress.filesProcessed === 1) {
        throw new Error("simulated interruption after new-file checkpoint");
      }
    })).rejects.toThrow("simulated interruption after new-file checkpoint");

    // The checkpointed file's chunks must survive in the branch catalog after
    // the resume, even though the file itself is skipped as unchanged.
    await indexer.close();
    const resumedStats = await createIndexer(1).index();
    expect(resumedStats.failedChunks).toBe(0);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      const branchChunkIds = new Set(db.getBranchChunkIds("default"));
      for (const filePath of ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]) {
        const chunks = db.getChunksByFile(filePath);
        expect(chunks.length).toBeGreaterThan(0);
        for (const chunk of chunks) {
          expect(branchChunkIds.has(chunk.chunkId)).toBe(true);
        }
      }
      const branchSymbolIds = new Set(db.getBranchSymbolIds("default"));
      for (const filePath of ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]) {
        for (const symbol of db.getSymbolsByFile(filePath)) {
          expect(branchSymbolIds.has(symbol.id)).toBe(true);
        }
      }
    } finally {
      db.close();
    }
  });

  it("interrupted run with a modified file re-processes it on resume", async () => {
    const indexer = createIndexer(1);
    const alphaFile = path.join(projectDir, "src", "alpha.ts");
    writeSourceFile(alphaFile, ["alphaOne", "alphaTwo"]);

    await indexer.index();

    // Modify the file and add a new one; interrupt after the first checkpoint.
    writeSourceFile(alphaFile, ["alphaOne", "alphaThree"]);
    const betaFile = path.join(projectDir, "src", "beta.ts");
    writeSourceFile(betaFile, ["betaOne", "betaTwo"]);
    await expect(indexer.index((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === progress.totalFiles) {
        throw new Error("simulated interruption after modified-file checkpoint");
      }
    })).rejects.toThrow("simulated interruption after modified-file checkpoint");

    // A modified file with stale chunks to evict must not be checkpointed.
    const fileHashesPath = path.join(indexDir, "file-hashes.json");
    const partialHashes = JSON.parse(fs.readFileSync(fileHashesPath, "utf-8")) as Record<string, string>;
    expect(partialHashes["src/alpha.ts"]).toBeUndefined();

    // The resume re-processes it and evicts the removed chunk.
    const resumedStats = await indexer.index();
    expect(resumedStats.failedChunks).toBe(0);
    expect(resumedStats.removedChunks).toBeGreaterThan(0);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      const chunks = db.getChunksByFile("src/alpha.ts");
      expect(chunks.some((chunk) => chunk.name === "alphaTwo")).toBe(false);
      expect(chunks.some((chunk) => chunk.name === "alphaThree")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("global lease recovery invalidates the hash cache after an interrupted clear", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    // Simulate a crashed clear: an orphaned lease owned by a dead pid.
    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "clear",
      token: "11111111-1111-4111-8111-111111111111",
      recoveryProtocolVersion: 1,
      projectRoot: projectDir,
      scopedRoots: [canonicalPath(projectDir), canonicalPath(kbDir)],
      clearRecovery: getClearRecoveryState(),
    }));

    const fileHashesPath = path.join(indexDir, "file-hashes.json");
    expect(fs.existsSync(fileHashesPath)).toBe(true);

    // A crashed clear wipes the store and inverted index before the hash cache
    // (clearIndexUnlocked order): simulate that partial state so the next run
    // would otherwise skip every file against an empty store.
    for (const artifact of ["vectors", "vectors.usearch", "vectors.meta.json", "inverted-index.json"]) {
      fs.rmSync(path.join(indexDir, artifact), { recursive: true, force: true });
    }

    // The recovery must invalidate the cache after an interrupted clear so the
    // next run re-embeds instead of skipping files against an empty store.
    const beforeCalls = fetchSpy.mock.calls.length;
    const stats = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    expect(stats.failedChunks).toBe(0);
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(beforeCalls);

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("global lease recovery preserves the checkpointed hash cache", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    // Simulate a crashed indexing session: an orphaned lease owned by a dead pid.
    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "index",
      token: "11111111-1111-4111-8111-111111111111",
    }));

    const fileHashesPath = path.join(indexDir, "file-hashes.json");
    expect(fs.existsSync(fileHashesPath)).toBe(true);

    // The recovery must keep the checkpointed hash cache: unchanged files are
    // skipped instead of being re-parsed and re-embedded.
    const beforeCalls = fetchSpy.mock.calls.length;
    const stats = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    expect(stats.failedChunks).toBe(0);
    expect(fs.existsSync(fileHashesPath)).toBe(true);
    expect(fetchSpy.mock.calls.length).toBe(beforeCalls);

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("refreshes only the active catalog while shared rows and a foreign main graph survive", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-catalog-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();
    const model = "checkpoint-test-model";
    const alpha = path.join(projectDir, "src", "alpha.ts");
    const bonus = path.join(projectDir, "src", "bonus.ts");
    const beta = path.join(projectBDir, "src", "beta.ts");
    const shared = path.join(kbDir, "docs", "shared.ts");
    function git(root: string, ...args: string[]): void {
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, stdio: "pipe" });
    }
    function catalog() {
      const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
      try {
        return Object.fromEntries(db.getAllBranches().map((branch) => [
          branch, {
            chunks: db.getBranchChunkIds(branch).sort().map((id) => {
              const chunk = db.getChunk(id);
              expect(chunk?.chunkId).toBe(id);
              return chunk!;
            }),
            symbols: db.getSymbolsForBranch(branch).sort((a, b) => a.id.localeCompare(b.id)),
          },
        ]));
      } finally {
        db.close();
      }
    }
    try {
      fs.writeFileSync(beta, "export function betaTarget() { return 7; }\nexport function betaCaller() { return betaTarget(); }\n");
      for (const root of [projectDir, projectBDir]) {
        git(root, "init", "-q", "-b", "main");
        git(root, "add", "src");
        git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
          "commit", "--no-gpg-sign", "-qm", "Fixture");
      }
      const a = createGlobalIndexer(projectDir, model, kbDir);
      await a.index();
      git(projectDir, "switch", "-qc", "inactive");
      await a.index();
      git(projectDir, "switch", "-q", "main");
      const b = createGlobalIndexer(projectBDir, model, kbDir);
      await b.index();
      const graph = await b.getCallers("betaTarget");
      expect(graph.map(({ fromSymbolName }) => fromSymbolName)).toEqual(["betaCaller"]);
      await b.close();

      const aKey = `${projectIdentityHash(projectDir)}:main`;
      const inactiveKey = `${projectIdentityHash(projectDir)}:inactive`;
      const bKey = `${projectIdentityHash(projectBDir)}:main`;
      const initial = catalog();
      expect(Object.keys(initial).sort()).toEqual([aKey, inactiveKey, bKey].sort());
      const matchesFile = (file: string) => (row: { filePath: string }): boolean =>
        fs.existsSync(row.filePath) && canonicalPath(row.filePath) === canonicalPath(file);
      const sharedChunk = initial[aKey]!.chunks.find(matchesFile(shared));
      const sharedSymbol = initial[aKey]!.symbols.find(matchesFile(shared));
      expect(sharedChunk).toBeDefined();
      expect(sharedSymbol).toBeDefined();
      expect(initial[bKey]!.chunks).toContainEqual(sharedChunk);
      expect(initial[bKey]!.symbols).toContainEqual(sharedSymbol);
      await a.index();
      expect(catalog()).toEqual(initial);

      writeSourceFile(bonus, ["onlyOnActiveBranch"]);
      const addition = await a.index();
      const added = catalog();
      const bonusChunks = added[aKey]!.chunks.filter(matchesFile(bonus));
      const bonusSymbols = added[aKey]!.symbols.filter(matchesFile(bonus));
      expect(bonusChunks.length, JSON.stringify(addition)).toBeGreaterThan(0);
      expect(bonusSymbols.map(({ name }) => name)).toContain("onlyOnActiveBranch");
      fs.unlinkSync(bonus);
      const deletion = await a.index();
      expect(deletion.totalChunks).toBe(0);
      expect(deletion.removedChunks).toBeGreaterThan(0);
      expect(catalog()).toEqual(initial);

      const oldSymbol = initial[aKey]!.symbols.find(({ name }) => name === "alphaOne")!;
      writeSourceFile(alpha, ["alphaRenamed", "alphaTwo"]);
      await a.index();
      await a.close();
      const final = catalog();
      expect(final[aKey]!.symbols).not.toContainEqual(oldSymbol);
      expect(final[aKey]!.symbols.some(({ name, id }) => name === "alphaRenamed" && id !== oldSymbol.id)).toBe(true);
      expect(final[inactiveKey]).toEqual(initial[inactiveKey]);
      expect(final[bKey]).toEqual(initial[bKey]);
      const reopened = createGlobalIndexer(projectBDir, model, kbDir);
      expect(await reopened.getCallers("betaTarget")).toEqual(graph);
      const rows = Database.openReadOnly(path.join(indexDir, "codebase.db"));
      try {
        for (const chunk of bonusChunks) expect(rows.getChunk(chunk.chunkId)).toBeNull();
        expect(rows.getSymbolsByFile(bonusSymbols[0]!.filePath)).toEqual([]);
        expect(rows.getSymbolsByFile(oldSymbol.filePath)).toContainEqual(oldSymbol);
      } finally {
        rows.close();
      }
    } finally {
      await Promise.all(indexers.map((indexer) => indexer.close()));
      fs.rmSync(projectBDir, { recursive: true, force: true });
      fs.rmSync(kbDir, { recursive: true, force: true });
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("retryFailedBatches does not close an interrupted strategy migration", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    const db = new Database(path.join(indexDir, "codebase.db"));
    const projectAHash = projectIdentityHash(projectDir);
    db.setMetadata(`index.embeddingStrategyVersion.${projectAHash}`, "1");

    const resettingIndexer = createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir);
    await resettingIndexer.clearIndex();
    expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBe("true");

    // Interrupt the forced re-embed run after its first checkpoint, with a
    // failing chunk so the run leaves failed batches behind.
    failEmbeddingText = "One";
    await expect(createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === 1) {
        throw new Error("simulated interruption during forced re-embed");
      }
    })).rejects.toThrow("simulated interruption during forced re-embed");

    // The retry recovers the failed chunks but must not close the migration:
    // the main run never finished, so unprocessed scope files still hold old
    // vectors.
    failEmbeddingText = null;
    const retry = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).retryFailedBatches();
    expect(retry.remaining).toBe(0);
    expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBe("true");

    // A full run completes the migration and clears the flag.
    const stats = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    expect(stats.failedChunks).toBe(0);
    expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBeNull();

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("interrupted forced re-embed run keeps migration pending and re-embeds every scope file on resume", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    const db = new Database(path.join(indexDir, "codebase.db"));
    const projectAHash = projectIdentityHash(projectDir);
    db.setMetadata(`index.embeddingStrategyVersion.${projectAHash}`, "1");

    const resettingIndexer = createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir);
    await resettingIndexer.clearIndex();
    expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBe("true");

    // Interrupt the forced re-embed run right after its first checkpoint.
    await expect(createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === 1) {
        throw new Error("simulated interruption during forced re-embed");
      }
    })).rejects.toThrow("simulated interruption during forced re-embed");

    // The checkpoint must not clear the migration flag: the store is still
    // partially migrated.
    expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBe("true");

    // Resuming without force re-runs the migration and re-embeds every scope
    // file, including the ones whose hashes were already checkpointed.
    const beforeResumeCalls = fetchSpy.mock.calls.length;
    const resumedStats = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    expect(resumedStats.failedChunks).toBe(0);
    expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBeNull();

    const resumeInputs = fetchSpy.mock.calls.slice(beforeResumeCalls).flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    });
    expect(resumeInputs.some((text) => text.includes("alphaOne"))).toBe(true);
    expect(resumeInputs.some((text) => text.includes("sharedOne"))).toBe(true);

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("forced re-embed run re-embeds unchanged scope files while migration is pending", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    const db = new Database(path.join(indexDir, "codebase.db"));
    const projectAHash = projectIdentityHash(projectDir);
    // Simulate a pending migration whose scope files are already cached: the
    // run must still re-embed them instead of skipping them as unchanged.
    db.setMetadata(`index.forceReembed.${projectAHash}`, "true");

    const beforeCalls = fetchSpy.mock.calls.length;
    const stats = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    expect(stats.failedChunks).toBe(0);
    expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBeNull();

    const migrationInputs = fetchSpy.mock.calls.slice(beforeCalls).flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    });
    expect(migrationInputs.some((text) => text.includes("alphaOne"))).toBe(true);
    expect(migrationInputs.some((text) => text.includes("sharedOne"))).toBe(true);

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("checkpoint preserves out-of-scope failed batches for later retries", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    // Project A leaves a failed batch behind.
    failEmbeddingText = "One";
    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    const failedBatchesPath = path.join(indexDir, "failed-batches.json");
    expect(fs.existsSync(failedBatchesPath)).toBe(true);

    // Project B's run checkpoints and must not drop A's failed batch.
    failEmbeddingText = null;
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();
    expect(fs.existsSync(failedBatchesPath)).toBe(true);

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("checkpoint preserves pending retries alongside new failures", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    // Project A leaves a failed batch behind.
    failEmbeddingText = "One";
    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();

    // A second run checkpoints a new failure while the old retry is still
    // pending: the retry must survive the checkpoint and be re-attempted.
    writeSourceFile(path.join(kbDir, "docs", "shared.ts"), ["sharedOne", "sharedTwo", "sharedThree"]);
    failEmbeddingText = "Three";
    const beforeCalls = fetchSpy.mock.calls.length;
    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    const retryInputs = fetchSpy.mock.calls.slice(beforeCalls).flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    });
    expect(retryInputs.some((text) => text.includes("alphaOne"))).toBe(true);

    // The resolved retry must not be republished in the final failed-batches
    // file: only the new failure remains.
    const persisted = fs.readFileSync(path.join(indexDir, "failed-batches.json"), "utf-8");
    expect(persisted).toContain("sharedThree");
    expect(persisted).not.toContain("alphaOne");

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("interrupted force-index run resumes from checkpoints instead of clearing", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    // The force-index clear phase completes, then the indexing phase is
    // interrupted after the first file is checkpointed.
    await expect(createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).forceIndex((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === 2) {
        throw new Error("simulated interruption during force-index");
      }
    })).rejects.toThrow("simulated interruption during force-index");

    // Simulate a crash during the indexing phase: an orphaned "force-index"
    // lease with no clearing-phase marker left behind.
    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "force-index",
      token: "11111111-1111-4111-8111-111111111111",
    }));

    // The recovery must not clear the checkpointed data: the next run resumes
    // incrementally instead of re-embedding the already checkpointed file.
    const beforeCalls = fetchSpy.mock.calls.length;
    const stats = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    expect(stats.failedChunks).toBe(0);
    const resumeInputs = fetchSpy.mock.calls.slice(beforeCalls).flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    });
    expect(resumeInputs.some((text) => text.includes("sharedOne"))).toBe(true);
    expect(resumeInputs.some((text) => text.includes("alphaOne"))).toBe(false);

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("checkpoint persists the keyword index before vectors so a crash cannot orphan BM25 chunks", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    // Interrupt the first run between the vector store save and the keyword
    // index save: with the keyword index persisted first, the store is not yet
    // durable and the resume re-embeds, keeping BM25 complete.
    const invertedSave = vi.spyOn(
      Indexer.prototype as unknown as { saveInvertedIndex: () => void },
      "saveInvertedIndex",
    ).mockImplementation(() => {
      throw new Error("simulated crash between artifact writes");
    });
    await expect(createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index()).rejects.toThrow(
      "simulated crash between artifact writes",
    );
    invertedSave.mockRestore();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    const inverted = fs.readFileSync(path.join(indexDir, "inverted-index.json"), "utf-8");
    expect(inverted).toContain("alphaone");

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("project-scope dead-lease recovery preserves checkpoints for incremental resume", async () => {
    const projectOwnedIndex = path.join(projectDir, ".opencode", "index");
    const sourceFiles = [
      path.join(projectDir, "src", "alpha.ts"),
      path.join(projectDir, "src", "beta.ts"),
      path.join(projectDir, "src", "gamma.ts"),
    ];
    for (const [fileIndex, filePath] of sourceFiles.entries()) {
      writeSourceFile(
        filePath,
        ["first", "second", "third", "fourth", "fifth", "sixth"].map((name) => `${name}${fileIndex}`),
      );
    }

    // Interrupt after two files are checkpointed.
    const indexer = createIndexer(1, projectOwnedIndex);
    await expect(indexer.index((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === progress.totalFiles) {
        throw new Error("simulated crash after checkpoint");
      }
    })).rejects.toThrow("simulated crash after checkpoint");

    // Simulate a dead "index" lease (not "clear" or "force-index"): recovery
    // must preserve checkpointed artifacts and resume incrementally.
    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(projectOwnedIndex, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "index",
      token: "22222222-2222-4222-8222-222222222222",
    }));

    const beforeCalls = fetchSpy.mock.calls.length;
    const resumeIndexer = createIndexer(1, projectOwnedIndex);
    const stats = await resumeIndexer.index();
    expect(stats.failedChunks).toBe(0);

    // Only the pending file was re-embedded: the two checkpointed files are
    // preserved and skipped on resume.
    const resumeInputs = fetchSpy.mock.calls.slice(beforeCalls).flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    });
    expect(resumeInputs.some((text) => text.includes("first2"))).toBe(true);
    expect(resumeInputs.some((text) => text.includes("first0"))).toBe(false);
    expect(resumeInputs.some((text) => text.includes("first1"))).toBe(false);
  });
  it("checkpoint drops stale failures for files modified and reindexed successfully", async () => {
    const alphaFile = path.join(projectDir, "src", "alpha.ts");
    const gammaFile = path.join(projectDir, "src", "gamma.ts");
    writeSourceFile(alphaFile, ["alphaOne", "alphaTwo"]);

    // Run 1: alphaOne fails embedding, leaving a failed-batches record.
    failEmbeddingText = "alphaOne";
    const indexer1 = createIndexer(1);
    await indexer1.index();
    expect(fs.existsSync(path.join(indexDir, "failed-batches.json"))).toBe(true);
    const failedContent1 = fs.readFileSync(path.join(indexDir, "failed-batches.json"), "utf-8");
    expect(failedContent1).toContain("alphaOne");
    failEmbeddingText = null;

    // Run 2: alpha.ts is modified and reindexed successfully, while a new
    // file gamma.ts has a chunk that fails — ensuring the checkpoint's
    // failed-batches reconstruction path executes.
    writeSourceFile(alphaFile, ["alphaOne", "alphaTwo", "alphaThree"]);
    writeSourceFile(gammaFile, ["gammaOne"]);
    failEmbeddingText = "gammaOne";
    const indexer2 = createIndexer(1);
    await indexer2.index();

    // The old alphaOne failure must not survive: alpha.ts was modified and
    // all its chunks embedded successfully. Only gammaOne should remain.
    const failedContent2 = fs.readFileSync(path.join(indexDir, "failed-batches.json"), "utf-8");
    expect(failedContent2).toContain("gammaOne");
    expect(failedContent2).not.toContain("alphaOne");
  });

  async function verifyEmptyFailureStateBeforeHash(checkpointIntervalChunks?: number): Promise<void> {
    const alphaFile = path.join(projectDir, "src", "alpha.ts");
    const failedBatchesPath = path.join(indexDir, "failed-batches.json");
    writeSourceFile(alphaFile, ["alphaOne"]);

    failEmbeddingText = "alphaOne";
    await createIndexer(checkpointIntervalChunks).index();
    expect(fs.readFileSync(failedBatchesPath, "utf-8")).toContain("alphaOne");
    failEmbeddingText = null;

    writeSourceFile(alphaFile, ["alphaReplacement"]);
    const prototype = Indexer.prototype as unknown as {
      saveFileHashCache(this: Indexer): void;
    };
    const saveFileHashCache = prototype.saveFileHashCache;
    const hashSave = vi.spyOn(prototype, "saveFileHashCache").mockImplementation(function (this: Indexer) {
      saveFileHashCache.call(this);
      throw new Error("simulated interruption after empty failed-batch checkpoint");
    });
    try {
      await expect(createIndexer(checkpointIntervalChunks).index()).rejects.toThrow(
        "simulated interruption after empty failed-batch checkpoint",
      );
    } finally {
      hashSave.mockRestore();
    }

    expect(fs.existsSync(failedBatchesPath)).toBe(false);
    const beforeResumeCalls = fetchSpy.mock.calls.length;
    await createIndexer(checkpointIntervalChunks).index();
    expect(countEmbeddedTexts(fetchSpy, beforeResumeCalls)).toBe(0);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      const branchChunkIds = new Set(db.getBranchChunkIds("default"));
      const staleChunks = db.getChunksByName("alphaOne");
      const currentChunks = db.getChunksByName("alphaReplacement");
      expect(staleChunks.every((chunk) => !branchChunkIds.has(chunk.chunkId))).toBe(true);
      expect(currentChunks.some((chunk) => branchChunkIds.has(chunk.chunkId))).toBe(true);
    } finally {
      db.close();
    }
  }

  it("empty checkpoint state removes stale failures before persisting the new file hash", async () => {
    await verifyEmptyFailureStateBeforeHash(1);
  });

  it("final empty failed-batch state is published before the new file hash", async () => {
    await verifyEmptyFailureStateBeforeHash();
  });

  it("checkpoint does not duplicate pending retry chunks across multiple checkpoints", async () => {
    const alphaFile = path.join(projectDir, "src", "alpha.ts");
    const betaFile = path.join(projectDir, "src", "beta.ts");
    const gammaFile = path.join(projectDir, "src", "gamma.ts");
    writeSourceFile(alphaFile, ["alphaOne", "alphaTwo"]);

    // Run 1: alphaOne fails, leaving a failed-batches record.
    failEmbeddingText = "alphaOne";
    await createIndexer(1).index();
    failEmbeddingText = null;

    // Run 2: alpha.ts is unchanged (alphaOne stays in latestById for retry),
    // while two new files beta.ts and gamma.ts each fail — triggering two
    // separate checkpoints. Without deduplication, alphaOne would be
    // re-written from latestById at every checkpoint, duplicating it.
    writeSourceFile(betaFile, ["betaOne", "betaTwo"]);
    writeSourceFile(gammaFile, ["gammaOne", "gammaTwo"]);
    failEmbeddingText = "One";
    await createIndexer(1).index();

    // The failed-batches file should contain exactly one record for
    // alphaOne, not one per checkpoint.
    const failedContent = fs.readFileSync(path.join(indexDir, "failed-batches.json"), "utf-8");
    const alphaOneOccurrences = (failedContent.match(/"name":"alphaOne"/g) ?? []).length;
    expect(alphaOneOccurrences).toBe(1);
  });

  it("global lease recovery replays an interrupted clear against the originating project scope", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    writeInterruptedGlobalClearLease(kbDir);

    // Project B reclaims the lease. The recovery must clear A's data (and the
    // shared knowledge base) while preserving B's checkpointed data. B's run
    // only scans B and the knowledge base, so A's removal is observable in
    // the shared database and hash cache, not in B's embedding calls.
    const beforeCalls = fetchSpy.mock.calls.length;
    const stats = await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();
    expect(stats.failedChunks).toBe(0);
    const resumeInputs = fetchSpy.mock.calls.slice(beforeCalls).flatMap((call) => {
      const body = JSON.parse(String(call[1]?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    });
    // B's checkpointed data is preserved: B's files are not re-embedded, and
    // the shared knowledge base (cleared with A's scope) is re-cataloged by
    // B's run (reusing the cached embeddings, so no new embedding calls).
    expect(resumeInputs.some((text) => text.includes("betaOne"))).toBe(false);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      expect(db.getChunksByName("alphaOne").length).toBe(0);
      expect(db.getChunksByName("betaOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("sharedOne").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
    const fileHashes = JSON.parse(fs.readFileSync(path.join(indexDir, "file-hashes.json"), "utf-8")) as Record<string, string>;
    expect(Object.keys(fileHashes).some((filePath) => filePath.includes("alpha.ts"))).toBe(false);
    expect(Object.keys(fileHashes).some((filePath) => filePath.includes("beta.ts"))).toBe(true);

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("replays full clear metadata against the indexed origin when an unindexed project reclaims the lease", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    function projectMetadataKeys(projectRoot: string): string[] {
      const identity = projectIdentityHash(projectRoot);
      return [
        `index.embeddingStrategyVersion.${identity}`,
        `index.forceReembed.${identity}`,
        `index.globalBranchMigration.${identity}`,
      ];
    }

    const resetKeys = [
      "index.version",
      "index.pathStorageVersion",
      "index.embeddingProvider",
      "index.embeddingModel",
      "index.embeddingDimensions",
      "index.embeddingStrategyVersion",
      ...projectMetadataKeys(projectDir),
      "index.createdAt",
      "index.updatedAt",
    ];
    const preservedKeys = [...projectMetadataKeys(projectBDir), "index.unrelated"];
    const dbPath = path.join(indexDir, "codebase.db");

    try {
      // Only A has catalog rows or vectors; B contributes metadata sentinels only.
      await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
      const seededDb = new Database(dbPath);
      try {
        expect(seededDb.getChunksByName("alphaOne").length).toBeGreaterThan(0);
        for (const key of resetKeys) {
          if (seededDb.getMetadata(key) === null) seededDb.setMetadata(key, "origin-fixture");
        }
        for (const key of preservedKeys) seededDb.setMetadata(key, "keep");
      } finally {
        seededDb.close();
      }

      writeInterruptedGlobalClearLease(kbDir);
      const retry = await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).retryFailedBatches();
      expect(retry.remaining).toBe(0);

      const db = Database.openReadOnly(dbPath);
      try {
        expect(db.getStats().chunkCount).toBe(0);
        expect(db.getStats().branchChunkCount).toBe(0);
        expect(db.getStats().embeddingCount).toBe(0);
        for (const key of resetKeys) expect(db.getMetadata(key), key).toBeNull();
        for (const key of preservedKeys) expect(db.getMetadata(key), key).toBe("keep");
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(projectBDir, { recursive: true, force: true });
      fs.rmSync(kbDir, { recursive: true, force: true });
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("cross-project clear recovery preserves the reclaiming project branch catalog", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    // Simulate a crashed clear started by project A, reclaimed by project B
    // through a retry run: the recovery must not remove the shared knowledge
    // base entries from B's branch catalog, because B never re-scans them.
    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "clear",
      token: "11111111-1111-4111-8111-111111111111",
      recoveryProtocolVersion: 1,
      projectRoot: projectDir,
      scopedRoots: [canonicalPath(projectDir), canonicalPath(kbDir)],
      clearRecovery: getClearRecoveryState(),
    }));

    // B reclaims the lease through retryFailedBatches, which runs the
    // recovery but never re-scans the knowledge base.
    const retry = await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).retryFailedBatches();
    expect(retry.remaining).toBe(0);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      const branchKey = `${projectIdentityHash(projectBDir)}:default`;
      const branchChunkIds = db.getBranchChunkIds(branchKey);
      expect(branchChunkIds.length).toBeGreaterThan(0);
      expect(db.getChunksByName("sharedOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("betaOne").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("recovery health check does not orphan checkpointed failed chunk rows", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    // Every project A file contains a failing chunk so whichever files are
    // checkpointed before the interruption carry a persisted failure record
    // with a committed SQLite chunk row.
    const sourceFiles = [
      path.join(projectDir, "src", "alpha.ts"),
      path.join(projectDir, "src", "beta.ts"),
      path.join(projectDir, "src", "gamma.ts"),
    ];
    for (const [fileIndex, filePath] of sourceFiles.entries()) {
      writeSourceFile(
        filePath,
        ["first", "second", "triggerFailure", "fourth", "fifth", "sixth"].map((name) => `${name}${fileIndex}`),
      );
    }

    failEmbeddingText = "triggerFailure";
    await expect(createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index((progress) => {
      if (progress.phase === "embedding" && progress.filesProcessed === progress.totalFiles) {
        throw new Error("simulated interruption after failed batch checkpoint");
      }
    })).rejects.toThrow("simulated interruption after failed batch checkpoint");
    failEmbeddingText = null;

    // Simulate a crashed indexing session: the recovery health check runs
    // gcOrphanChunks() and deletes the committed rows of failed chunks that
    // have no branch association yet.
    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "index",
      token: "11111111-1111-4111-8111-111111111111",
    }));

    // The dedicated retry must restore the missing chunk rows before
    // re-embedding, so the branch catalog never references a chunk without
    // metadata.
    const retry = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).retryFailedBatches();
    expect(retry.remaining).toBe(0);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      const branchKey = `${projectIdentityHash(projectDir)}:default`;
      const branchChunkIds = db.getBranchChunkIds(branchKey);
      expect(branchChunkIds.length).toBeGreaterThan(0);
      for (const chunkId of branchChunkIds) {
        expect(db.getChunk(chunkId)).not.toBeNull();
      }
      for (const filePath of ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]) {
        expect(db.getChunksByFile(path.join(projectDir, filePath)).length).toBeGreaterThan(0);
      }
    } finally {
      db.close();
    }

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("global recovery retains legacy clear markers when the originating state is unknown", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const token = "22222222-2222-4222-8222-222222222222";
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "clear",
      token,
    }));

    await expect(
      createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).retryFailedBatches(),
    ).rejects.toThrow("originating recovery state is unknown");

    expect(fs.existsSync(path.join(indexDir, `indexing.lock.recovery.${token}`))).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      expect(db.getChunksByName("alphaOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("betaOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("sharedOne").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("cross-project clear recovery rejects a different embedding configuration", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const token = "33333333-3333-4333-8333-333333333333";
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "clear",
      token,
      recoveryProtocolVersion: 1,
      projectRoot: projectDir,
      scopedRoots: [canonicalPath(projectDir), canonicalPath(kbDir)],
      clearRecovery: getClearRecoveryState("originating-model"),
    }));

    await expect(
      createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).retryFailedBatches(),
    ).rejects.toThrow("embedding configuration does not match the originating lease");

    expect(fs.existsSync(path.join(indexDir, `indexing.lock.recovery.${token}`))).toBe(true);
    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      expect(db.getChunksByName("alphaOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("betaOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("sharedOne").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("cross-project clear recovery preserves the originating compatibility decision", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).index();

    const projectAHash = projectIdentityHash(projectDir);
    const writableDb = new Database(path.join(indexDir, "codebase.db"));
    writableDb.setMetadata(`index.embeddingStrategyVersion.${projectAHash}`, "1");
    writableDb.close();

    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "clear",
      token: "66666666-6666-4666-8666-666666666666",
      recoveryProtocolVersion: 1,
      projectRoot: projectDir,
      scopedRoots: [canonicalPath(projectDir), canonicalPath(kbDir)],
      clearRecovery: getClearRecoveryState("checkpoint-test-model", "embedding-strategy-mismatch"),
    }));

    const retry = await createGlobalIndexer(projectBDir, "checkpoint-test-model", kbDir).retryFailedBatches();
    expect(retry.remaining).toBe(0);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      expect(db.getMetadata(`index.forceReembed.${projectAHash}`)).toBe("true");
      expect(db.getMetadata(`index.embeddingStrategyVersion.${projectAHash}`)).toBeNull();
      expect(db.getChunksByName("alphaOne").length).toBe(0);
      expect(db.getChunksByName("betaOne").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("stale force-index phase markers cannot clear another recovered owner", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    const beforeCalls = fetchSpy.mock.calls.length;

    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "force-index",
      token: "44444444-4444-4444-8444-444444444444",
      recoveryProtocolVersion: 1,
      projectRoot: projectDir,
      scopedRoots: [canonicalPath(projectDir), canonicalPath(kbDir)],
    }));
    fs.writeFileSync(path.join(indexDir, "force-index-phase"), JSON.stringify({
      phase: "clearing",
      ownerToken: "55555555-5555-4555-8555-555555555555",
    }));

    const stats = await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();
    expect(stats.failedChunks).toBe(0);
    expect(countEmbeddedTexts(fetchSpy, beforeCalls)).toBe(0);

    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      expect(db.getChunksByName("alphaOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("sharedOne").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it("legacy force-index phase markers fail closed when ownership is unknown", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-resume-home-"));
    vi.stubEnv("HOME", tempHome);
    vi.stubEnv("USERPROFILE", tempHome);
    const { projectBDir, kbDir } = setupGlobalScope();

    await createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index();

    const deadProcess = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const token = "77777777-7777-4777-8777-777777777777";
    const lockPath = path.join(indexDir, "indexing.lock");
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: deadProcess.pid!,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "force-index",
      token,
    }));
    fs.writeFileSync(path.join(indexDir, "force-index-phase"), "clearing");

    await expect(
      createGlobalIndexer(projectDir, "checkpoint-test-model", kbDir).index(),
    ).rejects.toThrow("legacy clearing phase ownership is unknown");

    expect(fs.existsSync(path.join(indexDir, `indexing.lock.recovery.${token}`))).toBe(true);
    const db = Database.openReadOnly(path.join(indexDir, "codebase.db"));
    try {
      expect(db.getChunksByName("alphaOne").length).toBeGreaterThan(0);
      expect(db.getChunksByName("sharedOne").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }

    fs.rmSync(projectBDir, { recursive: true, force: true });
    fs.rmSync(kbDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  });
});
