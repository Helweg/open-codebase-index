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

      // A later process has only the record. A file it could not even open still gets the answer.
      resetKnownVectorIntegrityFailuresForTests();
      const identity = inspectVectorPublication(storePath).identity;
      fs.chmodSync(storePath, 0o000);
      try {
        expect(inspectVectorPublication(storePath).identity).toBe(identity);
        const status = await createIndexer().getStatus();
        expect(status.readIssues?.[0]?.integrity?.reason).toBe("trailer-missing");
        expect(readVectorIntegrityRecord(storePath)?.detectedAt).toBe(record?.detectedAt);
      } finally {
        fs.chmodSync(storePath, 0o644);
      }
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
    expect(fs.readFileSync(pointerPath, "utf-8")).toBe(later);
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
      expect(fs.readdirSync(getVectorGenerationsPath(storePath)).sort()).toEqual([pointer.generation, pointer.previousGeneration].sort());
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

    it("removes every vector artifact when the index is cleared", async () => {
      await indexProject();
      await createIndexer().index();
      await closeAll();
      fs.writeFileSync(getVectorIntegrityRecordPath(storePath), "{}");

      await createIndexer().clearIndex();
      await closeAll();

      // A clear publishes an empty vector index and keeps nothing of the cleared one.
      const cleared = inspectVectorPublication(storePath);
      expect(cleared.layout).toBe("generation");
      expect(cleared.vectorCount).toBe(0);
      expect(fs.readdirSync(getVectorGenerationsPath(storePath))).toEqual([cleared.generation]);
      expect(storedKeys()).toEqual([]);
      expect(fs.existsSync(storePath)).toBe(false);
      expect(fs.existsSync(getVectorIntegrityRecordPath(storePath))).toBe(false);
    });
  });
});
