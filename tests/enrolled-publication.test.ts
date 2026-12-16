import type { SpawnSyncReturns } from "node:child_process";

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { enrolledFreshness, storableVector, validateEnrolledScope } from "../src/indexer/enrolled-evidence.js";
import { buildSymbolDefinitionLane } from "../src/indexer/index.js";
import { EnrolledPublicationError, EnrolledStore, evidenceDigest } from "../src/indexer/enrolled-store.js";
import { Database } from "../src/native/database.js";

const writer = fileURLToPath(new URL("./fixtures/enrolled-writer.ts", import.meta.url));
const A = "/fixture/a";
const B = "/fixture/b";
const mainA = "a:main";
const otherA = "a:other";
const mainB = "b:main";
let root: string;
let shared: string;
let sibling: string;
let attempt: string;
let newFile: string;
let backing: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "enrolled-publish-"));
  shared = path.join(root, "shared.ts");
  sibling = path.join(root, "sibling.ts");
  attempt = path.join(root, "attempt.ts");
  newFile = path.join(root, "added.ts");
  backing = path.join(root, "store");
  mkdirSync(backing, { mode: 0o700 });
  for (const [file, name] of [[shared, "sharedBeacon"], [sibling, "siblingBeacon"], [attempt, "retryBeacon"], [newFile, "addedBeacon"]]) {
    writeFileSync(file, `export function ${name}() { return "${name}"; }\n`);
  }
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(owner: string, catalog: string, files: string[], options: { fail?: string; incompatible?: boolean; stopAt?: string; vector?: number[] } = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", writer, JSON.stringify({ root: backing, owner, catalog, files, ...options })], {
    encoding: "utf8", timeout: 5000,
  });
}

function complete(proc: SpawnSyncReturns<string>): void {
  expect(proc.error, proc.stderr).toBeUndefined();
  expect(proc.status, proc.stderr).toBe(0);
}

function reopenScope(owner: string, branch: string) {
  const database = Database.openEnrolled(path.join(backing, "codebase.db"), true);
  try {
    return {
      membership: database.getBranchChunkIds(branch),
      scope: database.enrolledScope(owner, branch),
      metadata: database.getMetadata(`fixture.strategy.${branch}`),
      publication: database.enrolledState(),
    };
  } finally {
    database.close();
  }
}

async function search(branch: string, query: string) {
  return new EnrolledStore(backing, 3).read(async ({ database, store, invertedIndex }) => {
    const ids = database.getBranchChunkIds(branch);
    return {
      vector: store.searchScoped([0.25, 0.5, 0.75], 5, ids).map(({ id, metadata }) => [id, metadata.sourceText]),
      keyword: [...invertedIndex.searchScoped(query, 5, ids)],
    };
  });
}

function backingDigests() {
  return ["vectors", "vectors.meta.json", "inverted-index.json"].map((name) => evidenceDigest(readFileSync(path.join(backing, name))));
}

