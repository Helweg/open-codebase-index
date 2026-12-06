import type { Indexer } from "../src/indexer/index.js";
import type { Interruption } from "./fixtures/scoped-reembed-publication.js";

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Database, hashContent } from "../src/native/index.js";
import { createIndexer, embedFixture } from "./fixtures/scoped-reembed-publication.js";

const original = "originalTargetEvidence";
const rebuilt = "rebuiltTargetEvidence";
const neighboring = "neighborEvidence";
const sharedStrategy = "index.embeddingStrategyVersion";

function readProject(db: Database, project: string) {
  const identity = hashContent(project).slice(0, 16);
  const branch = `${identity}:default`;
  return {
    strategy: db.getMetadata(`${sharedStrategy}.${identity}`),
    pending: db.getMetadata(`index.forceReembed.${identity}`),
    finalized: db.getMetadata(`index.migrationFinalized.${identity}`),
    legacy: db.getMetadata(`index.globalBranchMigration.${identity}`),
    chunks: db.getBranchChunkIds(branch).sort(),
    symbols: db.getBranchSymbolIds(branch).sort(),
  };
}

function writeSource(project: string, symbol: string): void {
  fs.writeFileSync(path.join(project, "source.ts"), `export function ${symbol}() { return '${symbol}'; }\n`);
}

