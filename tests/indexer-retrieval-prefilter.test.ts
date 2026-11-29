import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, hashContent, InvertedIndex, VectorStore } from "../src/native/index.js";

const query = "routing latency";
const queryVector = [1, 0, 0, 0, 0, 0, 0, 0];
const staleTimestamp = Date.parse("2025-12-31T00:00:00Z") / 1000;
const inRangeTimestamp = Date.parse("2026-01-15T00:00:00Z") / 1000;

type FixtureHit = {
  filePath: string;
  branch?: string;
  committedAt: number;
  vectorOffset: number;
  keywordRepetitions: number;
};

function seedIndex(indexPath: string, scope: "project" | "global", hits: FixtureHit[]): void {
  fs.mkdirSync(indexPath, { recursive: true });
  const vectors = new VectorStore(path.join(indexPath, "vectors"), queryVector.length);
  const keywords = new InvertedIndex(path.join(indexPath, "inverted-index.json"));
  const database = new Database(path.join(indexPath, "codebase.db"));
  try {
    if (scope === "project") database.setMetadata("index.pathStorageVersion", "2");
    for (const { filePath, branch, committedAt, vectorOffset, keywordRepetitions } of hits) {
      const keywordsText = `${query} `.repeat(keywordRepetitions);
      const padding = "padding filler ".repeat(8 - keywordRepetitions);
      const content = keywordsText + padding;
      const id = hashContent(filePath);
      const hash = hashContent(content);
      const location = {
        filePath, startLine: 1, endLine: 1, language: "typescript", blameCommittedAt: committedAt,
      };
      database.upsertChunk({ ...location, chunkId: id, contentHash: hash });
      if (branch !== undefined) database.addChunksToBranchBatch(branch, [id]);
      vectors.add(id, [1, vectorOffset, ...queryVector.slice(2)], { ...location, chunkType: "other", hash });
      keywords.addChunk(id, content);
    }
    vectors.save();
    keywords.save();
  } finally {
    database.close();
  }
}

describe.each(["search", "findSimilar"] as const)("Indexer.%s branch/date prefilter", (method) => {
  let fixtureRoot: string;
  let projectRoot: string;
  let indexPath: string;
  let reader: Indexer | undefined;

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "retrieval-prefilter-"));
    projectRoot = path.join(fixtureRoot, "project");
    indexPath = path.join(fixtureRoot, "index");
    fs.mkdirSync(projectRoot);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      data: [{ embedding: queryVector }],
      usage: { total_tokens: 1 },
    }));
  });

  afterEach(async () => {
    try {
      await reader?.close();
    } finally {
      reader = undefined;
      vi.restoreAllMocks();
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  function openIndex(scope: "project" | "global", hits: FixtureHit[]): Indexer {
    seedIndex(indexPath, scope, hits);
    reader = new Indexer(projectRoot, parseConfig({
      scope,
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "prefilter-fixture", dimensions: queryVector.length },
      search: { minScore: 0, includeContext: false, communityBoost: 0 },
    }), "opencode", { indexPath });
    return reader;
  }

  async function files(indexer: Indexer, options: {
    filterByBranch?: boolean;
    blameSince?: string;
    blameUntil?: string;
  } = {}): Promise<string[]> {
    const results = method === "search"
      ? await indexer.search(query, 1, { ...options, metadataOnly: true })
      : await indexer.findSimilar(query, 1, options);
    return results.map(({ filePath }) => filePath);
  }

  it("retains the eligible hit when higher-ranked hits miss either constraint", async () => {
    const gitDir = path.join(projectRoot, ".git");
    fs.mkdirSync(gitDir);
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/active\n");
    // Both lanes rank stale first, then foreign, then eligible. Keep document lengths equal for BM25.
    const stale = Array.from({ length: 5 }, (_, i) => ({
      filePath: `stale-${i}.ts`, branch: "active", committedAt: staleTimestamp,
      vectorOffset: 0.1 + i * 0.01, keywordRepetitions: 8,
    }));
    const foreign = Array.from({ length: 5 }, (_, i) => ({
      filePath: `foreign-${i}.ts`, branch: "foreign", committedAt: inRangeTimestamp,
      vectorOffset: 0.3 + i * 0.01, keywordRepetitions: 4,
    }));
    const eligible = {
      filePath: "eligible.ts", branch: "active", committedAt: inRangeTimestamp,
      vectorOffset: 0.6, keywordRepetitions: 1,
    };
    const indexer = openIndex("project", [...stale, ...foreign, eligible]);
    const dates = { blameSince: "2026-01-01", blameUntil: "2026-01-31" };

    expect(await files(indexer, { ...dates, filterByBranch: false })).toEqual([
      expect.stringMatching(/[\\/]foreign-[0-4]\.ts$/),
    ]);
    expect(await files(indexer)).toEqual([
      expect.stringMatching(/[\\/]stale-[0-4]\.ts$/),
    ]);
    expect(await files(indexer, dates)).toEqual([path.join(projectRoot, eligible.filePath)]);
  });

  it.each(["foreign-only catalog", "no catalog"] as const)(
    "fails closed on global default with %s unless branch filtering is disabled",
    async (catalog) => {
      const foreignRoot = path.join(fs.realpathSync(fixtureRoot), "other-project");
      const foreignPath = path.join(foreignRoot, "foreign.ts");
      const foreignBranch = `${hashContent(foreignRoot).slice(0, 16)}:default`;
      const indexer = openIndex("global", [{
        filePath: foreignPath,
        branch: catalog === "foreign-only catalog" ? foreignBranch : undefined,
        committedAt: inRangeTimestamp,
        vectorOffset: 0,
        keywordRepetitions: 1,
      }]);

      expect(await files(indexer)).toEqual([]);
      expect(await files(indexer, { filterByBranch: false })).toEqual([foreignPath]);
    },
  );
});