describe("enrolled writer using native storage", () => {
  it.each([
    ["reopen", "preserves indexed snippets on reopen, reports byte staleness and settles a proven empty branch"],
    ["source-fallback", "publishes exact over-cap source windows only with fallback enabled and preserves them on reindex"],
  ])("%s: %s", (scenario) => {
    const fixture = fileURLToPath(new URL("./fixtures/enrolled-indexer.ts", import.meta.url));
    complete(spawnSync(process.execPath, ["--import", "tsx", fixture, root, scenario], { encoding: "utf8", timeout: 20_000 }));
  });

  it("keeps independent attempts on one physical identifier and preserves sibling membership and backing", async () => {
    complete(write(B, mainB, [sibling, shared], { fail: "sharedBeacon" }));
    complete(write(A, mainA, [shared], { fail: "sharedBeacon" }));
    complete(write(A, otherA, [shared], { fail: "sharedBeacon" }));
    const originalB = reopenScope(B, mainB);
    const siblingSearch = await search(mainB, "siblingBeacon");
    const originalOther = reopenScope(A, otherA);
    const originalA = reopenScope(A, mainA);
    const sharedId = originalA.scope.attempts[0].chunkId;
    expect(originalB.scope.attempts.map(({ chunkId }) => chunkId)).toEqual([sharedId]);
    expect(originalOther.scope.attempts.map(({ chunkId }) => chunkId)).toEqual([sharedId]);
    expect(validateEnrolledScope(originalA.scope).failedBatches).toBe(1);

    const hashes = backingDigests();
    const refused = write(A, mainA, [shared], { incompatible: true });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("incompatible_sibling_attempt_slot");
    expect(refused.stdout).not.toContain("provider:");
    expect(backingDigests()).toEqual(hashes);
    expect(reopenScope(A, mainA)).toEqual(originalA);

    complete(write(A, mainA, [shared]));
    const resolved = reopenScope(A, mainA);
    expect(resolved.scope.attempts).toEqual([]);
    expect(resolved.membership).toEqual([sharedId]);
    expect(reopenScope(B, mainB).scope).toEqual(originalB.scope);
    expect(reopenScope(A, otherA).scope).toEqual(originalOther.scope);
    expect(await search(mainB, "siblingBeacon")).toEqual(siblingSearch);

    const adopted = write(B, mainB, [sibling, shared], { fail: "sharedBeacon" });
    complete(adopted);
    expect(adopted.stdout).not.toContain("provider:");
    const adoptedB = reopenScope(B, mainB);
    expect(adoptedB.scope.attempts).toEqual([]);
    expect(adoptedB.membership).toContain(sharedId);
    const sharedSearch = await search(mainB, "sharedBeacon");
    expect(sharedSearch.vector).toContainEqual([sharedId, expect.stringContaining("sharedBeacon")]);

    complete(write(A, mainA, []));
    expect(reopenScope(A, otherA).scope.attempts).toEqual(originalOther.scope.attempts);
    expect(reopenScope(B, mainB).scope).toEqual(adoptedB.scope);
    expect(await search(mainB, "sharedBeacon")).toEqual(sharedSearch);
    complete(write(A, otherA, []));
    expect(await search(mainB, "sharedBeacon")).toEqual(sharedSearch);
    expect(reopenScope(A, otherA).scope.attempts).toEqual([]);
    complete(write(B, mainB, [sibling]));
    expect(await search(mainB, "siblingBeacon")).toEqual(siblingSearch);
  });

  it.each(["fenced", "checkpoint", "vector_written", "keyword_written", "promoting", "promoted"])(
    "reopens only a verified observation after killing the writer at %s", async (phase) => {
      complete(write(B, mainB, [sibling]));
      complete(write(A, mainA, [shared, attempt], { fail: "retryBeacon" }));
      const originalA = reopenScope(A, mainA);
      const originalB = reopenScope(B, mainB);
      const originalSearch = await search(mainB, "siblingBeacon");
      const before = backingDigests();
      const { revision } = JSON.parse(originalA.publication.proof);
      let interruptedAttempt: string | undefined;
      const held = new EnrolledStore(backing, 3).read(async ({ database, store }) => {
        expect(store.count()).toBe(2);
        const killed = write(A, mainA, [newFile, shared, attempt], { stopAt: phase });
        expect(killed.signal, killed.stderr).toBe("SIGKILL");
        const events = killed.stdout.split("\n").filter((line) => line.startsWith("{"));
        expect(events).toHaveLength(1);
        const event = JSON.parse(events[0]);
        expect(event.phase).toBe(phase);
        interruptedAttempt = event.attempt;
        return { mixed: database.getBranchChunkIds(mainA), loaded: store.getAllKeys() };
      });
      const reason = phase === "promoted" ? "publication_changed_during_read"
        : phase === "fenced" || phase === "checkpoint" ? "unverified_publication_during_read" : "dirty_publication";
      const rejection = await held.catch((error: unknown) => error);
      expect(rejection).toMatchObject({ reason, revision, attempt: phase === "promoted" ? undefined : interruptedAttempt });
      const afterA = reopenScope(A, mainA);
      expect(reopenScope(B, mainB).scope).toEqual(originalB.scope);
      if (phase === "promoted") {
        expect(afterA.scope.attempts).toEqual([]);
        expect(afterA.membership).toHaveLength(3);
        expect(afterA.publication.fence).toBeFalsy();
        expect(await search(mainB, "siblingBeacon")).toEqual(originalSearch);
      } else {
        expect(afterA.scope).toEqual(originalA.scope);
        expect(afterA.membership).toEqual(originalA.membership);
        if (phase === "fenced" || phase === "checkpoint") {
          expect(backingDigests()).toEqual(before);
          expect(await search(mainB, "siblingBeacon")).toEqual(originalSearch);
          const recovered = write(A, mainA, [newFile, shared, attempt]);
          complete(recovered);
          expect(reopenScope(A, mainA).scope.attempts).toEqual([]);
          expect(await search(mainB, "siblingBeacon")).toEqual(originalSearch);
        } else {
          const interrupted = backingDigests();
          if (phase === "vector_written") {
            expect(interrupted[0]).not.toBe(before[0]);
            expect(interrupted.slice(1)).toEqual(before.slice(1));
          }
          await expect(search(mainB, "siblingBeacon")).rejects.toThrow("dirty_publication");
          const refused = write(A, mainA, [newFile, shared, attempt]);
          expect(refused.stderr).toContain("backing_proof_mismatch");
          expect(refused.stdout).not.toContain("provider:");
          expect(reopenScope(A, mainA)).toEqual(afterA);
          expect(backingDigests()).toEqual(interrupted);
        }
      }
    }, 15_000,
  );

  it.each([
    [[0, 0, 0], "finite provider zero"],
    [[1e-8, -1e-8, 0], "binary16 underflow"],
    [[2 ** -25 + 2 ** -51, 0, 0], "F32 rounds down to the binary16 midpoint"],
  ])("never stages or settles a vector the store cannot score: %j (%s)", async (vector) => {
    complete(write(B, mainB, [sibling]));
    const originalB = reopenScope(B, mainB);
    const originalSearch = await search(mainB, "siblingBeacon");
    const refused = write(A, mainA, [shared], { vector });
    complete(refused);
    expect(refused.stdout).toContain("provider:");
    const scope = reopenScope(A, mainA).scope;
    expect(scope.attempts).toHaveLength(1);
    const evidence = z.object({ reason: z.string(), failures: z.number(), payload: z.string() })
      .parse(JSON.parse(scope.attempts[0].evidence));
    expect(evidence.reason).toBe("unscorable_vector");
    const id = z.object({ row: z.object({ chunkId: z.string() }) }).parse(JSON.parse(evidence.payload)).row.chunkId;
    expect(reopenScope(A, mainA).membership).toEqual([]);
    const committed = await new EnrolledStore(backing, 3).read(({ store }) => ({
      metadata: store.getMetadata(id), count: store.count(),
    }));
    expect(committed).toEqual({ metadata: undefined, count: 1 });
    expect(await search(mainA, "sharedBeacon")).toEqual({ vector: [], keyword: [] });
    expect(validateEnrolledScope(scope).sealed).toBe(false);

    const repeated = write(A, mainA, [shared], { vector });
    complete(repeated);
    const retried = z.object({ reason: z.string(), failures: z.number() })
      .parse(JSON.parse(reopenScope(A, mainA).scope.attempts[0].evidence));
    expect(retried).toEqual({ reason: "unscorable_vector", failures: 2 });

    // The next representable F32 above the midpoint survives binary16 quantization.
    complete(write(A, mainA, [shared], { vector: [2 ** -25 + 2 ** -48, 0, 0] }));
    expect(reopenScope(A, mainA).scope.attempts).toEqual([]);
    expect(reopenScope(A, mainA).membership).toEqual([id]);
    expect((await search(mainA, "sharedBeacon")).vector).toContainEqual([id, expect.stringContaining("sharedBeacon")]);
    expect(reopenScope(B, mainB).scope).toEqual(originalB.scope);
    expect(await search(mainB, "siblingBeacon")).toEqual(originalSearch);
  });

  it("keeps a sealed branch current across reopen and stale on unpublished bytes", async () => {
    complete(write(A, mainA, [shared]));
    const selection = { policy: evidenceDigest("fixture selection"), commit: null };
    const discovery = () => ({ files: [{ path: shared, size: readFileSync(shared).length }], skipped: [] });
    const scope = reopenScope(A, mainA).scope;
    expect(validateEnrolledScope(scope).sealed).toBe(true);
    expect(await enrolledFreshness(scope, discovery(), selection, undefined))
      .toEqual({ readable: true, current: true, reason: "current" });
    const original = readFileSync(shared);
    writeFileSync(shared, `${original.toString()}\n`);
    expect(await enrolledFreshness(scope, discovery(), selection, undefined))
      .toEqual({ readable: true, current: false, reason: "files-changed" });
    writeFileSync(shared, original);
    expect(await enrolledFreshness(reopenScope(A, mainA).scope, discovery(), selection, undefined))
      .toEqual({ readable: true, current: true, reason: "current" });
  });

  it("reclaims only a verified dead owner's lease temporaries before completing recovery", async () => {
    complete(write(B, mainB, [sibling]));
    const originalB = reopenScope(B, mainB);
    const originalSearch = await search(mainB, "siblingBeacon");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.status).toBe(0);
    const token = randomUUID();
    const foreign = randomUUID();
    const marker = path.join(backing, `indexing.lock.recovery.${token}`);
    mkdirSync(marker, { mode: 0o700 });
    writeFileSync(path.join(marker, "owner.json"), JSON.stringify({
      pid: dead.pid, hostname: os.hostname(), startedAt: new Date().toISOString(), operation: "index", token,
    }), { mode: 0o600 });
    const temporaries = [
      `codebase.db.tmp.${dead.pid}.${token}.1`,
      `codebase.db.tmp.${dead.pid}.${token}.1-wal`,
      `codebase.db.tmp.${dead.pid}.${token}.1-shm`,
      `codebase.db.tmp.${dead.pid}.${token}.1-journal`,
      `inverted-index.json.tmp.${dead.pid}.${token}.2`,
    ];
    const unrelated = [
      `vectors.tmp.${dead.pid}.${token}.1`,
      `codebase.db.tmp.${dead.pid}.${token}.1.notes`,
      `codebase.db.tmp.${dead.pid}.${token}.1-journal.notes`,
      `inverted-index.json.tmp.${dead.pid}.${token}.2-journal`,
      `inverted-index.json.tmp.${dead.pid}.${token}.2-wal`,
      `codebase.db.tmp.${dead.pid}.${foreign}.1`,
      `codebase.db.tmp.${dead.pid}.${foreign}.1-journal`,
    ];
    for (const name of [...temporaries, ...unrelated]) writeFileSync(path.join(backing, name), "partial");
    const authoritative = path.join(backing, "codebase.db");
    const inode = statSync(authoritative).ino;
    const digests = backingDigests();
    const incomplete = path.join(backing, `codebase.db.tmp.${dead.pid}.${token}.3-journal`);
    mkdirSync(incomplete);
    const refused = write(A, mainA, [shared]);
    expect(refused.stderr).toContain("unverified_enrolled_temporary");
    expect(refused.stdout).not.toContain("provider:");
    expect(existsSync(path.join(marker, "owner.json"))).toBe(true);
    expect(reopenScope(B, mainB)).toEqual(originalB);
    expect(backingDigests()).toEqual(digests);
    rmSync(incomplete, { recursive: true });
    complete(write(A, mainA, [shared]));
    for (const name of temporaries) expect(existsSync(path.join(backing, name))).toBe(false);
    for (const name of unrelated) expect(existsSync(path.join(backing, name))).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(statSync(authoritative).ino).toBe(inode);
    expect(reopenScope(B, mainB).scope).toEqual(originalB.scope);
    expect(await search(mainB, "siblingBeacon")).toEqual(originalSearch);
  });

  it("names the affected publication when a read throws after a crossed promotion", async () => {
    complete(write(A, mainA, [shared]));
    const revision = z.object({ revision: z.string() })
      .parse(JSON.parse(reopenScope(A, mainA).publication.proof ?? "{}")).revision;
    const held = new EnrolledStore(backing, 3).read(async () => {
      complete(write(A, mainA, [shared, newFile]));
      throw new Error("fixture read failure");
    });
    await expect(held).rejects.toMatchObject({ reason: "publication_changed_during_read", revision });
    await expect(held.catch(EnrolledPublicationError.diagnostic)).resolves.toStrictEqual({
      reason: "publication_changed_during_read",
      revision,
      attempt: undefined,
      action: "Retry the read; the store published a different verified revision while it ran.",
    });
  });

  it.each([false, true])("fails closed on inconclusive final backing verification (operation failed: %s)", async (failed) => {
    complete(write(B, mainB, [sibling]));
    const { revision } = JSON.parse(reopenScope(B, mainB).publication.proof);
    const artifact = path.join(backing, "vectors");
    const failure = new Error("operation failed first");
    try {
      const held = new EnrolledStore(backing, 3).read(async ({ store }) => {
        expect(store.count()).toBe(1);
        chmodSync(artifact, 0o644);
        if (failed) throw failure;
        return "must not escape the final verification";
      });
      if (failed) await expect(held).rejects.toBe(failure);
      else await expect(held).rejects.toMatchObject({ reason: "unverified_publication_during_read", revision });
    } finally {
      chmodSync(artifact, 0o600);
    }
    expect((await search(mainB, "siblingBeacon")).vector).toHaveLength(1);
  });

  it("keeps a read's own failure when no publication crossed it", async () => {
    complete(write(B, mainB, [sibling]));
    const failure = new Error("fixture read failure");
    const held = new EnrolledStore(backing, 3).read(async () => { throw failure; });
    await expect(held).rejects.toBe(failure);
    await expect(held.catch(EnrolledPublicationError.diagnostic)).resolves.toStrictEqual({
      reason: "enrolled_validation_failed",
      revision: null,
      action: "Use the enrolled writer only if prior backing verifies; otherwise stop the route and reprovision a separate store.",
    });
  });
});

