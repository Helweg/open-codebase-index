import type { Boundary, Scope } from "./fixtures/hybrid-catalog-publication.js";

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createIndexer, embeddingResponse, MODEL, QUERY } from "./fixtures/hybrid-catalog-publication.js";

const ATTEMPT = "attemptedPublicationSymbol";
const CHILD = new URL("./fixtures/hybrid-catalog-publication.ts", import.meta.url).href;
const KEYS = ["index.version", "index.pathStorageVersion", "index.embeddingProvider", "index.embeddingModel", "index.embeddingDimensions"];

function committedRecord(scope: Scope): Record<string, string> {
  return {
    "index.version": "1",
    "index.pathStorageVersion": scope === "project" ? "2" : "1",
    "index.embeddingProvider": "custom",
    "index.embeddingModel": MODEL,
    "index.embeddingDimensions": "8",
  };
}

describe.each(["project", "global"] as const)("hybrid catalog publication (%s)", (scope) => {
  let root: string;
  let inputs: string[];

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-hybrid-publication-")));
    fs.mkdirSync(path.join(root, "project"));
    writeSource("original.ts", QUERY);
    inputs = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      inputs.push(...input);
      return embeddingResponse(input);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(root, { force: true, recursive: true });
  });

  function writeSource(file: string, symbol: string): void {
    fs.writeFileSync(path.join(root, "project", file), `export function ${symbol}() { return '${symbol}'; }\n`);
  }

  function withDatabase<T>(readOnly: boolean, read: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(path.join(root, "index", "codebase.db"), { readOnly });
    try {
      return read(db);
    } finally {
      db.close();
    }
  }

  function snapshot() {
    return withDatabase(true, (db) => {
      const metadata = db.prepare("SELECT value FROM metadata WHERE key = ?");
      return {
        record: Object.fromEntries(KEYS.map((key) => [key, metadata.get(key)?.value ?? null])),
        projectStrategy: metadata.get("index.embeddingStrategyVersion")?.value ?? null,
        parserProofs: db.prepare("SELECT key FROM metadata WHERE key LIKE 'index.parser.javascriptVersion.%'").all(),
        chunks: db.prepare("SELECT branch, chunk_id FROM branch_chunks ORDER BY branch, chunk_id").all(),
        symbols: db.prepare(`
          SELECT branch, symbols.name FROM branch_symbols JOIN symbols ON symbols.id = branch_symbols.symbol_id
          ORDER BY branch, symbols.name
        `).all(),
      };
    });
  }

  function crash(boundary: Boundary) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { publishInChild } from ${JSON.stringify(CHILD)};
      await publishInChild(...process.argv.slice(1));
    `, root, scope, boundary], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      encoding: "utf8",
      timeout: 15_000,
    });
    const evidence = JSON.stringify({ status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr });
    expect(result.error, evidence).toBeUndefined();
    expect(result.status, evidence).toBeNull();
    expect(result.signal, evidence).toBe("SIGKILL");
    return JSON.parse(result.stdout);
  }

  async function seed(): Promise<void> {
    const indexer = createIndexer(root, scope);
    try {
      expect(await indexer.index()).toMatchObject({ indexedChunks: 1, failedChunks: 0 });
    } finally {
      await indexer.close();
    }
    inputs.length = 0;
  }

  async function reopen(model?: string, expectedBranch?: string) {
    const indexer = createIndexer(root, scope, model);
    try {
      await indexer.initialize();
      expect(inputs).toEqual([]);
      if (expectedBranch !== undefined) {
        expect((await indexer.getStatus()).currentBranch).toBe(expectedBranch);
      }
      return await indexer.search(QUERY);
    } finally {
      await indexer.close();
    }
  }

  it("reopens a new catalog interrupted at the first post-commit parser proof", async () => {
    expect(crash("first-parser-proof")).toMatchObject({
      boundary: "first-parser-proof",
      committed: true,
      key: expect.stringMatching(/^index\.parser\.javascriptVersion\./),
      embedded: [expect.stringContaining(QUERY)],
    });
    const published = snapshot();
    expect(published.parserProofs).toEqual([]);
    expect(published.chunks).toHaveLength(1);
    expect(published.symbols).toEqual([{ branch: published.chunks[0].branch, name: QUERY }]);
    expect.soft(published.record, "compatibility record before any reopen").toEqual(committedRecord(scope));
    expect(published.projectStrategy).toBe(scope === "project" ? "2" : null);
    const results = await reopen();
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ name: QUERY, content: expect.stringContaining(QUERY) })]));
    expect(inputs).toEqual([QUERY]); // The query may embed; source chunks must not.
    expect(snapshot()).toEqual(published);
  });

  it("keeps the previous catalog and compatibility record when an update is interrupted before commit", async () => {
    // Use a named Git branch so search observes catalog membership, not the
    // legacy unscoped retrieval fallback for non-Git project indexes.
    const project = path.join(root, "project");
    const env = { ...process.env };
    delete env.GIT_DIR;
    execFileSync("git", ["init", "-b", "fixture"], { cwd: project, env });
    execFileSync("git", [
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${path.join(root, "no-hooks")}`,
      "commit", "--allow-empty", "-m", "fixture",
    ], { cwd: project, env });
    await seed();
    withDatabase(false, (db) => {
      // A valid older record gives the attempted publication an observable difference.
      db.prepare("UPDATE metadata SET value = ? WHERE key = 'index.version'").run("previous");
    });
    const before = snapshot();
    expect(before.record).toEqual({ ...committedRecord(scope), "index.version": "previous" });
    writeSource("attempt.ts", ATTEMPT);

    expect.soft(crash("before-commit")).toEqual({
      boundary: "before-commit",
      committed: false,
      embedded: [expect.stringContaining(ATTEMPT)],
      version: "1",
    });
    expect(snapshot()).toEqual(before);
    const results = await reopen(undefined, "fixture");
    expect(results.map(({ name }) => name)).toEqual([QUERY]);
    expect(inputs).toEqual([QUERY]);
    expect(snapshot()).toEqual(before);
  });

  it("still rejects a different embedding model when reopening a committed catalog", async () => {
    await seed();
    const before = snapshot();
    await expect(reopen("different-fixture-model")).rejects.toThrow(/Model mismatch:.*different-fixture-model/);
    expect(inputs).toEqual([]);
    expect(snapshot()).toEqual(before);
  });
});
