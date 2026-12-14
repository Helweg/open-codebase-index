import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearVectorIntegrityFailure,
  getKnownVectorIntegrityFailure,
  getVectorGenerationsPath,
  getVectorIntegrityRecordPath,
  getVectorPointerPath,
  getVectorStoreArtifactPaths,
  inspectVectorPublication,
  readVectorIntegrityRecord,
  recordVectorIntegrityFailure,
  resetKnownVectorIntegrityFailuresForTests,
} from "../src/indexer/vector-publication.js";
import { VectorIntegrityError, VectorStore } from "../src/native/index.js";

const DIMENSIONS = 4;

function vector(seed: number): number[] {
  return [seed, seed + 1, seed + 2, seed + 3];
}

function addChunk(store: VectorStore, id: string, seed: number): void {
  store.add(id, vector(seed), {
    filePath: `src/${id}.ts`,
    startLine: 1,
    endLine: 2,
    chunkType: "function",
    name: id,
    language: "typescript",
    hash: `hash-${id}`,
  });
}

describe("vector publication", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vector-publication-"));
    storePath = path.join(tempDir, "vectors");
    resetKnownVectorIntegrityFailuresForTests();
  });

  afterEach(() => {
    resetKnownVectorIntegrityFailuresForTests();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("inspection", () => {
    it("reports an absent store", () => {
      const publication = inspectVectorPublication(storePath);
      expect(publication.layout).toBe("absent");
      expect(publication.identity).toBe("absent");
      expect(publication.vectorsPath).toBe(storePath);
      expect(publication.metadataPath).toBe(`${storePath}.meta.json`);
    });

    it("names a legacy pair by its files, and changes when either is replaced", () => {
      fs.writeFileSync(storePath, "vectors");
      fs.writeFileSync(`${storePath}.meta.json`, "{}");
      const first = inspectVectorPublication(storePath);
      expect(first.layout).toBe("legacy");
      expect(inspectVectorPublication(storePath).identity).toBe(first.identity);

      fs.writeFileSync(storePath, "longer vectors");
      const second = inspectVectorPublication(storePath);
      expect(second.identity).not.toBe(first.identity);

      fs.writeFileSync(`${storePath}.meta.json`, "{\"a\":1}");
      expect(inspectVectorPublication(storePath).identity).not.toBe(second.identity);
    });

    it("treats a lone legacy file as a legacy publication", () => {
      fs.writeFileSync(storePath, "vectors");
      expect(inspectVectorPublication(storePath).layout).toBe("legacy");
    });

    it("reads the generation a pointer names and lets it outrank a legacy pair", () => {
      fs.writeFileSync(storePath, "vectors");
      fs.writeFileSync(`${storePath}.meta.json`, "{}");
      fs.writeFileSync(getVectorPointerPath(storePath), JSON.stringify({
        generation: "g-1",
        vectorFingerprint: "00ff",
        vectorCount: 7,
      }));
      const publication = inspectVectorPublication(storePath);
      expect(publication.layout).toBe("generation");
      expect(publication.generation).toBe("g-1");
      // Neither file of the generation exists here.
      expect(publication.identity).toMatch(/^generation:g-1:[0-9a-f]{32}:-:-$/);
      expect(publication.vectorCount).toBe(7);
      expect(publication.vectorsPath).toBe(path.join(getVectorGenerationsPath(storePath), "g-1", "vectors"));
      expect(publication.metadataPath).toBe(path.join(getVectorGenerationsPath(storePath), "g-1", "vectors.meta.json"));
    });

    it("gives a pointer whose content changed another identity, whatever it still names", () => {
      const pointer = { generation: "g-1", vectorFingerprint: "00ff", metadataBinding: "aa", vectorCount: 7 };
      fs.writeFileSync(getVectorPointerPath(storePath), JSON.stringify(pointer));
      const original = inspectVectorPublication(storePath).identity;
      fs.writeFileSync(getVectorPointerPath(storePath), JSON.stringify({ ...pointer, metadataBinding: "bb" }));
      const edited = inspectVectorPublication(storePath);
      expect(edited.generation).toBe("g-1");
      expect(edited.identity).not.toBe(original);
      fs.writeFileSync(getVectorPointerPath(storePath), JSON.stringify(pointer));
      expect(inspectVectorPublication(storePath).identity).toBe(original);
    });

    it("gives a generation file replaced under the same name, size and time another identity", () => {
      const directory = path.join(getVectorGenerationsPath(storePath), "g-1");
      fs.mkdirSync(directory, { recursive: true });
      const vectorsPath = path.join(directory, "vectors");
      fs.writeFileSync(vectorsPath, "one publication");
      fs.writeFileSync(path.join(directory, "vectors.meta.json"), "{}");
      fs.writeFileSync(getVectorPointerPath(storePath), JSON.stringify({ generation: "g-1" }));
      const { mtime, atime } = fs.statSync(vectorsPath);
      const original = inspectVectorPublication(storePath).identity;

      fs.writeFileSync(`${vectorsPath}.new`, "two publication");
      fs.renameSync(`${vectorsPath}.new`, vectorsPath);
      fs.utimesSync(vectorsPath, atime, mtime);
      expect(fs.statSync(vectorsPath).size).toBe("one publication".length);
      expect(inspectVectorPublication(storePath).identity).not.toBe(original);
    });

    it("keeps a store that published a pointer and lost it in the generation layout", () => {
      const generations = getVectorGenerationsPath(storePath);
      // What a first save leaves when it stops before publishing: a generation being written, or one still holding its pointer.
      fs.mkdirSync(path.join(generations, ".staging-g-0"), { recursive: true });
      fs.mkdirSync(path.join(generations, "g-1"));
      fs.writeFileSync(path.join(generations, "g-1", "pointer.pending"), JSON.stringify({ generation: "g-1" }));
      expect(inspectVectorPublication(storePath).layout).toBe("absent");
      fs.writeFileSync(storePath, "vectors");
      fs.writeFileSync(`${storePath}.meta.json`, "{}");
      expect(inspectVectorPublication(storePath).layout).toBe("legacy");

      // Publishing is the rename of that pointer, and nothing else records it.
      fs.renameSync(path.join(generations, "g-1", "pointer.pending"), getVectorPointerPath(storePath));
      expect(inspectVectorPublication(storePath).identity.startsWith("generation:g-1:")).toBe(true);

      fs.rmSync(getVectorPointerPath(storePath));
      const lost = inspectVectorPublication(storePath);
      expect(lost.layout).toBe("generation");
      expect(lost.generation).toBeUndefined();
      expect(lost.identity.startsWith("pointer-missing:")).toBe(true);
      expect(lost.vectorsPath).toBe(getVectorPointerPath(storePath));
      expect(inspectVectorPublication(storePath).identity).toBe(lost.identity);

      // A later save that stopped before publishing does not hide the loss.
      fs.mkdirSync(path.join(generations, "g-2"));
      fs.writeFileSync(path.join(generations, "g-2", "pointer.pending"), "{}");
      expect(inspectVectorPublication(storePath).layout).toBe("generation");

      fs.writeFileSync(getVectorPointerPath(storePath), JSON.stringify({ generation: "g-1" }));
      expect(inspectVectorPublication(storePath).identity.startsWith("generation:g-1:")).toBe(true);
    });

    it.skipIf(process.getuid?.() === 0)("does not take generations it cannot read for a store without a publication", () => {
      const generations = getVectorGenerationsPath(storePath);
      fs.mkdirSync(path.join(generations, "g-1"), { recursive: true });
      expect(inspectVectorPublication(storePath).identity.startsWith("pointer-missing:")).toBe(true);

      // Not listable: whether a generation was published is not known, and that is not "absent".
      fs.chmodSync(generations, 0o311);
      try {
        const unreadable = inspectVectorPublication(storePath);
        expect(unreadable.layout).toBe("generation");
        expect(unreadable.identity.startsWith("generations-unreadable:")).toBe(true);
        expect(unreadable.generation).toBeUndefined();
      } finally {
        fs.chmodSync(generations, 0o755);
      }

      // Listable, but a generation that does not say whether it still holds its pointer.
      fs.chmodSync(path.join(generations, "g-1"), 0o000);
      try {
        expect(inspectVectorPublication(storePath).identity.startsWith("generations-unreadable:")).toBe(true);
      } finally {
        fs.chmodSync(path.join(generations, "g-1"), 0o755);
      }
      expect(inspectVectorPublication(storePath).identity.startsWith("pointer-missing:")).toBe(true);
    });

    it("names a pointer that does not parse, or names a generation outside its directory, by the pointer file", () => {
      for (const content of ["{ not json", "[]", JSON.stringify({ generation: "../escape" }), JSON.stringify({ generation: 3 })]) {
        fs.writeFileSync(getVectorPointerPath(storePath), content);
        const publication = inspectVectorPublication(storePath);
        expect(publication.layout).toBe("generation");
        expect(publication.generation).toBeUndefined();
        expect(publication.identity.startsWith("pointer-unparseable:")).toBe(true);
        expect(publication.vectorsPath).toBe(getVectorPointerPath(storePath));
      }
    });

    it("lists every path a store can occupy", () => {
      expect(getVectorStoreArtifactPaths(storePath)).toEqual([
        storePath,
        `${storePath}.meta.json`,
        `${storePath}.pointer.json`,
        `${storePath}.generations`,
        `${storePath}.integrity.json`,
      ]);
    });
  });

  describe("known failures", () => {
    const failure = { artifact: "vectors", reason: "trailer-missing", path: "/store/vectors", detail: "no trailer" };

    it("remembers a failure for the publication it was found in, across processes", () => {
      fs.writeFileSync(storePath, "interrupted");
      const publication = inspectVectorPublication(storePath);
      expect(getKnownVectorIntegrityFailure(storePath)).toBeNull();

      const record = recordVectorIntegrityFailure(storePath, publication, failure, new Date("2026-01-02T03:04:05Z"));
      expect(record).toMatchObject({ ...failure, identity: publication.identity, detectedAt: "2026-01-02T03:04:05.000Z" });
      expect(getKnownVectorIntegrityFailure(storePath)).toEqual(record);

      // Another process has only the record file.
      resetKnownVectorIntegrityFailuresForTests();
      expect(getKnownVectorIntegrityFailure(storePath)).toEqual(record);
      expect(readVectorIntegrityRecord(storePath)).toEqual(record);
    });

    it("keeps the first record of a publication", () => {
      fs.writeFileSync(storePath, "interrupted");
      const publication = inspectVectorPublication(storePath);
      const first = recordVectorIntegrityFailure(storePath, publication, failure, new Date("2026-01-02T03:04:05Z"));
      const again = recordVectorIntegrityFailure(storePath, publication, { ...failure, detail: "later" }, new Date("2026-02-02T03:04:05Z"));
      expect(again).toEqual(first);
      expect(fs.readdirSync(tempDir).filter((name) => name.includes(".tmp."))).toEqual([]);
    });

    it("forgets a failure once the publication is replaced", () => {
      fs.writeFileSync(storePath, "interrupted");
      recordVectorIntegrityFailure(storePath, inspectVectorPublication(storePath), failure);
      fs.writeFileSync(storePath, "a repaired, different file");
      expect(getKnownVectorIntegrityFailure(storePath)).toBeNull();
      resetKnownVectorIntegrityFailuresForTests();
      expect(getKnownVectorIntegrityFailure(storePath)).toBeNull();
      // The stale record stays readable for diagnosis until the store loads again.
      expect(readVectorIntegrityRecord(storePath)?.reason).toBe("trailer-missing");
    });

    it("drops the record when asked", () => {
      fs.writeFileSync(storePath, "interrupted");
      recordVectorIntegrityFailure(storePath, inspectVectorPublication(storePath), failure);
      clearVectorIntegrityFailure(storePath);
      expect(getKnownVectorIntegrityFailure(storePath)).toBeNull();
      expect(fs.existsSync(getVectorIntegrityRecordPath(storePath))).toBe(false);
      clearVectorIntegrityFailure(storePath);
    });

    it("ignores a record it cannot parse or of another version", () => {
      fs.writeFileSync(storePath, "interrupted");
      const identity = inspectVectorPublication(storePath).identity;
      fs.writeFileSync(getVectorIntegrityRecordPath(storePath), "{ not json");
      expect(getKnownVectorIntegrityFailure(storePath)).toBeNull();
      fs.writeFileSync(getVectorIntegrityRecordPath(storePath), JSON.stringify({ ...failure, version: 99, identity, detectedAt: "now" }));
      expect(getKnownVectorIntegrityFailure(storePath)).toBeNull();
    });

    it("still remembers in the process when the record cannot be written", () => {
      const missingDirectoryStore = path.join(tempDir, "missing", "vectors");
      const publication = inspectVectorPublication(missingDirectoryStore);
      recordVectorIntegrityFailure(missingDirectoryStore, publication, failure);
      expect(getKnownVectorIntegrityFailure(missingDirectoryStore)?.reason).toBe("trailer-missing");
      resetKnownVectorIntegrityFailuresForTests();
      expect(getKnownVectorIntegrityFailure(missingDirectoryStore)).toBeNull();
    });
  });

  describe("agreement with the native store", () => {
    it("sees the generation the native store published, and a new identity after each save", () => {
      const store = new VectorStore(storePath, DIMENSIONS);
      addChunk(store, "a", 1);
      store.save();

      const first = inspectVectorPublication(storePath);
      expect(first.layout).toBe("generation");
      expect(first.vectorCount).toBe(1);
      expect(fs.existsSync(first.vectorsPath)).toBe(true);
      expect(fs.existsSync(first.metadataPath)).toBe(true);
      expect(first.pointerPath).toBe(getVectorPointerPath(storePath));
      expect(fs.existsSync(storePath)).toBe(false);

      addChunk(store, "b", 2);
      store.save();
      const second = inspectVectorPublication(storePath);
      expect(second.identity).not.toBe(first.identity);
      expect(second.vectorCount).toBe(2);
      // The previous generation stays until the next publication.
      expect(fs.existsSync(first.vectorsPath)).toBe(true);

      addChunk(store, "c", 3);
      store.save();
      expect(fs.existsSync(first.vectorsPath)).toBe(false);
      expect(fs.existsSync(second.vectorsPath)).toBe(true);
      expect(fs.readdirSync(getVectorGenerationsPath(storePath)).filter((name) => !name.startsWith("."))).toHaveLength(2);
    });

    it("reports a truncated generation as a typed failure naming the file", () => {
      const store = new VectorStore(storePath, DIMENSIONS);
      addChunk(store, "a", 1);
      store.save();
      const publication = inspectVectorPublication(storePath);
      fs.truncateSync(publication.vectorsPath, fs.statSync(publication.vectorsPath).size - 5);

      const reader = new VectorStore(storePath, DIMENSIONS);
      let caught: unknown;
      try {
        reader.load();
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(VectorIntegrityError);
      const failure = caught as VectorIntegrityError;
      expect(failure.artifact).toBe("vectors");
      expect(failure.reason).toBe("size-mismatch");
      expect(fs.realpathSync(failure.artifactPath)).toBe(fs.realpathSync(publication.vectorsPath));
    });

    it("clear removes every path the store occupied, reset removes none", () => {
      const store = new VectorStore(storePath, DIMENSIONS);
      addChunk(store, "a", 1);
      store.save();
      store.reset();
      expect(store.count()).toBe(0);
      expect(inspectVectorPublication(storePath).layout).toBe("generation");
      store.load();
      expect(store.count()).toBe(1);

      store.clear();
      expect(inspectVectorPublication(storePath).layout).toBe("absent");
      expect(fs.existsSync(getVectorGenerationsPath(storePath))).toBe(false);
    });
  });
});