describe("binary16 storability", () => {
  it("matches the store's quantized precision", () => {
    expect(storableVector([0, -0, 0], 3)).toBe(false);
    expect(storableVector([2 ** -25, 0, 0], 3)).toBe(false);
    expect(storableVector([2 ** -24, 0, 0], 3)).toBe(true);
    expect(storableVector([3 * 2 ** -25, 0, 0], 3)).toBe(true);
    expect(storableVector([0.25, 0.5, 0.75], 3)).toBe(true);
    expect(storableVector([65504, 1, 1], 3)).toBe(true);
    expect(storableVector([65520, 1, 1], 3)).toBe(false);
    expect(storableVector([Number.NaN, 1, 1], 3)).toBe(false);
    expect(storableVector([Number.POSITIVE_INFINITY, 1, 1], 3)).toBe(false);
    expect(storableVector([0.25, 0.5], 3)).toBe(false);
  });
});

describe("published definition rescue text", () => {
  it("carries the durable row text only when the enrolled route opts in", () => {
    const database = new Database(path.join(root, "lane.db"));
    const text = 'export function rescueBeacon() { return "published"; }\n';
    try {
      database.upsertChunksBatch([{
        chunkId: "rescue-chunk", contentHash: "hash", filePath: "/project/src/rescue.ts", startLine: 1, endLine: 1,
        nodeType: "function_declaration", name: "rescueBeacon", language: "typescript", sourceText: text,
      }]);
      const published = buildSymbolDefinitionLane("rescueBeacon", database, null, null, 5, [], true, false, true);
      expect(published).toContainEqual({
        id: "rescue-chunk", score: 0.99, metadata: expect.objectContaining({ sourceText: text }),
      });
      const ordinary = buildSymbolDefinitionLane("rescueBeacon", database, null, null, 5, [], true);
      expect(ordinary.map(({ id }) => id)).toEqual(published.map(({ id }) => id));
      expect(ordinary.every(({ metadata }) => metadata.sourceText === undefined)).toBe(true);
    } finally {
      database.close();
    }
  });
});