describe("scoped forced re-embed publication", () => {
  let root: string;
  let target: string;
  let neighbor: string;
  let indexPath: string;
  let inputs: string[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-reembed-publication-"));
    const canonicalRoot = fs.realpathSync.native(root);
    target = path.join(canonicalRoot, "target");
    neighbor = path.join(canonicalRoot, "neighbor");
    indexPath = path.join(canonicalRoot, "index");
    const home = path.join(canonicalRoot, "home");
    for (const dir of [target, neighbor, home]) fs.mkdirSync(dir);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("XDG_CONFIG_HOME", home);
    inputs = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => embedFixture(init, inputs));
    writeSource(target, original);
    writeSource(neighbor, neighboring);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function withIndexer<T>(project: string, use: (indexer: Indexer) => Promise<T>): Promise<T> {
    const indexer = createIndexer(project, indexPath);
    try {
      return await use(indexer);
    } finally {
      await indexer.close();
    }
  }

  function snapshot() {
    const db = Database.openReadOnly(path.join(indexPath, "codebase.db"));
    try {
      return {
        fallback: db.getMetadata(sharedStrategy),
        target: readProject(db, target),
        neighbor: readProject(db, neighbor),
      };
    } finally {
      db.close();
    }
  }

  async function prepareReset(fallback: string | null) {
    for (const project of [target, neighbor]) {
      expect(await withIndexer(project, (indexer) => indexer.index())).toMatchObject({ indexedChunks: 1, failedChunks: 0 });
    }
    const before = snapshot();
    expect(before.neighbor).toMatchObject({ strategy: "2", pending: null });
    const db = new Database(path.join(indexPath, "codebase.db"));
    try {
      db.setMetadata(`${sharedStrategy}.${hashContent(target).slice(0, 16)}`, "1");
      if (fallback !== null) db.setMetadata(sharedStrategy, fallback);
    } finally {
      db.close();
    }

    await withIndexer(target, async (indexer) => {
      expect((await indexer.getStatus()).compatibility).toMatchObject({
        compatible: false,
        reason: expect.stringContaining("Embedding strategy mismatch"),
      });
      await expect(indexer.search(original)).rejects.toThrow("Embedding strategy mismatch");
      await indexer.clearIndex();
    });
    const cleared = snapshot();
    expect(cleared).toMatchObject({
      fallback,
      target: { strategy: null, pending: "true", finalized: null, chunks: [], symbols: [] },
    });
    expect(cleared.neighbor).toEqual(before.neighbor);
    writeSource(target, rebuilt);
    inputs.length = 0;
    return cleared;
  }

  function interrupt(boundary: Interruption): string {
    const fixture = new URL("./fixtures/scoped-reembed-publication.ts", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { interruptReembed } from ${JSON.stringify(fixture)};
      await interruptReembed(${JSON.stringify(target)}, ${JSON.stringify(indexPath)}, ${JSON.stringify(boundary)});
    `], { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 15_000 });
    const receipt = JSON.stringify({ status: child.status, signal: child.signal, stdout: child.stdout, stderr: child.stderr });
    expect(child.error, receipt).toBeUndefined();
    expect(child.signal, receipt).toBe("SIGKILL");
    expect(child.status, receipt).toBeNull();
    expect(child.stderr, receipt).toBe("");
    expect(JSON.parse(child.stdout), receipt).toEqual({
      point: boundary === "before-commit" ? "catalog-before-commit" : "first-parser-proof-after-commit",
      committed: boundary === "after-commit",
      inputs: [expect.stringContaining(rebuilt)],
      strategy: "2",
      pending: null,
      finalized: "true",
    });
    return receipt;
  }

  async function expectEvidence(project: string, symbol: string): Promise<void> {
    await withIndexer(project, async (indexer) => {
      const before = inputs.length;
      await indexer.initialize();
      expect((await indexer.getStatus()).compatibility).toMatchObject({ compatible: true });
      expect(inputs.slice(before)).toEqual([]);
      await expect(indexer.search(symbol)).resolves.toEqual([
        expect.objectContaining({ content: expect.stringContaining(symbol) }),
      ]);
      expect(inputs.slice(before)).toEqual([symbol]);
    });
  }

  it.each([
    { name: "uses the committed project strategy instead of a legacy shared fallback", fallback: "1" },
    { name: "can search after interruption without a legacy fallback (control)", fallback: null },
  ])("$name", async ({ fallback }) => {
    const cleared = await prepareReset(fallback);
    const receipt = interrupt("after-commit");
    const durable = snapshot();
    expect(durable.fallback).toBe(fallback);
    expect(durable.neighbor).toEqual(cleared.neighbor);
    expect(durable.target, receipt).toMatchObject({
      strategy: "2", pending: null, finalized: "true", chunks: [expect.any(String)], symbols: [expect.any(String)],
    });

    await expectEvidence(neighbor, neighboring);
    await expectEvidence(target, rebuilt);
    expect(snapshot()).toEqual(durable);
  });

  it("keeps a nonempty rebuild pending when interrupted before publication and resumes normally", async () => {
    const cleared = await prepareReset("1");
    const receipt = interrupt("before-commit");
    expect(snapshot(), receipt).toEqual(cleared);

    await withIndexer(target, async (indexer) => {
      expect(await indexer.index()).toMatchObject({ indexedChunks: 1, failedChunks: 0 });
    });
    expect(inputs).toEqual([expect.stringContaining(rebuilt)]);
    const recovered = snapshot();
    expect(recovered).toMatchObject({ fallback: "1", target: { strategy: "2", pending: null, finalized: "true" } });
    expect(recovered.neighbor).toEqual(cleared.neighbor);
    inputs.length = 0;
    await expectEvidence(neighbor, neighboring);
    await expectEvidence(target, rebuilt);
    expect(snapshot()).toEqual(recovered);
  });

  it("keeps a nonempty rebuild pending when a scanned file cannot be read", async () => {
    const cleared = await prepareReset("1");
    const missing = path.join(target, "other.ts");
    const source = "export function recoveredInput() { return 'recoveredInput'; }\n";
    fs.writeFileSync(missing, source);
    let removed = false;
    await withIndexer(target, async (indexer) => {
      const partial = await indexer.index((progress) => {
        if (progress.phase === "parsing" && !removed) {
          fs.unlinkSync(missing);
          removed = true;
        }
      });
      expect(partial).toMatchObject({
        indexedChunks: 1, failedChunks: 0, parseFailures: [expect.stringContaining("other.ts")],
      });
    });
    const partial = snapshot();
    expect(partial).toMatchObject({
      fallback: "1",
      target: { strategy: null, pending: "true", finalized: null },
    });
    expect(partial.neighbor).toEqual(cleared.neighbor);

    fs.writeFileSync(missing, source);
    await withIndexer(target, async (indexer) => {
      expect(await indexer.index()).toMatchObject({ indexedChunks: 2, failedChunks: 0 });
      expect(await indexer.search("recoveredInput")).toContainEqual(
        expect.objectContaining({ content: expect.stringContaining(source.trim()) }),
      );
    });
    const recovered = snapshot();
    expect(recovered).toMatchObject({ fallback: "1", target: { strategy: "2", pending: null, finalized: "true" } });
    expect(recovered.neighbor).toEqual(cleared.neighbor);
  });
});
