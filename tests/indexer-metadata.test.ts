import type { IndexStats, ProgressCallback } from "../src/indexer/index.js";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { hashContent } from "../src/native/index.js";

type Scope = "project" | "global";
type Mode = "hybrid" | "structural";

const MODEL = "metadata-fixture-model";
const NEXT_MODEL = "metadata-fixture-next-model";
const ABORT_MESSAGE = "metadata-fixture-blocked-model-write";
const CREATED = "2026-01-01T00:00:00.000Z";
const UPDATED = "2026-01-02T00:00:00.000Z";
const RECREATED = "2026-01-03T00:00:00.000Z";

describe("persisted index metadata", () => {
  let root: string;
  let project: string;
  let indexPath: string;
  let projectHash: string;
  let embeddingInputs: string[];
  let embeddingModels: string[];
  let failEmbeddings: boolean;

  function writeSource(symbol: string): void {
    fs.writeFileSync(path.join(project, "source.ts"), `export function ${symbol}() { return '${symbol}'; }\n`);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-index-metadata-"));
    project = path.join(fs.realpathSync.native(root), "project");
    fs.mkdirSync(project);
    indexPath = path.join(root, "index");
    projectHash = hashContent(project).slice(0, 16);
    writeSource("originalMetadataSymbol");
    embeddingInputs = [];
    embeddingModels = [];
    failEmbeddings = false;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(CREATED));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { input, model } = JSON.parse(String(init?.body)) as { input: string[]; model: string };
      embeddingModels.push(model);
      embeddingInputs.push(...input);
      if (failEmbeddings) {
        return Response.json({ error: "metadata-fixture embedding failure" }, { status: 500 });
      }
      return Response.json({
        data: input.map(() => ({ embedding: [1, 0, 0, 0, 0, 0, 0, 0] })),
        usage: { total_tokens: input.length },
      });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createIndexer(
    mode: Mode,
    scope: Scope,
    model = MODEL,
    projectRoot = project,
    useDefaultAutoGc = false,
  ): Indexer {
    const config = parseConfig({
      scope,
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model, dimensions: 8 },
      indexing: {
        mode, watchFiles: false, requireProjectMarker: false, retries: 0,
        ...(useDefaultAutoGc ? {} : { autoGc: false }),
      },
      include: ["**/*.ts"],
      exclude: [],
    });
    return new Indexer(projectRoot, config, "jcode", { indexPath, checkpointIntervalChunks: 2000 });
  }

  async function usingIndexer<T>(indexer: Indexer, use: (indexer: Indexer) => Promise<T>): Promise<T> {
    try {
      return await use(indexer);
    } finally {
      await indexer.close();
    }
  }

  function index(mode: Mode, scope: Scope, onProgress?: ProgressCallback): Promise<IndexStats> {
    return usingIndexer(createIndexer(mode, scope), (indexer) => indexer.index(onProgress));
  }

  function withDatabase<T>(mode: Mode, readOnly: boolean, use: (db: DatabaseSync) => T): T {
    const directory = mode === "structural" ? path.join(indexPath, "structural") : indexPath;
    const db = new DatabaseSync(path.join(directory, "codebase.db"), { readOnly });
    try {
      return use(db);
    } finally {
      db.close();
    }
  }

  function readMetadata(mode: Mode): Record<string, string> {
    return withDatabase(mode, true, (db) => Object.fromEntries(
      db.prepare("SELECT key, value FROM metadata").all().map(({ key, value }) => [key, value]),
    ));
  }

  function setMetadata(db: DatabaseSync, entries: Record<string, string>): void {
    const statement = db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(entries)) statement.run(key, value);
  }

  function readBranchCatalog() {
    return withDatabase("hybrid", true, (db) => ({
      chunks: db.prepare("SELECT chunk_id FROM branch_chunks WHERE branch = 'default' ORDER BY chunk_id").all(),
      symbols: db.prepare(`
        SELECT symbols.id, symbols.name FROM branch_symbols JOIN symbols ON symbols.id = branch_symbols.symbol_id
        WHERE branch = 'default' ORDER BY symbols.id
      `).all(),
    }));
  }

  async function seedModelWriteFailure() {
    expect((await index("hybrid", "project")).indexedChunks).toBe(1);
    const scipKey = `index.scipTypeScriptState.${hashContent("default").slice(0, 24)}`;
    const scip = JSON.parse(readMetadata("hybrid")[scipKey]) as { stateFingerprint: string };
    expect(scip.stateFingerprint).toEqual(expect.any(String));
    withDatabase("hybrid", false, (db) => {
      setMetadata(db, {
        "index.version": "seeded-version",
        "index.embeddingProvider": "seeded-provider",
        "index.embeddingDimensions": "8-seeded", // Accepted as 8 by compatibility, but observably distinct on disk.
        "index.createdAt": "",
        "index.updatedAt": "2025-12-01T00:00:00.000Z",
        [scipKey]: JSON.stringify({ ...scip, fixtureSentinel: true }),
      });
      db.exec(`
        CREATE TRIGGER fail_fixture_model_write BEFORE INSERT ON metadata
        WHEN NEW.key = 'index.embeddingModel' AND NEW.value = '${MODEL}'
        BEGIN SELECT RAISE(ABORT, '${ABORT_MESSAGE}'); END;
      `);
    });
    embeddingInputs.length = 0;
    vi.setSystemTime(new Date(UPDATED));
  }

  it("rolls back metadata and branch catalog when a zero-pending model write fails", async () => {
    await seedModelWriteFailure();
    const before = { metadata: readMetadata("hybrid"), catalog: readBranchCatalog() };
    const phases: string[] = [];

    await expect(index("hybrid", "project", ({ phase }) => { phases.push(phase); })).rejects.toThrow(ABORT_MESSAGE);

    expect(embeddingInputs).toEqual([]);
    expect(phases).not.toContain("storing");
    expect(phases).not.toContain("complete");
    expect(readMetadata("hybrid")).toEqual(before.metadata);
    expect(readBranchCatalog()).toEqual(before.catalog);
  });

  it("keeps the committed symbol and only the metadata prefix when a post-commit model write fails", async () => {
    await seedModelWriteFailure();
    const before = readMetadata("hybrid");
    writeSource("committedMetadataSymbol");
    const phases: string[] = [];

    await expect(index("hybrid", "project", ({ phase }) => { phases.push(phase); })).rejects.toThrow(ABORT_MESSAGE);

    expect(embeddingInputs).toEqual([expect.stringContaining("committedMetadataSymbol")]);
    expect(phases).toContain("storing");
    expect(phases).not.toContain("complete");
    expect(readBranchCatalog().symbols.map(({ name }) => name)).toEqual(["committedMetadataSymbol"]);
    expect(readMetadata("hybrid")).toEqual({ ...before, "index.version": "1", "index.embeddingProvider": "custom" });
  });

  function expectTimestamps(mode: Mode, created: string, updated: string): void {
    expect(readMetadata(mode)).toMatchObject({ "index.createdAt": created, "index.updatedAt": updated });
  }

  it("retains the project hybrid creation timestamp unless it is empty", async () => {
    expect((await index("hybrid", "project")).indexedChunks).toBe(1);
    expectTimestamps("hybrid", CREATED, CREATED);

    vi.setSystemTime(new Date(UPDATED));
    writeSource("updatedMetadataSymbol");
    expect((await index("hybrid", "project")).indexedChunks).toBe(1);
    expectTimestamps("hybrid", CREATED, UPDATED);

    withDatabase("hybrid", false, (db) => setMetadata(db, { "index.createdAt": "" }));
    vi.setSystemTime(new Date(RECREATED));
    expect((await index("hybrid", "project")).totalChunks).toBe(0);
    expectTimestamps("hybrid", RECREATED, RECREATED);
  });

  it.each(["project", "global"] as const)("adopts a same-provider model in an empty %s index", async (scope) => {
    fs.unlinkSync(path.join(project, "source.ts"));
    expect(await index("hybrid", scope)).toMatchObject({ totalFiles: 0, indexedChunks: 0 });
    expect(embeddingModels).toEqual([]);
    expect(readMetadata("hybrid")).toMatchObject({ "index.embeddingModel": MODEL });

    writeSource("newModelSymbol");
    await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL), async (indexer) => {
      expect(await indexer.index()).toMatchObject({ indexedChunks: 1, failedChunks: 0 });
    });
    expect(embeddingInputs).toEqual([expect.stringContaining("newModelSymbol")]);
    expect(embeddingModels).toEqual([NEXT_MODEL]);

    await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL), async (indexer) => {
      expect(await indexer.getStatus()).toMatchObject({
        indexed: true,
        compatibility: { compatible: true, storedMetadata: { embeddingModel: NEXT_MODEL } },
      });
      expect(await indexer.search("newModelSymbol")).toEqual(expect.arrayContaining([
        expect.objectContaining({ filePath: path.join(project, "source.ts") }),
      ]));
    });
  });

  it.each(["project", "shared", "shared catalog only"] as const)(
    "rejects a same-provider model change with existing %s evidence",
    async (storage) => {
      const scope = storage === "project" ? "project" : "global";
      const sibling = path.join(path.dirname(project), "sibling");
      expect(await index("hybrid", scope)).toMatchObject({ indexedChunks: 1 });
      if (scope === "global") {
        fs.mkdirSync(sibling);
        fs.writeFileSync(path.join(sibling, "sibling.ts"), "export function siblingSymbol() {}");
      }

      if (storage === "shared catalog only") {
        // Retain the real sibling symbol catalog, with no vectors, hashes, or cached embeddings.
        for (const artifact of ["vectors", "vectors.meta.json", "file-hashes.json", "inverted-index.json"]) {
          fs.rmSync(path.join(indexPath, artifact), { force: true });
        }
        withDatabase("hybrid", false, (db) => {
          db.exec("DELETE FROM embeddings; DELETE FROM branch_chunks; DELETE FROM chunks;");
        });
      }
      embeddingModels.length = 0;
      const attemptRoot = scope === "global" ? sibling : project;
      await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL, attemptRoot), async (indexer) => {
        const status = await indexer.getStatus();
        if (scope === "global") expect(status.branchReadiness?.activeCatalogChunkCount).toBe(0);
        if (storage === "shared catalog only") expect(status.vectorCount).toBe(0);
        await expect(indexer.index()).rejects.toThrow("Model mismatch");
      });
      expect(embeddingModels).toEqual([]);

      await usingIndexer(createIndexer("hybrid", scope), async (indexer) => {
        expect(await indexer.getStatus()).toMatchObject({
          compatibility: { compatible: true, storedMetadata: { embeddingModel: MODEL } },
        });
        if (storage === "shared catalog only") {
          expect(await indexer.getSymbolsForBranch()).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: "originalMetadataSymbol" }),
          ]));
        } else {
          expect(await indexer.search("originalMetadataSymbol")).toEqual(expect.arrayContaining([
            expect.objectContaining({ filePath: path.join(project, "source.ts") }),
          ]));
        }
      });
    },
  );

  it.each(["project", "global"] as const)("persists a new model with no sources in a %s index", async (scope) => {
    fs.unlinkSync(path.join(project, "source.ts"));
    expect(await index("hybrid", scope)).toMatchObject({ totalFiles: 0, indexedChunks: 0 });
    expect(readMetadata("hybrid")["index.embeddingModel"]).toBe(MODEL);

    await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL, project, true), async (indexer) => {
      expect(await indexer.index()).toMatchObject({ totalFiles: 0, indexedChunks: 0 });
    });
    expect(embeddingModels).toEqual([]);
    await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL), async (indexer) => {
      expect(await indexer.getStatus()).toMatchObject({
        compatibility: { compatible: true, storedMetadata: { embeddingModel: NEXT_MODEL } },
      });
    });
  });

  it.each([
    ["namespaced file proof", "file-hashes.1234567890abcdef.json", '{"older-branch.ts":"prior-hash"}'],
    ["unreadable file proof", "file-hashes.json", "{truncated"],
    ["unreadable keyword snapshot", "inverted-index.json", "{truncated"],
  ])("rejects a same-provider model change with a %s even without a catalog", async (_, name, data) => {
    fs.unlinkSync(path.join(project, "source.ts"));
    expect(await index("hybrid", "project")).toMatchObject({ totalFiles: 0, indexedChunks: 0 });
    const proofPath = path.join(indexPath, name);
    fs.writeFileSync(proofPath, data);
    writeSource("blockedModelSymbol");

    await usingIndexer(createIndexer("hybrid", "project", NEXT_MODEL, project, true), async (indexer) => {
      await expect(indexer.index()).rejects.toThrow("Model mismatch");
      await expect(indexer.index()).rejects.toThrow("Model mismatch");
    });
    expect(embeddingModels).toEqual([]);
    expect(fs.readFileSync(proofPath, "utf8")).toBe(data);
    expect(readMetadata("hybrid")).toMatchObject({ "index.embeddingModel": MODEL });
  });

  it.each(["project", "global"] as const)("preserves an unreadable %s keyword snapshot through status and model refusal", async (scope) => {
    fs.unlinkSync(path.join(project, "source.ts"));
    expect(await index("hybrid", scope)).toMatchObject({ totalFiles: 0, indexedChunks: 0 });
    const snapshotPath = path.join(indexPath, "inverted-index.json");
    const snapshot = Buffer.from("{truncated");
    fs.writeFileSync(snapshotPath, snapshot);
    writeSource("blockedAfterStatus");

    await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL, project, true), async (indexer) => {
      expect(await indexer.getStatus()).toMatchObject({
        compatibility: { compatible: false, storedMetadata: { embeddingModel: MODEL } },
      });
      expect(fs.readFileSync(snapshotPath)).toEqual(snapshot);
      expect(embeddingModels).toEqual([]);
      await expect(indexer.index()).rejects.toThrow("Model mismatch");
    });
    expect(fs.readFileSync(snapshotPath)).toEqual(snapshot);
    expect(embeddingModels).toEqual([]);
    expect(readMetadata("hybrid")["index.embeddingModel"]).toBe(MODEL);
  });

  describe.each(["project", "global"] as const)("startup GC in a %s index", (scope) => {
    function durableEvidence() {
      return withDatabase("hybrid", true, (db) => ({
        branchChunks: db.prepare("SELECT * FROM branch_chunks ORDER BY branch, chunk_id").all(),
        chunks: db.prepare("SELECT * FROM chunks ORDER BY chunk_id").all(),
        symbols: db.prepare("SELECT * FROM symbols ORDER BY id").all(),
        embeddings: db.prepare("SELECT * FROM embeddings ORDER BY content_hash").all(),
      }));
    }

    it("keeps a missing source's old catalog on refusal but collects it with the original model", async () => {
      expect(await index("hybrid", scope)).toMatchObject({ indexedChunks: 1 });
      fs.unlinkSync(path.join(project, "source.ts"));
      const before = durableEvidence();
      expect(before).toMatchObject({
        branchChunks: [expect.any(Object)], chunks: [expect.any(Object)], symbols: [expect.any(Object)],
      });
      const metadata = readMetadata("hybrid");
      expect(metadata.lastGcTimestamp).toBeUndefined();

      await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL, project, true), async (indexer) => {
        await expect(indexer.index()).rejects.toThrow("Model mismatch");
      });
      expect(embeddingModels).toEqual([MODEL]);
      expect(durableEvidence()).toEqual(before);
      expect(readMetadata("hybrid")).toEqual(metadata);

      await usingIndexer(createIndexer("hybrid", scope, MODEL, project, true), (indexer) => indexer.index());
      expect(durableEvidence()).toMatchObject({ branchChunks: [], chunks: [], symbols: [] });
      expect(readMetadata("hybrid").lastGcTimestamp).toBeDefined();
    });

    it("keeps cache-only evidence when a model change is refused", async () => {
      fs.unlinkSync(path.join(project, "source.ts"));
      expect(await index("hybrid", scope)).toMatchObject({ totalFiles: 0, indexedChunks: 0 });
      const attemptRoot = scope === "project" ? project : path.join(path.dirname(project), "sibling");
      if (scope === "global") fs.mkdirSync(attemptRoot);
      withDatabase("hybrid", false, (db) => db.prepare(
        "INSERT INTO embeddings (content_hash, embedding, chunk_text, model, created_at) VALUES (?, zeroblob(32), ?, ?, ?)",
      ).run("orphan-hash", "durable prior model input", MODEL, 1));
      const before = durableEvidence();
      expect(before).toMatchObject({ branchChunks: [], chunks: [], symbols: [], embeddings: [expect.any(Object)] });
      const metadata = readMetadata("hybrid");
      expect(metadata.lastGcTimestamp).toBeUndefined();

      await usingIndexer(createIndexer("hybrid", scope, NEXT_MODEL, attemptRoot, true), async (indexer) => {
        await expect(indexer.index()).rejects.toThrow("Model mismatch");
      });
      expect(embeddingModels).toEqual([]);
      expect(durableEvidence()).toEqual(before);
      expect(readMetadata("hybrid")).toEqual(metadata);
    });
  });

  function globalMigrationKeys() {
    return {
      strategy: `index.embeddingStrategyVersion.${projectHash}`,
      pending: `index.forceReembed.${projectHash}`,
      legacy: `index.globalBranchMigration.${projectHash}`,
      finalized: `index.migrationFinalized.${projectHash}`,
    };
  }

  it.each(["project", "global"] as const)("preserves hybrid-only rows and tracks timestamps in a %s structural index", async (scope) => {
    const { strategy, pending, legacy, finalized } = globalMigrationKeys();
    const hybridRows = {
      "index.embeddingProvider": "seeded-provider",
      "index.embeddingModel": "seeded-model",
      "index.embeddingDimensions": "64",
      "index.embeddingStrategyVersion": "1",
      [strategy]: "1",
      [pending]: "true",
      [legacy]: "seeded-legacy-marker",
      [finalized]: "seeded-finalized-marker",
    };
    expect((await index("structural", scope)).indexedChunks).toBe(1);
    const fresh = readMetadata("structural");
    expect(fresh).toMatchObject({ "index.createdAt": CREATED, "index.updatedAt": CREATED });
    for (const key of Object.keys(hybridRows)) expect(fresh[key], key).toBeUndefined();
    withDatabase("structural", false, (db) => setMetadata(db, hybridRows));

    vi.setSystemTime(new Date(UPDATED));
    writeSource("updatedMetadataSymbol");
    expect((await index("structural", scope)).indexedChunks).toBe(1);
    expect(readMetadata("structural")).toMatchObject({
      ...hybridRows, "index.createdAt": CREATED, "index.updatedAt": UPDATED,
    });

    withDatabase("structural", false, (db) => setMetadata(db, { "index.createdAt": "" }));
    vi.setSystemTime(new Date(RECREATED));
    expect((await index("structural", scope)).totalChunks).toBe(0);
    expect(readMetadata("structural")).toMatchObject({
      ...hybridRows, "index.createdAt": RECREATED, "index.updatedAt": RECREATED,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a global hybrid strategy migration pending until the forced embed succeeds", async () => {
    const { strategy, pending, legacy, finalized } = globalMigrationKeys();
    expect((await index("hybrid", "global")).indexedChunks).toBe(1);
    expect(readMetadata("hybrid")[legacy]).toBe("done");
    withDatabase("hybrid", false, (db) => setMetadata(db, { [strategy]: "1", [pending]: "true" }));

    failEmbeddings = true;
    expect((await index("hybrid", "global")).failedChunks).toBe(1);
    expect(readMetadata("hybrid")).toMatchObject({
      [strategy]: "1", [pending]: "true", [legacy]: "done", [finalized]: "true",
    });

    failEmbeddings = false;
    expect(await index("hybrid", "global")).toMatchObject({ indexedChunks: 1, failedChunks: 0 });
    const resumed = readMetadata("hybrid");
    expect(resumed).toMatchObject({ [strategy]: "2", [legacy]: "done", [finalized]: "true" });
    expect(resumed[pending]).toBeUndefined();
  });
});
