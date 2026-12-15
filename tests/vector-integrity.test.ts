import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { IndexIntegrityError } from "../src/indexer/errors.js";
import { Indexer } from "../src/indexer/index.js";
import {
  getVectorGenerationsPath,
  getVectorIntegrityRecordPath,
  getVectorPointerPath,
  inspectVectorPublication,
  readVectorIntegrityRecord,
  recordVectorIntegrityFailure,
  resetKnownVectorIntegrityFailuresForTests,
} from "../src/indexer/vector-publication.js";
import { Database, VectorStore } from "../src/native/index.js";
import {
  configureAutoIndex,
  resetAutoIndexCoordinatorsForTests,
  waitForAutoIndexForRetrieval,
} from "../src/utils/auto-index.js";

const DIMENSIONS = 8;

describe("vector index integrity", () => {
  let tempDir: string;
  let indexPath: string;
  let storePath: string;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let indexers: Indexer[] = [];
  let databases: Database[] = [];

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      const data = texts.map((text) => {
        let seed = 0;
        for (const ch of text) seed = (seed * 31 + ch.charCodeAt(0)) % 1000;
        return { embedding: Array.from({ length: DIMENSIONS }, (_, idx) => ((seed + idx * 17) % 997) / 997) };
      });
      return new Response(JSON.stringify({ data, usage: { total_tokens: Math.max(1, texts.length) } }), { status: 200 });
    });

    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vector-integrity-")));
    indexPath = path.join(tempDir, ".opencode", "index");
    storePath = path.join(indexPath, "vectors");
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tempDir, "src", "alpha.ts"), [
      "export function alpha() {",
      "  return 'alpha';",
      "}",
      "",
      "export function beta() {",
      "  return alpha();",
      "}",
    ].join("\n"));
    fs.writeFileSync(path.join(tempDir, "src", "gamma.ts"), [
      "export function gamma(value: number) {",
      "  return value * 2;",
      "}",
    ].join("\n"));
    resetKnownVectorIntegrityFailuresForTests();
  });

  afterEach(async () => {
    await resetAutoIndexCoordinatorsForTests();
    await Promise.all(indexers.map((indexer) => indexer.close()));
    databases.forEach((database) => database.close());
    indexers = [];
    databases = [];
    fetchSpy.mockRestore();
    resetKnownVectorIntegrityFailuresForTests();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function createIndexer(overrides: Record<string, unknown> = {}): Indexer {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-8d", dimensions: DIMENSIONS },
      scope: "project",
      indexing: { watchFiles: false, retries: 0, retryDelayMs: 1 },
      ...overrides,
    });
    const indexer = new Indexer(tempDir, config, "opencode");
    indexers.push(indexer);
    return indexer;
  }

  function openDatabase(): Database {
    const database = new Database(path.join(indexPath, "codebase.db"));
    databases.push(database);
    return database;
  }

  async function closeAll(): Promise<void> {
    await Promise.all(indexers.map((indexer) => indexer.close()));
    indexers = [];
  }

  /** The store as a release before generations left it: one vectors file and its metadata, no pointer. */
  function moveToLegacyLayout(): void {
    const publication = inspectVectorPublication(storePath);
    expect(publication.layout).toBe("generation");
    fs.copyFileSync(publication.vectorsPath, storePath);
    fs.copyFileSync(publication.metadataPath, `${storePath}.meta.json`);
    fs.rmSync(getVectorPointerPath(storePath));
    fs.rmSync(getVectorGenerationsPath(storePath), { recursive: true });
    expect(inspectVectorPublication(storePath).layout).toBe("legacy");
  }

  /** What the interrupted save left: the vectors file rewritten without its trailer, the metadata still the old one. */
  function interruptLegacySave(): void {
    const content = fs.readFileSync(storePath);
    const trailerStart = content.lastIndexOf("\nOCBI_METADATA_XXH3:");
    expect(trailerStart).toBeGreaterThan(0);
    fs.writeFileSync(storePath, content.subarray(0, trailerStart));
  }

  function storedKeys(): string[] {
    const store = new VectorStore(storePath, DIMENSIONS);
    store.load();
    return store.getAllKeys().sort();
  }

  async function indexProject(): Promise<{ keys: string[]; embedCalls: number }> {
    const indexer = createIndexer();
    const stats = await indexer.index();
    expect(stats.failedChunks).toBe(0);
    expect(stats.indexedChunks).toBeGreaterThan(0);
    await closeAll();
    return { keys: storedKeys(), embedCalls: fetchSpy.mock.calls.length };
  }

  it("publishes an indexed project as a generation behind a pointer", async () => {
    const { keys } = await indexProject();
    const publication = inspectVectorPublication(storePath);
    expect(publication.layout).toBe("generation");
    expect(publication.vectorCount).toBe(keys.length);
    expect(fs.existsSync(storePath)).toBe(false);
    expect(fs.existsSync(`${storePath}.meta.json`)).toBe(false);
    expect((await createIndexer().getStatus()).indexed).toBe(true);
  });

  it("reads a store an earlier release saved, and moves it to generations on the next ordinary run without re-embedding", async () => {
    const { keys, embedCalls } = await indexProject();
    moveToLegacyLayout();
    const legacyVectors = fs.readFileSync(storePath);

    const reader = createIndexer();
    const status = await reader.getStatus();
    expect(status.indexed).toBe(true);
    expect(status.readIssues).toBeUndefined();
    expect((await reader.search("alpha", 5)).length).toBeGreaterThan(0);
    // Reading migrates nothing.
    expect(inspectVectorPublication(storePath).layout).toBe("legacy");
    await closeAll();

    const stats = await createIndexer().index();
    expect(stats.failedChunks).toBe(0);
    await closeAll();
    const migrated = inspectVectorPublication(storePath);
    expect(migrated.layout).toBe("generation");
    expect(storedKeys()).toEqual(keys);
    // Embedding a query is the only provider call a search makes; indexing made none.
    expect(fetchSpy.mock.calls.length).toBe(embedCalls + 1);
    // The pair the earlier release saved stays as the previous publication until the next save.
    expect(fs.readFileSync(storePath).equals(legacyVectors)).toBe(true);

    const after = createIndexer();
    expect((await after.getStatus()).indexed).toBe(true);
    expect((await after.search("alpha", 5)).length).toBeGreaterThan(0);
  });

  describe("a save that stopped before its trailer", () => {
    let keys: string[];
    let embedCalls: number;

    beforeEach(async () => {
      ({ keys, embedCalls } = await indexProject());
      moveToLegacyLayout();
      interruptLegacySave();
    });

    it("is reported by status with the store, the broken file and the repair", async () => {
      const status = await createIndexer().getStatus();
      expect(status.indexed).toBe(false);
      const issue = status.readIssues?.find((entry) => entry.component === "vectors");
      expect(issue?.blocking).toBe(true);
      expect(issue?.integrity).toMatchObject({
        storePath: indexPath,
        artifact: "vectors",
        reason: "trailer-missing",
        artifactPath: storePath,
        identity: inspectVectorPublication(storePath).identity,
      });
      expect(status.warning).toContain(indexPath);
      expect(status.warning).toContain(`vectors file ${storePath} (trailer-missing)`);
      expect(status.warning).toContain(`ocbi repair --host opencode --project ${tempDir}`);
      expect(status.warning).not.toMatch(/force=true|index --force/);
    });

    it("fails retrieval with the same message instead of a generic hint", async () => {
      const error = await createIndexer().search("alpha", 5).then(() => null, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(IndexIntegrityError);
      const { message, issue } = error as IndexIntegrityError;
      expect(message).toContain(`vectors file ${storePath} (trailer-missing)`);
      expect(message).toContain(issue.repairCommand);
      expect(message).toContain("Retrying or running index_codebase does not repair it");
    });

    it("says so through the freshness check, so a retrieval does not wait for a writer", async () => {
      const freshness = await createIndexer().getIndexFreshness();
      expect(freshness.readable).toBe(false);
      expect(freshness.reason).toBe("unreadable");
      expect(freshness.integrity?.reason).toBe("trailer-missing");
      expect(freshness.message).toContain("ocbi repair");
    });

    it("fails an automatic-index retrieval at once, however long it may wait for a writer", async () => {
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-8d", dimensions: DIMENSIONS },
        scope: "project",
        indexing: {
          watchFiles: false,
          autoIndex: true,
          autoIndexWaitMs: 360_000,
          requireProjectMarker: false,
          retries: 0,
          retryDelayMs: 1,
        },
      });
      const indexer = new Indexer(tempDir, config, "opencode");
      indexers.push(indexer);
      configureAutoIndex(tempDir, "opencode", config, () => indexer);

      const startedAt = Date.now();
      const result = await waitForAutoIndexForRetrieval(tempDir, "opencode");
      expect(Date.now() - startedAt).toBeLessThan(20_000);
      expect(result).toMatchObject({ ready: false });
      expect(result.integrity?.reason, result.text).toBe("trailer-missing");
      expect(result.text).toContain(`vectors file ${storePath} (trailer-missing)`);
      expect(result.text).toContain("ocbi repair");

      // Nothing was indexed or embedded on the way.
      expect(fetchSpy.mock.calls.length).toBe(embedCalls);
      expect(inspectVectorPublication(storePath).layout).toBe("legacy");
    });

    it("records the verdict once and answers later readers from the record", async () => {
      await createIndexer().getStatus();
      const record = readVectorIntegrityRecord(storePath);
      expect(record).toMatchObject({ artifact: "vectors", reason: "trailer-missing", path: storePath });
      await closeAll();

      // A later process has only the record, and answers from it without loading the index.
      resetKnownVectorIntegrityFailuresForTests();
      const loads = [vi.spyOn(VectorStore.prototype, "load"), vi.spyOn(VectorStore.prototype, "loadStrict")];
      try {
        const status = await createIndexer().getStatus();
        expect(status.readIssues?.[0]?.integrity?.reason).toBe("trailer-missing");
        expect(loads.map((load) => load.mock.calls.length)).toEqual([0, 0]);
        expect(readVectorIntegrityRecord(storePath)?.detectedAt).toBe(record?.detectedAt);
      } finally {
        loads.forEach((load) => load.mockRestore());
      }

      // The same bytes written again are another publication to judge: the record no longer answers.
      fs.writeFileSync(storePath, fs.readFileSync(storePath));
      expect(readVectorIntegrityRecord(storePath)?.identity).not.toBe(inspectVectorPublication(storePath).identity);
      resetKnownVectorIntegrityFailuresForTests();
      const rejudged = await createIndexer().getStatus();
      expect(rejudged.readIssues?.[0]?.integrity?.reason).toBe("trailer-missing");
      expect(readVectorIntegrityRecord(storePath)?.identity).toBe(inspectVectorPublication(storePath).identity);
    });

    it("stops an ordinary index run without touching the store", async () => {
      const before = fs.readFileSync(storePath);
      const identity = inspectVectorPublication(storePath).identity;
      await expect(createIndexer().index()).rejects.toBeInstanceOf(IndexIntegrityError);
      expect(fs.readFileSync(storePath).equals(before)).toBe(true);
      expect(inspectVectorPublication(storePath).identity).toBe(identity);
      expect(readVectorIntegrityRecord(storePath)?.identity).toBe(identity);
    });

    it("is repaired from the stored embeddings without re-embedding", async () => {
      const result = await createIndexer().repairVectorStore();
      expect(result.outcome).toBe("repaired");
      expect(result.broken).toMatchObject({ artifact: "vectors", reason: "trailer-missing", artifactPath: storePath });
      expect(result.catalogChunks).toBe(keys.length);
      expect(result.restoredChunks).toBe(keys.length);
      expect(result.missingChunks).toBe(0);
      expect(fetchSpy.mock.calls.length).toBe(embedCalls);
      await closeAll();

      expect(inspectVectorPublication(storePath).layout).toBe("generation");
      expect(fs.existsSync(getVectorIntegrityRecordPath(storePath))).toBe(false);
      expect(storedKeys()).toEqual(keys);

      const reader = createIndexer();
      const status = await reader.getStatus();
      expect(status.indexed).toBe(true);
      expect(status.readIssues).toBeUndefined();
      expect((await reader.search("alpha", 5)).length).toBeGreaterThan(0);
      await closeAll();

      // The next ordinary run finds nothing to redo.
      const stats = await createIndexer().index();
      expect(stats.failedChunks).toBe(0);
      expect(fetchSpy.mock.calls.length).toBe(embedCalls + 1);
    });

    it("restores the vectors of every branch catalog, not only of the branch it runs on", async () => {
      await closeAll();
      const database = openDatabase();
      const current = database.getAllBranches()[0];
      expect(current).toBeTruthy();
      // Another branch's catalog keeps a chunk that this branch no longer has.
      database.copyBranchCatalog(current, "other-branch");
      const onlyElsewhere = keys[0];
      expect(database.deleteBranchChunksForBranch(current, [onlyElsewhere])).toBe(1);
      expect(database.getBranchChunkIds(current)).not.toContain(onlyElsewhere);
      database.close();
      databases = [];

      const result = await createIndexer().repairVectorStore();
      expect(result.outcome).toBe("repaired");
      expect(result.catalogChunks).toBe(keys.length);
      expect(result.restoredChunks).toBe(keys.length);
      expect(fetchSpy.mock.calls.length).toBe(embedCalls);
      await closeAll();
      expect(storedKeys()).toEqual(keys);
    });

    it("restores the metadata an ordinary run would have written", async () => {
      await closeAll();
      const database = openDatabase();
      const branch = database.getAllBranches()[0];
      expect(branch).toBeTruthy();
      database.close();
      databases = [];

      await createIndexer().repairVectorStore();
      await closeAll();
      const repaired = new VectorStore(storePath, DIMENSIONS);
      repaired.load();
      const repairedMetadata = new Map(repaired.getAllMetadata().map(({ key, metadata }) => [key, metadata]));

      // A fresh index of the same sources is the reference.
      fs.rmSync(path.join(tempDir, ".opencode"), { recursive: true, force: true });
      resetKnownVectorIntegrityFailuresForTests();
      await createIndexer().index();
      await closeAll();
      const reference = new VectorStore(storePath, DIMENSIONS);
      reference.load();
      for (const { key, metadata } of reference.getAllMetadata()) {
        expect(repairedMetadata.get(key)).toEqual(metadata);
      }
      expect(repairedMetadata.size).toBe(reference.count());
    });

    it("changes nothing when a chunk has no stored embedding, unless a partial repair is accepted", async () => {
      const database = openDatabase();
      const branch = database.getAllBranches()[0];
      database.addChunksToBranch(branch, ["chunk-without-a-row"]);
      database.close();
      databases = [];
      const before = fs.readFileSync(storePath);

      const incomplete = await createIndexer().repairVectorStore();
      expect(incomplete.outcome).toBe("incomplete");
      expect(incomplete.catalogChunks).toBe(keys.length + 1);
      expect(incomplete.missingChunks).toBe(1);
      expect(incomplete.message).toContain("Nothing was changed");
      expect(incomplete.message).toContain("repair --host opencode --project");
      expect(incomplete.message).toContain("--allow-partial");
      expect(incomplete.message).toContain("index --force");
      expect(fs.readFileSync(storePath).equals(before)).toBe(true);
      expect(inspectVectorPublication(storePath).layout).toBe("legacy");
      await closeAll();
      expect((await createIndexer().getStatus()).readIssues?.[0]?.integrity?.reason).toBe("trailer-missing");
      await closeAll();

      const partial = await createIndexer().repairVectorStore({ allowPartial: true });
      expect(partial.outcome).toBe("repaired");
      expect(partial.restoredChunks).toBe(keys.length);
      expect(partial.missingChunks).toBe(1);
      await closeAll();
      expect(storedKeys()).toEqual(keys);
      expect(fetchSpy.mock.calls.length).toBe(embedCalls);
    });

    it("can still be replaced by a forced rebuild", async () => {
      const stats = await createIndexer().forceIndex();
      expect(stats.failedChunks).toBe(0);
      expect(stats.indexedChunks).toBe(keys.length);
      expect(fetchSpy.mock.calls.length).toBeGreaterThan(embedCalls);
      await closeAll();

      expect(inspectVectorPublication(storePath).layout).toBe("generation");
      expect(fs.existsSync(storePath)).toBe(false);
      expect(fs.existsSync(getVectorIntegrityRecordPath(storePath))).toBe(false);
      expect(storedKeys()).toEqual(keys);
      expect((await createIndexer().getStatus()).indexed).toBe(true);
    });

    it("sends a store whose embeddings belong to another model to a rebuild", async () => {
      const other = createIndexer({
        customProvider: { baseUrl: "http://localhost:11434/v1", model: "another-model", dimensions: DIMENSIONS },
      });
      const result = await other.repairVectorStore();
      expect(result.outcome).toBe("unsupported");
      expect(result.message).toContain("index --force");
      expect(inspectVectorPublication(storePath).layout).toBe("legacy");
    });
  });

  it("judges a generation again once its file is restored", async () => {
    await indexProject();
    const publication = inspectVectorPublication(storePath);
    const sound = fs.readFileSync(publication.vectorsPath);

    fs.truncateSync(publication.vectorsPath, sound.length - 3);
    const brokenIdentity = inspectVectorPublication(storePath).identity;
    const broken = await createIndexer().getStatus();
    expect(broken.readIssues?.[0]?.integrity).toMatchObject({
      artifact: "vectors",
      reason: "size-mismatch",
      artifactPath: publication.vectorsPath,
      identity: brokenIdentity,
    });
    await closeAll();

    fs.writeFileSync(publication.vectorsPath, sound);
    expect(inspectVectorPublication(storePath).identity).not.toBe(brokenIdentity);
    const restored = await createIndexer().getStatus();
    expect(restored.indexed).toBe(true);
    expect(restored.readIssues).toBeUndefined();
    expect(fs.existsSync(getVectorIntegrityRecordPath(storePath))).toBe(false);
  });

  it("leaves a sound store alone and drops a record that does not hold", async () => {
    await indexProject();
    const publication = inspectVectorPublication(storePath);
    // A record naming the current publication, as a wrong verdict would leave it.
    recordVectorIntegrityFailure(storePath, publication, {
      artifact: "vectors",
      reason: "fingerprint-mismatch",
      path: publication.vectorsPath,
      detail: "recorded by mistake",
    });
    resetKnownVectorIntegrityFailuresForTests();
    expect((await createIndexer().getStatus()).indexed).toBe(false);
    await closeAll();

    // The repair reads the publication itself.
    const result = await createIndexer().repairVectorStore();
    expect(result.outcome).toBe("healthy");
    expect(result.broken).toBeUndefined();
    expect(inspectVectorPublication(storePath).identity).toBe(publication.identity);
    expect(fs.existsSync(getVectorIntegrityRecordPath(storePath))).toBe(false);
    await closeAll();
    expect((await createIndexer().getStatus()).indexed).toBe(true);
  });

  it("repairs a generation whose vectors file was damaged", async () => {
    const { keys, embedCalls } = await indexProject();
    const publication = inspectVectorPublication(storePath);
    const content = fs.readFileSync(publication.vectorsPath);
    content[Math.floor(content.length / 2)] ^= 0xff;
    fs.writeFileSync(publication.vectorsPath, content);

    const status = await createIndexer().getStatus();
    expect(status.readIssues?.[0]?.integrity).toMatchObject({
      artifact: "vectors",
      reason: "fingerprint-mismatch",
      artifactPath: publication.vectorsPath,
    });
    await closeAll();

    const result = await createIndexer().repairVectorStore();
    expect(result.outcome).toBe("repaired");
    expect(result.restoredChunks).toBe(keys.length);
    expect(fetchSpy.mock.calls.length).toBe(embedCalls);
    await closeAll();
    expect(inspectVectorPublication(storePath).generation).not.toBe(publication.generation);
    expect(storedKeys()).toEqual(keys);
    expect((await createIndexer().getStatus()).indexed).toBe(true);
  });

  it("leaves an indexer that loaded the store earlier reading what another one published since", async () => {
    const warm = createIndexer();
    await warm.index();
    const earlier = await warm.getStatus();
    expect(earlier.indexed).toBe(true);

    fs.writeFileSync(path.join(tempDir, "src", "delta.ts"), "export function delta() {\n  return 42;\n}\n");
    await createIndexer().index();
    const published = await createIndexer().getStatus();
    expect(published.vectorCount).toBeGreaterThan(earlier.vectorCount);

    expect((await warm.repairVectorStore()).outcome).toBe("healthy");
    expect((await warm.getStatus()).vectorCount).toBe(published.vectorCount);
    expect((await warm.search("delta", 5)).some((result) => result.filePath.endsWith("delta.ts"))).toBe(true);
  });

  it("names a pointer that does not parse", async () => {
    await indexProject();
    fs.writeFileSync(getVectorPointerPath(storePath), "{ half a poin");
    const status = await createIndexer().getStatus();
    expect(status.readIssues?.[0]?.integrity).toMatchObject({ artifact: "pointer", artifactPath: getVectorPointerPath(storePath) });
    expect(status.warning).toContain(`publication pointer ${getVectorPointerPath(storePath)}`);
    await closeAll();

    const result = await createIndexer().repairVectorStore();
    expect(result.outcome).toBe("repaired");
    await closeAll();
    expect((await createIndexer().getStatus()).indexed).toBe(true);
  });

  it("reports a published store that lost its pointer as broken, not as empty", async () => {
    const { keys, embedCalls } = await indexProject();
    const pointerPath = getVectorPointerPath(storePath);
    const generation = inspectVectorPublication(storePath).generation;
    // A first save records its publication by the rename of the pointer alone: nothing else was written to say so.
    expect(fs.readdirSync(getVectorGenerationsPath(storePath))).toEqual([generation]);
    expect(fs.readdirSync(path.join(getVectorGenerationsPath(storePath), generation ?? "")).sort()).toEqual(["vectors", "vectors.meta.json"]);
    fs.rmSync(pointerPath);

    const status = await createIndexer().getStatus();
    expect(status.indexed).toBe(false);
    expect(status.readIssues?.[0]?.integrity).toMatchObject({ artifact: "pointer", reason: "missing", artifactPath: pointerPath });
    expect(status.warning).toContain(`publication pointer ${pointerPath} (missing)`);
    expect(status.warning).toContain("ocbi repair");
    await closeAll();
    await expect(createIndexer().index()).rejects.toBeInstanceOf(IndexIntegrityError);
    await closeAll();
    // Nothing was published over the generation the pointer named.
    expect(fs.existsSync(pointerPath)).toBe(false);
    expect(fs.existsSync(path.join(getVectorGenerationsPath(storePath), generation ?? "", "vectors"))).toBe(true);

    const result = await createIndexer().repairVectorStore();
    expect(result.outcome).toBe("repaired");
    expect(result.broken).toMatchObject({ artifact: "pointer", reason: "missing" });
    expect(result.restoredChunks).toBe(keys.length);
    expect(fetchSpy.mock.calls.length).toBe(embedCalls);
    await closeAll();
    expect(storedKeys()).toEqual(keys);
    const repaired = await createIndexer().getStatus();
    expect(repaired.indexed).toBe(true);
    expect(repaired.readIssues ?? []).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("reports a store whose generations cannot be read as unreadable, not as empty or broken", async () => {
    await indexProject();
    fs.rmSync(getVectorPointerPath(storePath));
    const generations = getVectorGenerationsPath(storePath);
    fs.chmodSync(generations, 0o311);
    try {
      const status = await createIndexer().getStatus();
      expect(status.indexed).toBe(false);
      const issue = status.readIssues?.find((entry) => entry.component === "vectors");
      expect(issue?.blocking).toBe(true);
      // Nothing is known to be broken, so nothing is recorded as broken.
      expect(issue?.integrity).toBeUndefined();
      expect(readVectorIntegrityRecord(storePath)).toBeNull();
      await closeAll();
      await expect(createIndexer().index()).rejects.toThrow();
      await closeAll();
    } finally {
      fs.chmodSync(generations, 0o755);
    }
    expect(fs.existsSync(getVectorPointerPath(storePath))).toBe(false);

    const status = await createIndexer().getStatus();
    expect(status.readIssues?.[0]?.integrity).toMatchObject({ artifact: "pointer", reason: "missing" });
  });

  it("notices an edited pointer in a reader that already loaded the index, and a restored one everywhere", async () => {
    await indexProject();
    const pointerPath = getVectorPointerPath(storePath);
    const original = fs.readFileSync(pointerPath, "utf-8");
    const warm = createIndexer();
    expect((await warm.getStatus()).indexed).toBe(true);

    // Only what binds the metadata to the vectors changes: same generation, same fingerprints.
    const edited = { ...(JSON.parse(original) as Record<string, unknown>), metadataBinding: "0000000000000000" };
    fs.writeFileSync(pointerPath, JSON.stringify(edited));
    const afterEdit = await warm.getStatus();
    expect(afterEdit.indexed).toBe(false);
    expect(afterEdit.readIssues?.[0]?.integrity).toMatchObject({ artifact: "vectors", reason: "trailer-mismatch" });
    resetKnownVectorIntegrityFailuresForTests();
    const fresh = await createIndexer().getStatus();
    expect(fresh.readIssues?.[0]?.integrity?.reason).toBe("trailer-mismatch");
    expect(readVectorIntegrityRecord(storePath)?.identity).toBe(inspectVectorPublication(storePath).identity);

    // The pointer put back is the sound publication again, whatever the record says.
    fs.writeFileSync(pointerPath, original);
    expect(readVectorIntegrityRecord(storePath)?.identity).not.toBe(inspectVectorPublication(storePath).identity);
    resetKnownVectorIntegrityFailuresForTests();
    const restored = await createIndexer().getStatus();
    expect(restored.indexed).toBe(true);
    expect(restored.readIssues ?? []).toEqual([]);
    const warmAgain = await warm.getStatus();
    expect(warmAgain.indexed).toBe(true);
    expect(warmAgain.readIssues ?? []).toEqual([]);
  });

  describe("a repair that cannot read the database", () => {
    function vectorFiles(): Record<string, string> {
      const files: Record<string, string> = {};
      const visit = (target: string): void => {
        if (!fs.existsSync(target)) return;
        if (fs.statSync(target).isDirectory()) {
          fs.readdirSync(target).forEach((name) => visit(path.join(target, name)));
        } else {
          files[path.relative(indexPath, target)] = fs.readFileSync(target).toString("base64");
        }
      };
      [storePath, `${storePath}.meta.json`, getVectorPointerPath(storePath), getVectorGenerationsPath(storePath), path.join(indexPath, "inverted-index.json")]
        .forEach(visit);
      return files;
    }

    function corruptDatabase(): Buffer {
      const databasePath = path.join(indexPath, "codebase.db");
      for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${databasePath}${suffix}`, { force: true });
      const garbage = Buffer.alloc(fs.statSync(databasePath).size, "not a database ");
      fs.writeFileSync(databasePath, garbage);
      return garbage;
    }

    it("leaves a vector index that loads exactly as it is", async () => {
      const { keys } = await indexProject();
      const garbage = corruptDatabase();
      const before = vectorFiles();
      expect(Object.keys(before).length).toBeGreaterThanOrEqual(4);

      const result = await createIndexer().repairVectorStore();
      expect(result.outcome).toBe("unsupported");
      expect(result.broken).toBeUndefined();
      expect(result.message).toContain(path.join(indexPath, "codebase.db"));
      expect(result.message).toContain("Nothing was changed");
      // The database is the only thing in the way, so its own recovery is named.
      expect(result.message).toContain("Run index_codebase normally");
      expect(result.message).not.toContain("--force");
      await closeAll();

      expect(vectorFiles()).toEqual(before);
      expect(fs.readFileSync(path.join(indexPath, "codebase.db")).equals(garbage)).toBe(true);
      expect(storedKeys()).toEqual(keys);
    });

    it("leaves a broken vector index for the rebuild it names", async () => {
      await indexProject();
      const publication = inspectVectorPublication(storePath);
      const content = fs.readFileSync(publication.vectorsPath);
      content[Math.floor(content.length / 2)] ^= 0xff;
      fs.writeFileSync(publication.vectorsPath, content);
      const garbage = corruptDatabase();
      const before = vectorFiles();

      const result = await createIndexer().repairVectorStore();
      expect(result.outcome).toBe("unsupported");
      expect(result.broken).toMatchObject({ artifact: "vectors", reason: "fingerprint-mismatch" });
      expect(result.message).toContain("Nothing was changed");
      // An ordinary run stops at the vector index before it reaches the database, so it is not named.
      expect(result.message).toContain(`Rebuild the store, which re-embeds every file: \`ocbi index --force --host opencode --project ${tempDir}\``);
      expect(result.message).not.toContain("Run index_codebase normally");
      await closeAll();

      expect(vectorFiles()).toEqual(before);
      expect(fs.readFileSync(path.join(indexPath, "codebase.db")).equals(garbage)).toBe(true);

      await expect(createIndexer().index()).rejects.toBeInstanceOf(IndexIntegrityError);
      await closeAll();
      expect(vectorFiles()).toEqual(before);
      // The rebuild it names replaces both.
      expect((await createIndexer().forceIndex()).failedChunks).toBe(0);
      await closeAll();
      const status = await createIndexer().getStatus();
      expect(status.indexed).toBe(true);
      expect(status.readIssues ?? []).toEqual([]);
    });

    it("says so when a broken vector index has no database to rebuild from", async () => {
      await indexProject();
      fs.rmSync(getVectorPointerPath(storePath));
      const databasePath = path.join(indexPath, "codebase.db");
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${databasePath}${suffix}`, { force: true });
      const before = vectorFiles();

      const result = await createIndexer().repairVectorStore();
      expect(result.outcome).toBe("unsupported");
      expect(result.message).toContain("no index database");
      expect(result.message).toContain("index --force");
      await closeAll();
      expect(vectorFiles()).toEqual(before);
      expect(fs.existsSync(databasePath)).toBe(false);
    });
  });

  describe("a repair that has to name a full rebuild", () => {
    function breakBeyondRepair(index: string): void {
      const publication = inspectVectorPublication(path.join(index, "vectors"));
      fs.truncateSync(publication.vectorsPath, 10);
      for (const suffix of ["", "-shm", "-wal"]) fs.rmSync(path.join(index, `codebase.db${suffix}`), { force: true });
    }

    it("names a forced rebuild the project's policy lets through", async () => {
      await indexProject();
      breakBeyondRepair(indexPath);

      const allowed = await createIndexer().repairVectorStore();
      expect(allowed.outcome).toBe("unsupported");
      expect(allowed.message).toContain(`\`ocbi index --force --host opencode --project ${tempDir}\``);
      await closeAll();

      // Where forced rebuilds are refused, the bare command would be too.
      const refusing = await createIndexer({ indexing: { watchFiles: false, retries: 0, retryDelayMs: 1, allowForceRebuild: false } })
        .repairVectorStore();
      expect(refusing.outcome).toBe("unsupported");
      expect(refusing.message).toContain(`\`ocbi index --force --allow-shared-rebuild --host opencode --project ${tempDir}\``);
    });

    /** Runs with HOME in a scratch directory and one project indexed into the global store there. */
    async function withGlobalStore(run: (globalIndex: string) => Promise<void>): Promise<void> {
      const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vector-integrity-home-")));
      vi.stubEnv("HOME", tempHome);
      try {
        expect((await createIndexer({ scope: "global" }).index()).failedChunks).toBe(0);
        await closeAll();
        await run(path.join(tempHome, ".opencode", "global-index"));
        await closeAll();
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(tempHome, { recursive: true, force: true });
      }
    }

    /** A clear this project started and an index run can replay, left by a process that died. */
    function leaveInterruptedGlobalClear(globalIndex: string, embeddingModel = "mock-8d"): () => string[] {
      const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      fs.mkdirSync(path.join(globalIndex, "indexing.lock"));
      fs.writeFileSync(path.join(globalIndex, "indexing.lock", "owner.json"), JSON.stringify({
        pid: dead.pid,
        hostname: os.hostname(),
        startedAt: new Date().toISOString(),
        operation: "clear",
        token: "22222222-2222-4222-8222-222222222222",
        recoveryProtocolVersion: 1,
        projectRoot: tempDir,
        scopedRoots: [tempDir],
        clearRecovery: {
          phase: "clearing",
          embeddingProvider: "custom",
          embeddingModel,
          embeddingDimensions: DIMENSIONS,
          embeddingStrategyVersion: "2",
          compatibilityDecision: "compatible",
        },
      }));
      return () => fs.readdirSync(globalIndex).filter((name) => name.startsWith("indexing.lock.recovery."));
    }

    it("leaves an interrupted clear of a global store whose vectors load to the index run, which finishes it", async () => {
      await withGlobalStore(async (globalIndex) => {
        const markers = leaveInterruptedGlobalClear(globalIndex);
        const result = await createIndexer({ scope: "global" }).repairVectorStore();
        expect(result.outcome).toBe("unsupported");
        expect(result.message).toContain(`The next index run finishes it and indexes the project again: \`ocbi index --host opencode --project ${tempDir}\``);
        await closeAll();
        expect(markers()).toHaveLength(1);

        expect((await createIndexer({ scope: "global" }).index()).failedChunks).toBe(0);
        await closeAll();
        expect(markers()).toEqual([]);
        expect((await createIndexer({ scope: "global" }).getStatus()).indexed).toBe(true);
      });
    });

    it("does not send a global store with an interrupted clear and a broken vector index to an index run", async () => {
      await withGlobalStore(async (globalIndex) => {
        const markers = leaveInterruptedGlobalClear(globalIndex);
        fs.truncateSync(inspectVectorPublication(path.join(globalIndex, "vectors")).vectorsPath, 10);

        const result = await createIndexer({ scope: "global" }).repairVectorStore();
        expect(result.outcome).toBe("unsupported");
        expect(result.message).toContain("Nothing was changed");
        expect(result.message).toContain("an index run stops at it before it reaches the clear");
        expect(result.message).toContain(`Remove or restore the store ${globalIndex} by hand`);
        expect(result.message).toContain("Restoring the vector index alone leaves the clear pending for the next index run");
        expect(result.message).not.toContain("ocbi index");
        await closeAll();
        // The index run it does not name stops at the vector index and leaves the clear pending.
        await expect(createIndexer({ scope: "global" }).index()).rejects.toBeInstanceOf(IndexIntegrityError);
        await closeAll();
        expect(markers()).toHaveLength(1);
      });
    });

    it("names the broken vector index of a global store before a clear that another configuration started", async () => {
      await withGlobalStore(async (globalIndex) => {
        const markers = leaveInterruptedGlobalClear(globalIndex, "another-model");
        fs.truncateSync(inspectVectorPublication(path.join(globalIndex, "vectors")).vectorsPath, 10);

        const result = await createIndexer({ scope: "global" }).repairVectorStore();
        expect(result.outcome).toBe("unsupported");
        expect(result.message).toContain("Nothing was changed");
        const restore = result.message?.indexOf(`Remove or restore the store ${globalIndex} by hand`) ?? -1;
        const lease = result.message?.indexOf("does not match the originating lease") ?? -1;
        expect(restore).toBeGreaterThan(-1);
        expect(lease).toBeGreaterThan(restore);
        expect(result.message).toContain("Restoring the vector index alone leaves the clear pending, and an index run does not finish it then either");
        expect(result.message).toContain(`ocbi unlock --host opencode --project ${tempDir}`);
        expect(result.message).not.toContain("ocbi index");
        await closeAll();

        // Neither configuration gets an index run past the vector index.
        await expect(createIndexer({ scope: "global" }).index()).rejects.toBeInstanceOf(IndexIntegrityError);
        await closeAll();
        const originating = createIndexer({ scope: "global", customProvider: { baseUrl: "http://localhost:11434/v1", model: "another-model", dimensions: DIMENSIONS } });
        await expect(originating.index()).rejects.toBeInstanceOf(IndexIntegrityError);
        await closeAll();
        expect(markers()).toHaveLength(1);
      });
    });

    it("does not send a global store to a forced rebuild, which stops at its broken vector index", async () => {
      await withGlobalStore(async (globalIndex) => {
        breakBeyondRepair(globalIndex);

        const result = await createIndexer({ scope: "global" }).repairVectorStore();
        expect(result.outcome).toBe("unsupported");
        expect(result.message).toContain("shared by every project in global scope");
        expect(result.message).toContain(`Remove or restore the store ${globalIndex} by hand`);
        expect(result.message).not.toContain("ocbi index");
        await closeAll();
        // The forced rebuild it does not name is refused for the broken vector index.
        await expect(createIndexer({ scope: "global" }).forceIndex()).rejects.toBeInstanceOf(IndexIntegrityError);
      });
    });
  });

  it("does not call a pointer written by a later release broken, and does not repair over it", async () => {
    await indexProject();
    const pointerPath = getVectorPointerPath(storePath);
    const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf-8")) as Record<string, unknown>;
    const later = JSON.stringify({ ...pointer, version: 2, layout: "something newer" });
    fs.writeFileSync(pointerPath, later);

    const status = await createIndexer().getStatus();
    expect(status.indexed).toBe(false);
    const issue = status.readIssues?.find((entry) => entry.component === "vectors");
    expect(issue?.blocking).toBe(true);
    expect(issue?.integrity).toBeUndefined();
    expect(status.warning).toContain("this release reads version 1");
    expect(readVectorIntegrityRecord(storePath)).toBeNull();
    await closeAll();

    await expect(createIndexer().repairVectorStore()).rejects.toThrow(/this release reads version 1/);
    await closeAll();
    await expect(createIndexer().index()).rejects.toThrow(/this release reads version 1/);
    await closeAll();
    await expect(createIndexer().forceIndex()).rejects.toThrow(/this release reads version 1/);
    await closeAll();
    await expect(createIndexer().clearIndex()).rejects.toThrow(/this release reads version 1/);
    expect(fs.readFileSync(pointerPath, "utf-8")).toBe(later);
    expect(fs.existsSync(path.join(getVectorGenerationsPath(storePath), String(pointer.generation), "vectors"))).toBe(true);
  });

  it("has nothing to repair in a structural index", async () => {
    const result = await createIndexer({ indexing: { mode: "structural", watchFiles: false } }).repairVectorStore();
    expect(result.outcome).toBe("unsupported");
    expect(result.message).toContain("no vector index");
  });

  describe("the other writers of the vector files", () => {
    it("publishes a rebuild that drops chunks as a new generation and keeps the previous one", async () => {
      const { keys } = await indexProject();
      const before = inspectVectorPublication(storePath);
      fs.rmSync(path.join(tempDir, "src", "gamma.ts"));

      const health = await createIndexer().healthCheck();
      expect(health.removed).toBeGreaterThan(0);
      await closeAll();

      const after = inspectVectorPublication(storePath);
      expect(after.layout).toBe("generation");
      expect(after.identity).not.toBe(before.identity);
      // Whatever the run saved, the pointer's publication and the one before it are on disk, and nothing else.
      const pointer = JSON.parse(fs.readFileSync(getVectorPointerPath(storePath), "utf-8")) as { generation: string; previousGeneration: string };
      expect(fs.readdirSync(getVectorGenerationsPath(storePath)).filter((name) => !name.startsWith(".")).sort()).toEqual([pointer.generation, pointer.previousGeneration].sort());
      const remaining = storedKeys();
      expect(remaining.length).toBeLessThan(keys.length);
      expect(remaining.every((key) => keys.includes(key))).toBe(true);
    });

    it("keeps the published index when that rebuild fails before it is published", async () => {
      const { keys } = await indexProject();
      const before = inspectVectorPublication(storePath);
      fs.rmSync(path.join(tempDir, "src", "gamma.ts"));

      const saveSpy = vi.spyOn(VectorStore.prototype, "save").mockImplementation(() => {
        throw new Error("disk full");
      });
      try {
        await expect(createIndexer().healthCheck()).rejects.toThrow("disk full");
      } finally {
        saveSpy.mockRestore();
      }
      await closeAll();

      expect(inspectVectorPublication(storePath).identity).toBe(before.identity);
      expect(storedKeys()).toEqual(keys);
      expect(readVectorIntegrityRecord(storePath)).toBeNull();
    });

    it("publishes an empty vector index when the index is cleared, with the cleared one as the previous publication", async () => {
      await indexProject();
      await createIndexer().index();
      await closeAll();
      const before = inspectVectorPublication(storePath);
      fs.writeFileSync(getVectorIntegrityRecordPath(storePath), "{}");

      await createIndexer().clearIndex();
      await closeAll();

      const cleared = inspectVectorPublication(storePath);
      expect(cleared.layout).toBe("generation");
      expect(cleared.vectorCount).toBe(0);
      const pointer = JSON.parse(fs.readFileSync(getVectorPointerPath(storePath), "utf-8")) as { previousGeneration?: string };
      expect(pointer.previousGeneration).toBe(before.generation);
      expect(fs.readdirSync(getVectorGenerationsPath(storePath)).filter((name) => !name.startsWith(".")).sort())
        .toEqual([cleared.generation, before.generation].sort());
      expect(storedKeys()).toEqual([]);
      expect(fs.existsSync(storePath)).toBe(false);
      expect(fs.existsSync(getVectorIntegrityRecordPath(storePath))).toBe(false);
    });

    it.each(["clearIndex", "forceIndex"] as const)("keeps the published vector index when %s cannot publish its replacement", async (operation) => {
      const { keys } = await indexProject();
      const before = inspectVectorPublication(storePath);
      const pointer = fs.readFileSync(getVectorPointerPath(storePath), "utf-8");
      const reader = createIndexer();
      expect((await reader.getStatus()).indexed).toBe(true);

      // No new generation can be staged.
      const generations = getVectorGenerationsPath(storePath);
      fs.chmodSync(generations, 0o555);
      try {
        await expect(createIndexer()[operation]()).rejects.toThrow();
      } finally {
        fs.chmodSync(generations, 0o755);
      }

      expect(fs.readFileSync(getVectorPointerPath(storePath), "utf-8")).toBe(pointer);
      expect(inspectVectorPublication(storePath).generation).toBe(before.generation);
      expect(storedKeys()).toEqual(keys);
      // The catalog the vectors belong to is still there, and so is a reader's view of both.
      const database = openDatabase();
      expect(database.getAllBranches().flatMap((branch) => database.getBranchChunkIds(branch)).sort()).toEqual(keys);
      const status = await reader.getStatus();
      expect(status.indexed).toBe(true);
      expect(status.readIssues ?? []).toEqual([]);
      expect((await createIndexer().getStatus()).indexed).toBe(true);
    });
    describe("a clear that stopped before it finished", () => {
      let keys: string[];
      let pointer: string;

      function recoveryMarkers(): string[] {
        return fs.readdirSync(indexPath).filter((name) => name.startsWith("indexing.lock.recovery."));
      }

      beforeEach(async () => {
        ({ keys } = await indexProject());
        pointer = fs.readFileSync(getVectorPointerPath(storePath), "utf-8");
        // The lease of a process that died while it was clearing, before it replaced anything.
        const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
        expect(dead.status).toBe(0);
        const lockPath = path.join(indexPath, "indexing.lock");
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
          pid: dead.pid,
          hostname: os.hostname(),
          startedAt: new Date().toISOString(),
          operation: "clear",
          token: "11111111-1111-4111-8111-111111111111",
          recoveryProtocolVersion: 1,
          clearRecovery: {
            phase: "clearing",
            embeddingProvider: "custom",
            embeddingModel: "mock-8d",
            embeddingDimensions: DIMENSIONS,
            embeddingStrategyVersion: "2",
            compatibilityDecision: "compatible",
          },
        }));
      });

      it("is not finished by a repair, which leaves the store and the interrupted lease as they are", async () => {
        const result = await createIndexer().repairVectorStore();
        expect(result.outcome).toBe("unsupported");
        expect(result.message).toContain("stopped while it was clearing the index");
        expect(result.message).toContain("Nothing was changed");
        expect(result.message).toContain(`ocbi index --host opencode --project ${tempDir}`);
        await closeAll();

        expect(fs.readFileSync(getVectorPointerPath(storePath), "utf-8")).toBe(pointer);
        expect(storedKeys()).toEqual(keys);
        const database = openDatabase();
        expect(database.getAllBranches().flatMap((branch) => database.getBranchChunkIds(branch)).sort()).toEqual(keys);
        // The clear is still there for the index run that finishes it.
        expect(recoveryMarkers()).toHaveLength(1);
        expect((await createIndexer().repairVectorStore()).outcome).toBe("unsupported");
        expect(recoveryMarkers()).toHaveLength(1);
      });

      it("names the marker to inspect when no index run finishes the clear either", async () => {
        // A forced rebuild of a release before clears recorded their state, stopped in its clearing phase.
        const ownerPath = path.join(indexPath, "indexing.lock", "owner.json");
        const owner = JSON.parse(fs.readFileSync(ownerPath, "utf-8")) as Record<string, unknown>;
        delete owner.clearRecovery;
        delete owner.recoveryProtocolVersion;
        fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, operation: "force-index" }));
        fs.writeFileSync(path.join(indexPath, "force-index-phase"), "clearing");

        const result = await createIndexer().repairVectorStore();
        expect(result.outcome).toBe("unsupported");
        expect(result.message).toContain("Nothing was changed");
        expect(result.message).toContain("An index run does not finish it either");
        expect(result.message).toContain("retained for manual inspection");
        expect(result.message).toContain(`ocbi unlock --host opencode --project ${tempDir}`);
        expect(result.message).not.toContain("ocbi index");
        await closeAll();

        // The index run it does not send the user to refuses for the same reason.
        const refused = await createIndexer().index().then(() => null, (error: unknown) => error);
        expect(refused).toBeInstanceOf(Error);
        expect(result.message).toContain((refused as Error).message);
        await closeAll();
        expect(fs.readFileSync(getVectorPointerPath(storePath), "utf-8")).toBe(pointer);
        expect(storedKeys()).toEqual(keys);
        expect(recoveryMarkers()).toHaveLength(1);
      });

      it("is finished by the next index run, which empties the vector index by publishing over it", async () => {
        const cleared = inspectVectorPublication(storePath).generation;
        const save = VectorStore.prototype.save;
        const publications: Array<{ vectorCount: number; previousGeneration?: string; clearedOnDisk: boolean }> = [];
        const saveSpy = vi.spyOn(VectorStore.prototype, "save").mockImplementation(function (this: VectorStore): void {
          save.call(this);
          const published = JSON.parse(fs.readFileSync(getVectorPointerPath(storePath), "utf-8")) as { vectorCount: number; previousGeneration?: string };
          publications.push({
            vectorCount: published.vectorCount,
            previousGeneration: published.previousGeneration,
            clearedOnDisk: fs.existsSync(path.join(getVectorGenerationsPath(storePath), cleared ?? "", "vectors")),
          });
        });
        try {
          const stats = await createIndexer().index();
          expect(stats.failedChunks).toBe(0);
        } finally {
          saveSpy.mockRestore();
        }
        await closeAll();

        // The clear replaced the publication with an empty one, and kept what it cleared until the next save.
        expect(publications[0]).toEqual({ vectorCount: 0, previousGeneration: cleared, clearedOnDisk: true });
        expect(recoveryMarkers()).toEqual([]);
        expect(storedKeys()).toEqual(keys);
        const status = await createIndexer().getStatus();
        expect(status.indexed).toBe(true);
        expect(status.readIssues ?? []).toEqual([]);
      });

      it("is finished by the next index run on a project store even when the vector index is broken as well", async () => {
        fs.truncateSync(inspectVectorPublication(storePath).vectorsPath, 10);

        const result = await createIndexer().repairVectorStore();
        expect(result.outcome).toBe("unsupported");
        expect(result.message).toContain(`The next index run finishes it and indexes the project again: \`ocbi index --host opencode --project ${tempDir}\``);
        await closeAll();
        expect(recoveryMarkers()).toHaveLength(1);

        // The run it names clears the project store before it loads the vector index.
        expect((await createIndexer().index()).failedChunks).toBe(0);
        await closeAll();
        expect(recoveryMarkers()).toEqual([]);
        expect(storedKeys()).toEqual(keys);
        const status = await createIndexer().getStatus();
        expect(status.indexed).toBe(true);
        expect(status.readIssues ?? []).toEqual([]);
      });

      it("is not finished over a publication that a later release wrote", async () => {
        const pointerPath = getVectorPointerPath(storePath);
        const later = JSON.stringify({ ...JSON.parse(pointer) as Record<string, unknown>, version: 2, layout: "something newer" });
        fs.writeFileSync(pointerPath, later);
        const generation = path.join(getVectorGenerationsPath(storePath), (JSON.parse(pointer) as { generation: string }).generation);
        const files = (): string[] => fs.readdirSync(generation).sort();
        const before = files();

        await expect(createIndexer().index()).rejects.toThrow(/this release reads version 1\. Use the release that wrote it/);
        await closeAll();
        await expect(createIndexer().forceIndex()).rejects.toThrow(/Use the release that wrote it/);
        await closeAll();

        expect(fs.readFileSync(pointerPath, "utf-8")).toBe(later);
        expect(fs.readdirSync(getVectorGenerationsPath(storePath))).toEqual([path.basename(generation)]);
        expect(files()).toEqual(before);
        // The clear stays pending for the release that can read the store.
        expect(recoveryMarkers()).toHaveLength(1);
        const database = openDatabase();
        expect(database.getAllBranches().flatMap((branch) => database.getBranchChunkIds(branch)).sort()).toEqual(keys);
        database.close();
      });

      it("keeps the store whole when that run cannot publish the empty index", async () => {
        const generations = getVectorGenerationsPath(storePath);
        fs.chmodSync(generations, 0o555);
        try {
          await expect(createIndexer().index()).rejects.toThrow();
        } finally {
          fs.chmodSync(generations, 0o755);
        }
        await closeAll();

        expect(fs.readFileSync(getVectorPointerPath(storePath), "utf-8")).toBe(pointer);
        expect(storedKeys()).toEqual(keys);
        const database = openDatabase();
        expect(database.getAllBranches().flatMap((branch) => database.getBranchChunkIds(branch)).sort()).toEqual(keys);
        database.close();
        databases = [];
        expect(recoveryMarkers()).toHaveLength(1);

        // Once it can publish, the same run finishes the clear.
        expect((await createIndexer().index()).failedChunks).toBe(0);
        await closeAll();
        expect(recoveryMarkers()).toEqual([]);
        expect(storedKeys()).toEqual(keys);
      });
    });
  });
});
