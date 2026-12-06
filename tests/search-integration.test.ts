import type { SearchTrace } from "../src/indexer/index.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { buildSymbolDefinitionLane, Indexer } from "../src/indexer/index.js";
import { Database, hashContent, InvertedIndex, parseFiles, VectorStore } from "../src/native/index.js";
import type { SymbolData } from "../src/native/index.js";
import { resolveSearchContext } from "../src/tools/context-search.js";

describe("search integration", () => {
  let tempDir: string;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let _indexers: Indexer[] = [];

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockImplementation(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];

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

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "search-integration-"));

    fs.mkdirSync(path.join(tempDir, "app", "indexer"), { recursive: true });
    fs.mkdirSync(path.join(tempDir, "tests", "fixtures", "call-graph"), { recursive: true });
    fs.mkdirSync(path.join(tempDir, "benchmarks"), { recursive: true });

    fs.writeFileSync(
      path.join(tempDir, "app", "indexer", "index.ts"),
      `export function rankHybridResults(query: string) { return query.length; }
export function rerankResults(query: string) { return rankHybridResults(query); }
`,
      "utf-8"
    );

    fs.writeFileSync(
      path.join(tempDir, "tests", "fixtures", "call-graph", "same-file-refs.ts"),
      `function entryPoint() { return "where is rankHybridResults implementation fixture rankHybridResults"; }
`,
      "utf-8"
    );

    fs.writeFileSync(
      path.join(tempDir, "benchmarks", "run.ts"),
      `export function runBenchmarks() { return "rankHybridResults benchmark implementation"; }
`,
      "utf-8"
    );

    fs.writeFileSync(
      path.join(tempDir, "README.md"),
      "# Retrieval Documentation\n\nThis doc explains rankHybridResults usage.",
      "utf-8"
    );
  });

  afterEach(async () => {
    await Promise.all(_indexers.map((i) => i.close()));
    _indexers = [];
    fetchSpy.mockRestore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps normalized context constraints strict unless recovery is explicitly enabled", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
      indexing: { mode: "structural", watchFiles: false, autoIndex: false, requireProjectMarker: false },
      search: { maxResults: 10, minScore: 0 },
    });
    const indexer = new Indexer(tempDir, config, "opencode");
    _indexers.push(indexer);
    await indexer.index();
    const operations = {
      lookup: (symbol: string, limit: number, scope: { fileType?: string; directory?: string }, exactSymbol: boolean, trace?: (trace: SearchTrace) => void) =>
        indexer.search(symbol, limit, { ...scope, definitionIntent: exactSymbol, filterByBranch: false, trace }),
      search: (query: string, limit: number, scope: { fileType?: string; directory?: string }, trace?: (trace: SearchTrace) => void, searchOptions?: { prioritizeSourcePaths?: boolean }) =>
        indexer.search(query, limit, { ...scope, ...searchOptions, filterByBranch: false, trace }),
    };
    const routes = [
      { query: "find implementation", symbol: "rankHybridResults" },
      { query: "ranking query length" },
      { query: "where is `missingHandler` defined" },
    ];
    for (const allowUnscopedRecovery of [undefined, false]) {
      for (const route of routes) {
        for (const scope of [
          { directory: " ./absent\\scope/ ", fileType: " .TS " },
          { directory: " ./app\\indexer/ ", fileType: " .PY " },
        ]) {
          const result = await resolveSearchContext({
            ...route, ...scope, allowUnscopedRecovery, diagnostic: true, tokenBudget: 1200,
          }, operations);
          expect(result.details?.results ?? []).toEqual([]);
          expect(result.text).not.toContain("app/indexer/index.ts:");
          expect(result.text).not.toContain("filter removed");
          expect(result.details?.recovery?.attempts.every((attempt) =>
            attempt.scope === "scoped" && attempt.relaxedFields.length === 0)).toBe(true);
          expect(result.details?.diagnostic?.searchScope).toEqual({
            directory: scope.directory.includes("absent") ? "absent/scope" : "app/indexer",
            fileType: scope.fileType.includes("PY") ? "py" : "ts",
          });
        }
      }
    }
    for (const route of routes.slice(0, 2)) {
      const recovered = await resolveSearchContext({
        ...route, directory: "absent/scope", fileType: "py", allowUnscopedRecovery: true,
        diagnostic: true, tokenBudget: 1200,
      }, operations);
      expect(recovered.details?.results).toContainEqual(expect.objectContaining({
        filePath: path.join(tempDir, "app/indexer/index.ts"),
      }));
      expect(recovered.text).toContain("Recovery:");
      expect(recovered.text).toContain("filter removed");
      expect(recovered.details?.recovery?.attempts[0]).toMatchObject({ scope: "scoped", resultCount: 0, relaxedFields: [] });
      expect(recovered.details?.recovery?.attempts.at(-1)).toMatchObject({
        scope: "unscoped", relaxedFields: ["directory", "fileType"],
      });
      expect(recovered.details?.diagnostic?.searchScope).toEqual({});
    }
    for (const route of routes.slice(0, 2)) {
      const hit = await resolveSearchContext({
        ...route, directory: " ./app\\indexer/ ", fileType: " .TS ",
        allowUnscopedRecovery: true, diagnostic: true, tokenBudget: 1200,
      }, operations);
      expect(hit.details?.results).toContainEqual(expect.objectContaining({
        filePath: path.join(tempDir, "app/indexer/index.ts"),
      }));
      expect(hit.details?.results?.every((result) =>
        result.filePath.startsWith(path.join(tempDir, "app/indexer") + path.sep) && result.filePath.endsWith(".ts"))).toBe(true);
      expect(hit.details?.diagnostic?.searchScope).toEqual({ directory: "app/indexer", fileType: "ts" });
      expect(hit.text).not.toContain("filter removed");
    }
    for (const route of routes.slice(0, 2)) {
      const ordinary = await resolveSearchContext({ ...route, diagnostic: true }, operations);
      const enabled = await resolveSearchContext({
        ...route, directory: "  ", fileType: "  ", allowUnscopedRecovery: true, diagnostic: true,
      }, operations);
      expect(enabled.text).toEqual(ordinary.text);
      expect(enabled.details?.results).toEqual(ordinary.details?.results);
      expect(enabled.details?.recovery).toEqual(ordinary.details?.recovery);
    }
  });

  it("returns implementation definitions before fixture/benchmark noise for implementation-intent query", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
      },
      search: {
        maxResults: 10,
        minScore: 0,
        fusionStrategy: "rrf",
        rrfK: 60,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    const stats = await indexer.index();
    expect(stats.totalFiles).toBeGreaterThan(0);

    const results = await indexer.search("where is rankHybridResults implementation", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    const topPaths = results.slice(0, 3).map((r) => r.filePath);
    expect(topPaths[0]).toContain(path.join("app", "indexer", "index.ts"));
    expect(topPaths).not.toContain(path.join("tests", "fixtures", "call-graph", "same-file-refs.ts"));
    expect(topPaths).not.toContain(path.join("benchmarks", "run.ts"));
  });

  it("treats relative and absolute directory filters equivalently", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: { watchFiles: false },
      search: { maxResults: 10, minScore: 0 },
    });
    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config)) - 1];
    await indexer.index();

    const relativeDirectory = path.join("app", "indexer");
    const absoluteDirectory = `${path.join(tempDir, relativeDirectory)}${path.sep}`;
    const source = fs.readFileSync(path.join(tempDir, relativeDirectory, "index.ts"), "utf-8");

    const relativeSearch = await indexer.search("rankHybridResults implementation", 10, {
      metadataOnly: true,
      filterByBranch: false,
      directory: relativeDirectory,
    });
    const absoluteSearch = await indexer.search("rankHybridResults implementation", 10, {
      metadataOnly: true,
      filterByBranch: false,
      directory: absoluteDirectory,
    });

    expect(relativeSearch.length).toBeGreaterThan(0);
    expect(absoluteSearch.map((result) => result.filePath)).toEqual(
      relativeSearch.map((result) => result.filePath),
    );

    const relativeSimilar = await indexer.findSimilar(source, 10, {
      filterByBranch: false,
      directory: relativeDirectory,
    });
    const absoluteSimilar = await indexer.findSimilar(source, 10, {
      filterByBranch: false,
      directory: absoluteDirectory,
    });

    expect(relativeSimilar.length).toBeGreaterThan(0);
    expect(absoluteSimilar.map((result) => result.filePath)).toEqual(
      relativeSimilar.map((result) => result.filePath),
    );
  });

  it.each([
    { firstKind: "function", firstSource: "function firstCandidate() { return 1; }\n",
      functionHits: ["first.ts", "second.ts", "third.ts"] },
    { firstKind: "class", firstSource: "class firstCandidate { readonly control = 'original first vector hit'; }\n",
      functionHits: ["second.ts", "third.ts"] },
  ])("keeps a first-ranked $firstKind in its similarity rerank slot", async ({ firstSource, functionHits }) => {
    const root = path.join(tempDir, "similarity");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "first.ts"), firstSource);
    fs.writeFileSync(path.join(root, "second.ts"), "const b=function secondCandidate(){};\n");
    fs.writeFileSync(path.join(root, "third.ts"), "const c=function exactThirdCandidate(){};\n");
    // Docs intent boosts a name match only inside the rerank window; unlike
    // identifier-only queries, it does not promote exact matches from the tail.
    const query = "examples for exactThirdCandidate";
    fetchSpy.mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: input.map((text) => ({
        embedding: text === query || text.includes("firstCandidate") ? [1, 0, 0, 0]
          : text.includes("secondCandidate") ? [0.8, 0.6, 0, 0]
          : [0.6, 0.8, 0, 0],
      })) });
    });
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
      include: ["**/*.ts"],
      indexing: { watchFiles: false, autoIndex: false, requireProjectMarker: false },
      search: { minScore: 0, rerankTopN: 2 },
    });
    const indexer = new Indexer(root, config);
    _indexers.push(indexer);
    await indexer.index();

    const paths = async (options: { excludeFile?: string; chunkType?: string }) =>
      (await indexer.findSimilar(query, 3, { filterByBranch: false, ...options }))
        .map((result) => path.basename(result.filePath));
    expect(await paths({})).toEqual(["first.ts", "second.ts", "third.ts"]);
    expect(await paths({ chunkType: "function" })).toEqual(functionHits);
    const excludeFirst = { excludeFile: path.join(root, "first.ts") };
    expect(await paths(excludeFirst)).toEqual(["second.ts", "third.ts"]);
    expect(await paths({ ...excludeFirst, chunkType: "function" })).toEqual(["second.ts", "third.ts"]);
  });

  it("preserves similarity file-diversity slots when filtering disjoint function evidence", async () => {
    const root = path.join(tempDir, "diversity");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "a.ts"),
      "class FirstClass { readonly control = 'original first vector hit'; }\n\nfunction laterA() { return 1; }\n");
    fs.writeFileSync(path.join(root, "b.ts"), "function firstB() { return 2; }\n");
    fs.writeFileSync(path.join(root, "c.ts"), "function firstC() { return 3; }\n");
    const query = "examples for diversity";
    fetchSpy.mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: input.map((text) => ({
        embedding: text === query || text.includes("FirstClass") ? [1, 0, 0, 0]
          : text.includes("firstB") ? [0.8, 0.6, 0, 0]
          : text.includes("laterA") ? [0.6, 0.8, 0, 0]
          : [0.28, 0.96, 0, 0],
      })) });
    });
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
      include: ["**/*.ts"],
      indexing: { watchFiles: false, autoIndex: false, requireProjectMarker: false },
      search: { minScore: 0, rerankTopN: 1 },
    });
    const indexer = new Indexer(root, config);
    _indexers.push(indexer);
    await indexer.index();

    const paths = async (limit: number, chunkType?: string) =>
      (await indexer.findSimilar(query, limit, { filterByBranch: false, chunkType }))
        .map((result) => path.basename(result.filePath));
    expect(await paths(4)).toEqual(["a.ts", "b.ts", "c.ts", "a.ts"]);
    expect.soft(await paths(4, "function")).toEqual(["b.ts", "c.ts", "a.ts"]);
    expect.soft(await paths(2, "function")).toEqual(["b.ts", "c.ts"]);
  });

  it("does not bypass similarity dedup for a lexical container masking expressions", async () => {
    const root = path.join(tempDir, "collision");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "pair.ts"),
      "const first = function firstExpression() { return 1; },\n"
      + "  second = function secondExpression() { return 2; };\n");
    fs.writeFileSync(path.join(root, "other.ts"), "function independent() { return 3; }\n");
    const query = "examples for comparable code";
    fetchSpy.mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: input.map((text) => ({
        embedding: text === query || text.includes("const first = function firstExpression") ? [1, 0, 0, 0]
          : text.includes("function firstExpression") ? [0.8, 0.6, 0, 0]
          : text.includes("function secondExpression") ? [0.6, 0.8, 0, 0]
          : [0.28, 0.96, 0, 0],
      })) });
    });
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
      include: ["**/*.ts"],
      indexing: { watchFiles: false, autoIndex: false, requireProjectMarker: false },
      search: { minScore: 0, rerankTopN: 1 },
    });
    const indexer = new Indexer(root, config);
    _indexers.push(indexer);
    await indexer.index();

    const hits = async (limit: number, chunkType?: string) =>
      (await indexer.findSimilar(query, limit, { filterByBranch: false, chunkType }))
        .map(({ chunkType: kind, name }) => [kind, name]);
    expect(await hits(4)).toEqual([["lexical_declaration", undefined], ["function_declaration", "independent"]]);
    expect(await hits(4, "function")).toEqual([["function_declaration", "independent"]]);
    expect(await hits(2, "function")).toEqual([["function_declaration", "independent"]]);
  });

  it("uses only the declaration's snapshot to distinguish short Python functions from methods", async () => {
    const root = path.join(tempDir, "python-branches");
    fs.mkdirSync(root);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    const file = path.join(root, "ownership.py");
    git("init", "-b", "free");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    fs.writeFileSync(file, "\n\ndef short_free():\n    pass\n");
    git("add", "ownership.py");
    git("commit", "-m", "Index a top-level function");
    const config = parseConfig({
      indexing: { mode: "structural", watchFiles: false, autoIndex: false, requireProjectMarker: false },
      include: ["**/*.py"],
    });
    const writer = new Indexer(root, config);
    try {
      await writer.index();
    } finally {
      await writer.close();
    }

    git("checkout", "-b", "owned");
    fs.writeFileSync(file, "class CoveringClass:\n    marker = 'owner range starts above the other function'\n"
      + "    def short_method(self):\n        pass\n\n    marker2 = 'owner range ends below the other function'\n");
    git("add", "ownership.py");
    git("commit", "-m", "Index a separate class snapshot");
    const reader = new Indexer(root, config);
    _indexers.push(reader);
    await reader.index();
    const search = (query: string, chunkType?: string) =>
      reader.search(query, 10, { filterByBranch: false, metadataOnly: true, chunkType });
    expect(await search("short_free")).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "short_free", chunkType: "function_definition", startLine: 3 }),
    ]));
    expect.soft(await search("short_free", "function")).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "short_free", chunkType: "function_definition", startLine: 3 }),
    ]));
    expect(await search("short_method")).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "short_method", chunkType: "function_definition", startLine: 3 }),
    ]));
    expect(await search("short_method", "function")).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "short_method" }),
    ]));
  });

  it("does not let a restored same-line export suppress a third function", async () => {
    const query = "examples for comparable code";
    fs.writeFileSync(path.join(tempDir, "app/indexer/collision.ts"),
      'export function shared() { const run = function shared() { return "private binding body"; }; '
      + 'const other = function sameLineNeighbor() { return "separate neighbor"; }; return run() + other(); }\n');
    fetchSpy.mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: input.map((text) => ({
        embedding: text.includes("export function") ? [0.96, 0.28, 0, 0]
          : text.includes("separate neighbor") ? [0.8, 0.6, 0, 0] : [1, 0, 0, 0],
      })) });
    });
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
      include: ["app/indexer/collision.ts"],
      indexing: { watchFiles: false, autoIndex: false, requireProjectMarker: false },
      search: { fusionStrategy: "weighted", hybridWeight: 0, rerankTopN: 1, minScore: 0, includeContext: false },
    });
    const indexer = new Indexer(tempDir, config, "opencode");
    _indexers.push(indexer);
    await indexer.index();

    for (const retrieve of [
      (chunkType?: string) => indexer.search(query, 10, { filterByBranch: false, metadataOnly: true, chunkType }),
      (chunkType?: string) => indexer.findSimilar(query, 10, { filterByBranch: false, chunkType }),
    ]) {
      const baseline = await retrieve();
      expect(baseline.map(({ name, chunkType, startLine, endLine }) => [name, chunkType, startLine, endLine]))
        .toEqual([["shared", "function", 1, 1], ["sameLineNeighbor", "function", 1, 1]]);
      expect.soft(await retrieve("function")).toEqual([
        ...baseline,
        expect.objectContaining({ name: "shared", chunkType: "export_statement", startLine: 1, endLine: 1 }),
      ]);
    }
  });

  it.each([
    { mode: "exact lookup", query: "sharedLookup", rerankTopN: 1, definitionIntents: [false, true], minScore: 0 },
    { mode: "source intent with a symbol hint", query: "implementation of sharedLookup retry policy", rerankTopN: 1, definitionIntents: [false], minScore: 0 },
    { mode: "source intent with symbol fallback", query: "implementation of sharedLookup and unrelatedLookup in app/indexer/collision.ts", rerankTopN: 1, definitionIntents: [false], minScore: 0.97 },
    { mode: "exact lookup with reranking disabled", query: "sharedLookup", rerankTopN: 0, definitionIntents: [false, true], minScore: 0 },
    { mode: "source intent with reranking disabled", query: "implementation of sharedLookup retry policy", rerankTopN: 0, definitionIntents: [false], minScore: 0 },
  ])("does not let a same-name partner displace an unrelated function: $mode", async ({ mode, query, rerankTopN, definitionIntents, minScore }) => {
    const usesSymbolFallback = minScore > 0;
    const embeddingQuery = query.split(" in ")[0];
    const target = path.join(tempDir, "app/indexer/collision.ts");
    // Both paths match the fallback's path hint; only its primary symbol gets the top score.
    const otherFile = usesSymbolFallback ? "collision.ts.other.ts" : "other.ts";
    fs.writeFileSync(target, 'export function sharedLookup() { return "ordinary binding body"; }\n');
    fs.writeFileSync(path.join(tempDir, "app/indexer", otherFile),
      'function unrelatedLookup() { return "independent evidence"; }\n');
    fetchSpy.mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ data: input.map((text) => ({
        embedding: text === embeddingQuery ? [1, 0, 0, 0]
          : text.includes("export default") ? [0.6, 0.8, 0, 0]
            : !usesSymbolFallback && (text.includes("export function") || text.includes("ordinary binding body")) ? [1, 0, 0, 0]
              : text.includes("sharedLookup") ? [0.96, 0.28, 0, 0] : [0.8, 0.6, 0, 0],
      })) });
    });
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
      include: ["app/indexer/collision.ts", `app/indexer/${otherFile}`],
      indexing: { watchFiles: false, autoIndex: false, requireProjectMarker: false },
      search: { fusionStrategy: "weighted", hybridWeight: 0, rerankTopN, minScore, includeContext: false },
    });
    const indexer = new Indexer(tempDir, config, "opencode");
    _indexers.push(indexer);
    await indexer.index();

    const search = (limit: number, definitionIntent: boolean, chunkType?: string) =>
      indexer.search(query, limit, { filterByBranch: false, metadataOnly: true, chunkType, definitionIntent });
    const control = await Promise.all(definitionIntents.map((definitionIntent) =>
      search(2, definitionIntent, "function")));
    for (const baseline of control) {
      expect(baseline.map(({ name, chunkType }) => [name, chunkType]))
        .toEqual([["sharedLookup", "export_statement"], ["unrelatedLookup", "function_declaration"]]);
    }

    fs.writeFileSync(target,
      'export function sharedLookup() { const run = function sharedLookup() { return "private binding body"; }; return run(); }\n');
    await indexer.index();
    for (const [index, definitionIntent] of definitionIntents.entries()) {
      const full = await search(2, definitionIntent, "function");
      if (usesSymbolFallback) {
        // The two primary-symbol representations tie above the independent DB hit.
        expect.soft(full[0]).toEqual(expect.objectContaining({ name: "sharedLookup", score: 1 }));
        expect.soft(full[1]).toEqual(control[index][1]);
      } else {
        expect.soft(full).toEqual(control[index]);
      }
      expect.soft(await search(2.5, definitionIntent, "function")).toEqual(full);
      const spare = await search(3, definitionIntent, "function");
      expect.soft(spare.slice(0, 2)).toEqual(full);
      expect.soft(spare[2]).toEqual(expect.objectContaining({
        name: "sharedLookup",
        chunkType: full.find(({ name }) => name === "sharedLookup")?.chunkType === "export_statement"
          ? "function" : "export_statement",
      }));
    }

    const similar = (limit: number, chunkType?: string) =>
      indexer.findSimilar(query, limit, { filterByBranch: false, chunkType });
    if (mode === "exact lookup") {
      const baseline = await similar(2);
      expect(baseline.map(({ name }) => name)).toEqual([query, "unrelatedLookup"]);
      expect(await similar(2, "function")).toEqual(baseline);
      expect(await similar(2.5, "function")).toEqual(baseline);
      expect(await similar(3, "function")).toEqual([
        ...baseline,
        expect.objectContaining({ name: query, chunkType: "function" }),
      ]);
    }

    fs.writeFileSync(target, 'export default (function sharedLookup() { return "ordinary binding body"; });\n');
    await indexer.index();
    for (const [index, definitionIntent] of definitionIntents.entries()) {
      const hits = await search(3, definitionIntent, "function");
      const files = hits.map(({ filePath }) => path.basename(filePath));
      expect.soft(usesSymbolFallback ? files.sort() : files).toEqual(["collision.ts", otherFile]);
      expect.soft(usesSymbolFallback ? hits.find(({ name }) => name === "unrelatedLookup") : hits[1])
        .toEqual(control[index][1]);
    }
    if (mode === "exact lookup") expect(await similar(3, "function")).toEqual(await similar(2));
  });

  it("defers a same-range symbol-only partner until DB fallback has a spare slot", async () => {
    const target = "app/indexer/collision.ts";
    const other = "app/indexer/collision.ts.other.ts";
    const query = `implementation of sharedLookup and unrelatedLookup in ${target}`;
    // Both definitions are in the middle of capped files, outside retained chunks.
    const cappedSource = (definition: string, salt: number) => Array.from({ length: 30 }, (_, index) =>
      index === 15 ? definition
        : `export function filler${salt}_${index}() {\n  const value = ${index};\n  return value;\n}`,
    ).join("\n\n") + "\n";
    const writeTarget = (definition: string) =>
      fs.writeFileSync(path.join(tempDir, target), cappedSource(definition, 0));
    fs.writeFileSync(path.join(tempDir, other), cappedSource(
      'function unrelatedLookup() { return "independent evidence"; }', 2,
    ));
    const config = parseConfig({
      include: [target, other],
      indexing: {
        mode: "structural", watchFiles: false, autoIndex: false, requireProjectMarker: false,
        maxChunksPerFile: 2, fallbackToTextOnMaxChunks: true,
      },
      search: { fusionStrategy: "rrf", rerankTopN: 1, minScore: 0.97, includeContext: false },
    });
    const indexer = new Indexer(tempDir, config, "opencode");
    _indexers.push(indexer);
    const search = (limit: number, chunkType: string | null = "function", trace?: (trace: SearchTrace) => void) =>
      indexer.search(query, limit, {
        filterByBranch: false, metadataOnly: true, chunkType: chunkType ?? undefined, trace,
      });
    const withExpression = (name: string) =>
      `export function sharedLookup() { const run = function ${name}() { return "private binding body"; }; return run(); }`;

    writeTarget(withExpression("independent"));
    await indexer.index();
    const baseline = await search(2);
    expect(baseline.map(({ name, chunkType }) => [name, chunkType])).toEqual([
      ["sharedLookup", "function_declaration"], ["unrelatedLookup", "function_declaration"],
    ]);

    writeTarget(withExpression("sharedLookup"));
    await indexer.index();
    const traces: SearchTrace[] = [];
    const unfiltered = await search(3, null, (trace) => traces.push(trace));
    expect(traces[0]?.tieredCandidates).toEqual([]);
    expect(unfiltered.map(({ name, chunkType }) => [name, chunkType])).toEqual([
      ["sharedLookup", "function_declaration"], ["sharedLookup", "function"],
      ["unrelatedLookup", "function_declaration"],
    ]);
    const db = new Database(path.join((await indexer.getStatus()).indexPath, "codebase.db"));
    try {
      const rows = db.getSymbolsByName("sharedLookup");
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map(({ filePath, startLine, endLine }) => `${filePath}:${startLine}:${endLine}`)).size).toBe(1);
      expect(traces[0]?.finalCandidates.slice(0, 2).map(({ id }) => id).sort()).toEqual(rows.map(({ id }) => id).sort());
      expect(db.getChunksByName("sharedLookup")).toEqual([]);
    } finally {
      db.close();
    }
    expect(await search(2, null)).toEqual(unfiltered.slice(0, 2));
    expect.soft(await search(2)).toEqual(baseline);
    expect.soft(await search(2.5)).toEqual(baseline);
    expect.soft(await search(3)).toEqual([...baseline, unfiltered[1]]);

    fs.appendFileSync(path.join(tempDir, target), "// Edited after indexing; symbol IDs cannot authenticate this input.\n");
    expect(await search(2)).toEqual(unfiltered.slice(0, 2));

    writeTarget('export default (function sharedLookup() { return "private binding body"; });');
    await indexer.index();
    const alias = await search(3);
    expect(alias).toEqual(await search(3, null));
    expect(alias.map(({ name, chunkType }) => [name, chunkType])).toEqual([
      ["sharedLookup", "function"], ["unrelatedLookup", "function_declaration"],
    ]);

    writeTarget('function sharedLookup() { return 1; } const run = function sharedLookup() { return 2; };');
    await indexer.index();
    const independent = await search(3, null);
    expect(independent.filter(({ name }) => name === "sharedLookup").map(({ chunkType }) => chunkType).sort())
      .toEqual(["function", "function_declaration"]);
    expect(await search(3)).toEqual(independent);
  });

  it("keeps an unrelated result ahead of a same-range symbol-only partner in source-intent tiering", async () => {
    const target = "app/indexer/collision.ts";
    const other = "app/indexer/other.ts";
    const query = "implementation of sharedLookup";
    const writeTarget = (definition: string) => {
      // Keep native symbols from the middle while retaining only edge chunks.
      const source = Array.from({ length: 30 }, (_, index) => index === 15 ? definition
        : `export function filler_${index}() {\n  const value = ${index};\n  return value;\n}`,
      ).join("\n\n") + "\n";
      fs.writeFileSync(path.join(tempDir, target), source);
    };
    const withExpression = (name: string) =>
      `export function sharedLookup() { const run = function ${name}() { return "private binding body"; }; return run(); }`;
    fs.writeFileSync(path.join(tempDir, other),
      'function unrelatedLookup() { return "sharedLookup implementation"; }\n');
    const indexer = new Indexer(tempDir, parseConfig({
      include: [target, other],
      indexing: {
        mode: "structural", watchFiles: false, autoIndex: false, requireProjectMarker: false,
        maxChunksPerFile: 2, fallbackToTextOnMaxChunks: true,
      },
      search: { fusionStrategy: "rrf", rerankTopN: 1, minScore: 0, includeContext: false },
    }), "opencode");
    _indexers.push(indexer);
    const search = (limit: number, chunkType?: string, trace?: (trace: SearchTrace) => void) =>
      indexer.search(query, limit, { filterByBranch: false, metadataOnly: true, chunkType, trace });

    writeTarget(withExpression("independent"));
    await indexer.index();
    const baseline = await search(2);
    expect(await search(2, "function")).toEqual(baseline);
    expect(baseline.map(({ name, chunkType, score }) => [name, chunkType, score])).toEqual([
      ["sharedLookup", "function_declaration", 0.99], ["unrelatedLookup", "function_declaration", 0.5],
    ]);

    writeTarget(withExpression("sharedLookup"));
    await indexer.index();
    const traces: SearchTrace[] = [];
    const [winner, partner, unrelated] = await search(3, undefined, (trace) => traces.push(trace));
    const pair = [winner, partner];
    expect(pair).toEqual(expect.arrayContaining([
      baseline[0],
      expect.objectContaining({ name: "sharedLookup", chunkType: "function", score: baseline[0].score }),
    ]));
    expect(unrelated).toEqual(baseline[1]);
    expect(await search(2)).toEqual(pair);
    // Both rows are eligible; which one leads is the existing symbol-lane tie-break.
    const expected = [winner, baseline[1]];

    const db = new Database(path.join((await indexer.getStatus()).indexPath, "codebase.db"));
    try {
      const rows = db.getSymbolsByName("sharedLookup");
      expect(rows).toHaveLength(2);
      expect(rows.map(({ kind }) => kind).sort()).toEqual(["function", "function_declaration"]);
      expect(new Set(rows.map(({ filePath, startLine, endLine }) => `${filePath}:${startLine}:${endLine}`)).size).toBe(1);
      expect(db.getChunksByName("sharedLookup")).toEqual([]);
      expect(db.getChunksByFile(rows[0].filePath).some(({ startLine, endLine }) =>
        startLine <= rows[0].startLine && endLine >= rows[0].endLine)).toBe(false);
      expect(traces[0]?.tieredCandidates.slice(0, 2).map(({ id }) => id).sort()).toEqual(rows.map(({ id }) => id).sort());
    } finally {
      db.close();
    }

    expect.soft(await search(2, "function")).toEqual(expected);
    expect.soft(await search(2.5, "function")).toEqual(expected);
    expect.soft(await search(3, "function")).toEqual([...expected, partner]);

    fs.appendFileSync(path.join(tempDir, target), "// Edited after indexing; symbol IDs cannot authenticate this input.\n");
    expect(await search(2, "function")).toEqual(pair);

    writeTarget('export default (function sharedLookup() { return "private binding body"; });');
    await indexer.index();
    const alias = await search(3, "function");
    expect(alias).toEqual(await search(3));
    expect(alias.map(({ name, chunkType }) => [name, chunkType])).toEqual([
      ["sharedLookup", "function"], ["unrelatedLookup", "function_declaration"],
    ]);
  });

  it.each(["diversity", "conceptual RRF", "external reranker"] as const)(
    "keeps baseline %s with an authenticated collision",
    async (mode) => {
      const query = mode === "conceptual RRF" ? "prevent concurrent lock contention" : "examples for comparable code";
      fs.writeFileSync(path.join(tempDir, "app/indexer/alpha.ts"),
        `export function shared() { const run = function shared() { return "private binding body ${query}"; }; return run(); }\n`
        + `\nfunction laterAlpha() { return "${mode === "conceptual RRF" ? "semantic-only independent evidence" : query}"; }\n`);
      fs.writeFileSync(path.join(tempDir, "app/indexer/beta.ts"),
        `function firstBeta() { return "${query}"; }\n\nfunction prevent() { return "${query}"; }\n`);
      const shortlists: string[][] = [];
      fetchSpy.mockImplementation(async (url, init) => {
        if (String(url).endsWith("/rerank")) {
          const { documents } = JSON.parse(String(init?.body)) as { documents: string[] };
          shortlists.push(documents);
          return Response.json({ results: [...documents.keys()].reverse().map((index) => ({ index, relevance_score: 0.1 })) });
        }
        const { input } = JSON.parse(String(init?.body)) as { input: string[] };
        return Response.json({ data: input.map((text) => ({
          embedding: text === query || text.includes("export function") ? [1, 0, 0, 0]
            : text.includes("firstBeta") ? [0.96, 0.28, 0, 0]
            : text.includes("private binding body") ? [0.8, 0.6, 0, 0]
            : text.includes("laterAlpha") ? [0.6, 0.8, 0, 0] : [0.28, 0.96, 0, 0],
        })) });
      });
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
        include: ["app/indexer/alpha.ts", "app/indexer/beta.ts"],
        indexing: { watchFiles: false, autoIndex: false, requireProjectMarker: false },
        search: {
          fusionStrategy: mode === "conceptual RRF" ? "rrf" : "weighted",
          hybridWeight: 0, rrfK: 60, rerankTopN: 1, minScore: 0, includeContext: false,
        },
        reranker: {
          enabled: mode === "external reranker", provider: "custom", model: "fixture",
          baseUrl: "https://rerank.example/v1", topN: 3,
        },
      });
      const indexer = new Indexer(tempDir, config, "opencode");
      _indexers.push(indexer);
      await indexer.index();

      const traces: SearchTrace[] = [];
      const search = (chunkType?: string) => indexer.search(query, 10, {
        filterByBranch: false, metadataOnly: true, prioritizeSourcePaths: mode === "conceptual RRF",
        chunkType, trace: (trace) => traces.push(trace),
      });
      const baseline = await search();
      const baselineShortlists = shortlists.splice(0);
      expect(baseline.map(({ name }) => name).sort()).toEqual(["firstBeta", "laterAlpha", "prevent", "shared"]);
      if (mode === "diversity") {
        expect(baseline.map(({ name }) => name)).toEqual(["shared", "firstBeta", "laterAlpha", "prevent"]);
      } else if (mode === "conceptual RRF") {
        const { hybridCandidates, tieredCandidates } = traces[0];
        expect(tieredCandidates.find(({ name }) => name === "laterAlpha")?.score)
          .not.toBe(hybridCandidates.find(({ name }) => name === "laterAlpha")?.score);
      } else {
        expect(baselineShortlists.map((documents) => documents.length)).toEqual([3]);
      }

      const partnerKind = baseline.find(({ name }) => name === "shared")?.chunkType === "export_statement"
        ? "function" : "export_statement";
      expect.soft(await search("function")).toEqual([
        ...baseline,
        expect.objectContaining({ name: "shared", chunkType: partnerKind }),
      ]);
      expect.soft(shortlists).toEqual(baselineShortlists);
      const { finalCandidates: _before, ...baselineStages } = traces[0];
      const { finalCandidates: _after, ...filteredStages } = traces[1];
      expect.soft(filteredStages).toEqual(baselineStages);
    },
  );

  it.each(["weighted", "rrf", "reranker success", "reranker failure"] as const)(
    "keeps baseline search scores, ordering and truncation (%s)",
    async (mode) => {
      const query = "prevent concurrent processes from changing shared state";
      fs.writeFileSync(path.join(tempDir, "app/indexer/wrapper.ts"),
        `export function outer() {\n  const run = function outer() { return "inline marker"; };\n  console.log("${query}");\n}\n`);
      fs.writeFileSync(path.join(tempDir, "app/indexer/independent.ts"),
        `function independentOne() { return "${query}"; }\n\n`
        + 'function independentTwo() { return "other evidence about process coordination"; }\n');
      const shortlists: string[][] = [];
      fetchSpy.mockImplementation(async (url, init) => {
        if (String(url).endsWith("/rerank")) {
          const { documents } = JSON.parse(String(init?.body)) as { documents: string[] };
          shortlists.push(documents);
          if (mode === "reranker failure") return new Response(null, { status: 500 });
          return Response.json({ results: [...documents.keys()].reverse().map((index) => ({ index, relevance_score: 0.1 })) });
        }
        const { input } = JSON.parse(String(init?.body)) as { input: string[] };
        return Response.json({ data: input.map((text) => ({
          embedding: text === query || text.includes("export function outer") ? [1, 0, 0, 0]
            : text.includes("inline marker") ? [0.8, 0.6, 0, 0] : [0.6, 0.8, 0, 0],
        })) });
      });
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
        include: ["app/indexer/wrapper.ts", "app/indexer/independent.ts"],
        indexing: { watchFiles: false, autoIndex: false, requireProjectMarker: false },
        search: { fusionStrategy: mode === "weighted" ? "weighted" : "rrf", hybridWeight: 0, rrfK: 60, rerankTopN: 4, minScore: 0 },
        reranker: {
          enabled: mode.startsWith("reranker"), provider: "custom", model: "fixture",
          baseUrl: "https://rerank.example/v1", topN: 4,
        },
      });
      const indexer = new Indexer(tempDir, config, "opencode");
      _indexers.push(indexer);
      await indexer.index();

      const options = { filterByBranch: false, metadataOnly: true, prioritizeSourcePaths: true };
      for (const limit of [3, 2]) {
        shortlists.length = 0;
        const baseline = await indexer.search(query, limit, options);
        const baselineShortlists = shortlists.splice(0);
        if (limit === 3) {
          expect(baseline.map(({ name }) => name).sort()).toEqual(["independentOne", "independentTwo", "outer"]);
        }
        expect(baseline).toHaveLength(limit);
        if (mode.startsWith("reranker")) expect(baselineShortlists[0]).toHaveLength(3);
        expect(await indexer.search(query, limit, { ...options, chunkType: "function" })).toEqual(baseline);
        expect(shortlists).toEqual(baselineShortlists);
      }
    },
  );

  it("retains overflow source blocks as consumer-visible conceptual evidence without widening exact lookups", async () => {
    const query = "converter naming policy serialization";
    const sources = [
      {
        path: "app/indexer/Converter.java",
        content: `public class Converter {
  public String encode(String field) {
    // converter naming policy serialization
    return field.toLowerCase();
  }
}
${Array.from({ length: 12 }, (_, index) =>
  `class Filler${index} { public int value() { return ${index}; } }`).join("\n")}
`,
        target: "return field.toLowerCase();",
      },
      {
        path: "app/indexer/Converter.cs",
        content: `public class Converter {
  public string Encode(string field) {
    // converter naming policy serialization
    return field.ToLowerInvariant();
  }
}
${Array.from({ length: 12 }, (_, index) =>
  `class Filler${index} { public int Value() { return ${index}; } }`).join("\n")}
`,
        target: "return field.ToLowerInvariant();",
      },
    ];
    for (const source of sources) {
      fs.writeFileSync(path.join(tempDir, source.path), source.content);
    }
    fs.writeFileSync(path.join(tempDir, "app/indexer/policy.ts"),
      `export function policy() { return "${query}"; }\n`);
    fs.writeFileSync(path.join(tempDir, "tests/policy.test.ts"),
      `export function testPolicy() { return "${query}"; }\n`);
    fs.writeFileSync(path.join(tempDir, "README.md"), `# ${query}\nDocumentation about ${query}.\n`);

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
      indexing: { watchFiles: false, maxChunksPerFile: 2, linesPerChunk: 30, fallbackToTextOnMaxChunks: true },
      search: { maxResults: 20, minScore: 0.01, fusionStrategy: "rrf", rrfK: 60, rerankTopN: 20 },
    });
    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const options = { filterByBranch: false, prioritizeSourcePaths: true };
    const results = await indexer.search(query, 20, options);
    for (const source of sources) {
      expect(results).toContainEqual(expect.objectContaining({
        filePath: path.join(tempDir, source.path),
        chunkType: "block",
        content: expect.stringContaining(source.target),
      }));
    }
    expect(results.every((result) => result.score >= config.search.minScore)).toBe(true);
    expect(results.every((result) =>
      !result.filePath.startsWith(path.join(tempDir, "tests") + path.sep) &&
      result.filePath !== path.join(tempDir, "README.md"))).toBe(true);
    expect(results.some((result) => result.filePath.endsWith("policy.ts") && result.chunkType !== "block")).toBe(true);

    const context = await resolveSearchContext({ query, limit: 20, tokenBudget: 4000 }, {
      lookup: (symbol, limit, scope, exactSymbol, trace) =>
        indexer.search(symbol, limit, { ...scope, definitionIntent: exactSymbol, filterByBranch: false, trace }),
      search: (text, limit, scope, trace, searchOptions) =>
        indexer.search(text, limit, { ...scope, ...searchOptions, filterByBranch: false, trace }),
    });
    expect(context.details?.route).toBe("conceptual");
    for (const source of sources) {
      // Context packs expose locations, not code bodies. Follow the consumer's
      // selected range and assert it contains the actual naming implementation.
      const location = context.details?.results?.find((result) => result.filePath === path.join(tempDir, source.path));
      expect(location?.chunkType).toBe("block");
      expect(context.text).toContain(source.path);
      const evidence = source.content.split("\n").slice((location?.startLine ?? 1) - 1, location?.endLine).join("\n");
      expect(evidence).toContain(source.target);
    }

    for (const source of sources) {
      const fileType = path.extname(source.path).slice(1);
      const scoped = await indexer.search(query, 20, { ...options, fileType, directory: "app/indexer" });
      expect(scoped).toContainEqual(expect.objectContaining({ content: expect.stringContaining(source.target) }));
      expect(scoped.every((result) => result.filePath.endsWith(`.${fileType}`))).toBe(true);
    }
    expect(await indexer.search(query, 20, { ...options, fileType: "java", directory: "tests" })).toEqual([]);
    const testsOnly = await indexer.search(query, 20, { ...options, directory: "tests" });
    expect(testsOnly).toContainEqual(expect.objectContaining({
      filePath: path.join(tempDir, "tests/policy.test.ts"),
    }));
    expect(testsOnly.every((result) => result.filePath.startsWith(path.join(tempDir, "tests")))).toBe(true);
    const documentation = await indexer.search(`documentation ${query}`, 20, { filterByBranch: false });
    expect(documentation.some((result) => result.filePath === path.join(tempDir, "README.md"))).toBe(true);
    const testIntent = await indexer.search(`tests ${query}`, 20, { filterByBranch: false });
    expect(testIntent.some((result) => result.filePath === path.join(tempDir, "tests/policy.test.ts"))).toBe(true);
    const blocksOnly = await indexer.search(query, 20, { ...options, chunkType: "block" });
    expect(blocksOnly.every((result) => result.chunkType === "block" && !result.filePath.endsWith(".md"))).toBe(true);
    for (const exactQuery of ["policy", "`policy`", "where is policy implementation"]) {
      for (const definitionIntent of [false, true]) {
        const exact = await indexer.search(exactQuery, 5, { ...options, definitionIntent });
        expect(exact[0]).toMatchObject({ name: "policy", filePath: path.join(tempDir, "app/indexer/policy.ts") });
        expect(exact.every((result) => result.chunkType !== "block")).toBe(true);
      }
    }
    config.search.minScore = 1;
    const highThreshold = await indexer.search(query, 20, options);
    expect(highThreshold.every((result) => result.score >= 1)).toBe(true);
    expect(highThreshold).toContainEqual(expect.objectContaining({
      filePath: path.join(tempDir, "app/indexer/policy.ts"),
      score: 1,
    }));
  });

  it("returns exact symbols whose semantic chunks were omitted by the per-file cap", async () => {
    const largeFile = path.join(tempDir, "app", "indexer", "large.ts");
    const declarations = Array.from({ length: 30 }, (_, index) =>
      index === 15
        ? `export function cappedExactDefinition() {
  const values = [
    "target",
    "semantic",
    "definition",
    "omitted",
    "from",
    "embedding",
    "chunks",
  ];
  return values.join("-");
}`
        : `export function filler${index}() {
  const value = ${index};
  return value;
}`
    );
    fs.writeFileSync(largeFile, `${declarations.join("\n\n")}\n`, "utf-8");

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
        maxChunksPerFile: 2,
        fallbackToTextOnMaxChunks: true,
      },
      search: {
        maxResults: 10,
        minScore: 0,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const status = await indexer.getStatus();
    const database = new Database(path.join(status.indexPath, "codebase.db"));
    try {
      expect(database.getSymbolsByName("cappedExactDefinition")).toEqual([
        expect.objectContaining({ filePath: "app/indexer/large.ts" }),
      ]);
      expect(database.getChunksByName("cappedExactDefinition")).toHaveLength(0);
    } finally {
      database.close();
    }

    const results = await indexer.search("where is cappedExactDefinition implementation", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    expect(results[0]).toMatchObject({
      filePath: largeFile,
      name: "cappedExactDefinition",
    });
    expect(results[0]?.startLine).toBeGreaterThan(1);
    expect(results[0]?.endLine).toBeGreaterThanOrEqual(results[0]?.startLine ?? 0);
  });

  it("keeps an exact large C# definition ahead of prefix matches", async () => {
    const sourceFile = path.join(tempDir, "app", "indexer", "LargeDefinition.cs");
    const noisyFile = path.join(tempDir, "app", "indexer", "LargeDefinitionProxy.cs");
    fs.writeFileSync(
      sourceFile,
      `public class LargeDefinition {
${Array.from({ length: 120 }, (_, index) => `  public int Value${index} { get; set; }`).join("\n")}
}
`,
      "utf-8",
    );
    fs.writeFileSync(noisyFile, "public class LargeDefinitionProxy { }\n", "utf-8");

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
      indexing: { watchFiles: false, maxChunksPerFile: 2, fallbackToTextOnMaxChunks: true },
      search: { maxResults: 10, minScore: 0 },
    });
    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const results = await indexer.search("LargeDefinition", 5, {
      metadataOnly: true,
      filterByBranch: false,
      definitionIntent: true,
    });

    expect(results[0]).toMatchObject({ filePath: sourceFile, name: "LargeDefinition" });
  });

  it("returns nested class methods that are not standalone semantic chunks", async () => {
    const classFile = path.join(tempDir, "app", "indexer", "service.ts");
    fs.writeFileSync(classFile, `export class Service {
  async getStatus(): Promise<string> {
    return "ready";
  }
}
`, "utf-8");

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: { watchFiles: false },
      search: { maxResults: 10, minScore: 0 },
    });
    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const status = await indexer.getStatus();
    const database = new Database(path.join(status.indexPath, "codebase.db"));
    try {
      expect(database.getSymbolsByName("getStatus")).toEqual([
        expect.objectContaining({ filePath: "app/indexer/service.ts", kind: "method_definition" }),
      ]);
      expect(database.getChunksByName("getStatus")).toHaveLength(0);
    } finally {
      database.close();
    }

    const results = await indexer.search("find the getStatus method definition", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });
    expect(results[0]).toMatchObject({ filePath: classFile, name: "getStatus" });
  });

  it("reparses symbols for unchanged files with stale symbolExtractorVersion metadata and restores nested class methods", async () => {
    const classFile = path.join(tempDir, "app", "indexer", "service.ts");
    const storedClassFile = "app/indexer/service.ts";
    fs.writeFileSync(
      classFile,
      `export class Service {
  getStatus(): string {
    return "ready";
  }
}
`,
      "utf-8",
    );

    const symbolExtractorVersionKey = `index.symbolExtractorVersion.${hashContent("default").slice(0, 24)}`;
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: { watchFiles: false },
      search: { maxResults: 10, minScore: 0 },
    });

    const firstIndexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await firstIndexer.index();

    const firstStatus = await firstIndexer.getStatus();
    const initialDb = new Database(path.join(firstStatus.indexPath, "codebase.db"));
    try {
      const beforeReindex = initialDb.getSymbolsByFile(storedClassFile);
      expect(beforeReindex).toContainEqual(expect.objectContaining({
        filePath: storedClassFile,
        name: "getStatus",
        kind: "method_definition",
      }));
      expect(initialDb.getChunksByName("getStatus")).toHaveLength(0);
    } finally {
      initialDb.close();
    }

    await firstIndexer.close();

    const staleDb = new Database(path.join(firstStatus.indexPath, "codebase.db"));
    try {
      staleDb.deleteSymbolsByFile(storedClassFile);
      staleDb.setMetadata(symbolExtractorVersionKey, "stale");
    } finally {
      staleDb.close();
    }

    const secondIndexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    const embeddingCallsBeforeReindex = fetchSpy.mock.calls.length;
    await secondIndexer.index();

    const secondStatus = await secondIndexer.getStatus();
    const restoredDb = new Database(path.join(secondStatus.indexPath, "codebase.db"));
    try {
      const restoredSymbols = restoredDb.getSymbolsByName("getStatus");
      expect(restoredSymbols).toContainEqual(expect.objectContaining({
        filePath: storedClassFile,
        name: "getStatus",
        kind: "method_definition",
      }));
    } finally {
      restoredDb.close();
    }

    expect(fetchSpy.mock.calls.length).toBe(embeddingCallsBeforeReindex);
  });

  it.each(["hybrid", "structural"] as const)(
    "repairs unchanged Go receiver-method catalogs from the previous extractor in %s mode",
    async (mode) => {
      const storedPath = "counter.go";
      const sourcePath = path.join(tempDir, storedPath);
      const source = [
        "package fixtures",
        "type Counter struct{}",
        "func (counter Counter) Count() int { return 1 }",
        "func (counter *Counter) Reset() {}",
        "",
      ].join("\n");
      fs.writeFileSync(sourcePath, source);
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: {
          baseUrl: "http://localhost:11434/v1",
          model: "mock-embedding-model",
          dimensions: 8,
        },
        include: ["**/*.go"],
        indexing: { mode, watchFiles: false, requireProjectMarker: false },
      });
      const first = new Indexer(tempDir, config, "opencode");
      _indexers.push(first);
      await first.index();
      const status = await first.getStatus();
      await first.close();

      const database = new Database(path.join(status.indexPath, "codebase.db"));
      try {
        const symbols = database.getSymbolsByFile(storedPath);
        const count = symbols.find((symbol) => symbol.name === "Count");
        if (!count) throw new Error("Count declaration missing from fixture catalog");
        database.upsertSymbol({ ...count, name: "int" });
        database.setMetadata(`index.symbolExtractorVersion.${hashContent("default").slice(0, 24)}`, "1");
        expect(database.getSymbolsByName("Count")).toEqual([]);
        expect(database.getSymbolsByName("int")).toContainEqual(expect.objectContaining({
          filePath: storedPath,
          kind: "method_declaration",
        }));
      } finally {
        database.close();
      }

      const reopened = new Indexer(tempDir, config, "opencode");
      _indexers.push(reopened);
      await expect(reopened.getIndexFreshness()).resolves.toMatchObject({
        current: false,
        reason: "migration-required",
      });
      await reopened.index();

      const methods = (await reopened.getCallGraphSymbols())
        .filter((symbol) => symbol.kind === "method_declaration")
        .sort((left, right) => left.startLine - right.startLine);
      expect(methods.map((symbol) => [symbol.name, symbol.startLine, symbol.endLine])).toEqual([
        ["Count", 3, 3],
        ["Reset", 4, 4],
      ]);
      expect(fs.readFileSync(sourcePath, "utf8")).toBe(source);
      await expect(reopened.getIndexFreshness()).resolves.toMatchObject({ current: true });
    },
  );

  it.each(["hybrid", "structural"] as const)(
    "repairs unchanged named function-expression catalogs and chunks only for JS-family files in %s mode",
    async (mode) => {
      const source = "module.exports = function getCallers () {\n  return ['caller-evidence'];\n};\n";
      const extensions = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"];
      const sources = extensions.map((extension) => ({ path: `caller.${extension}`, content: source }));
      for (const file of sources) fs.writeFileSync(path.join(tempDir, file.path), file.content);
      const unrelatedPath = "unrelated.py";
      const unrelatedSource = 'def unrelatedEntry():\n    return "NON_JS_CACHE_SENTINEL"\n';
      fs.writeFileSync(path.join(tempDir, unrelatedPath), unrelatedSource);
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
        include: ["caller.*", unrelatedPath],
        indexing: { mode, watchFiles: false, requireProjectMarker: false },
        search: { minScore: 0 },
      });
      const writer = new Indexer(tempDir, config, "opencode");
      _indexers.push(writer);
      await writer.index();
      const freshExact = await writer.search("getCallers", 1, {
        definitionIntent: "getCallers", filterByBranch: false, fileType: "js",
      });
      expect(freshExact).toEqual([expect.objectContaining({
        name: "getCallers", chunkType: "function", content: expect.stringContaining("return ['caller-evidence']"),
      })]);
      const status = await writer.getStatus();
      await writer.close();

      const database = new Database(path.join(status.indexPath, "codebase.db"));
      const removedIds: string[] = [];
      let unrelatedSymbols: SymbolData[] = [];
      try {
        for (const file of sources) {
          expect(database.getSymbolsByFile(file.path)).toContainEqual(expect.objectContaining({
            name: "getCallers", kind: "function", startLine: 1, startCol: 17, endLine: 3, endCol: 1,
          }));
          const canonical = database.getChunksByFile(file.path).filter((chunk) => chunk.name === "getCallers");
          expect(canonical).toHaveLength(1);
          expect(canonical[0]).toMatchObject({ nodeType: "function", startLine: 1, endLine: 3 });
          removedIds.push(...canonical.map((chunk) => chunk.chunkId));
          const retained = database.getChunksByFile(file.path).filter((chunk) => chunk.name !== "getCallers");
          database.deleteChunksByFile(file.path);
          database.upsertChunksBatch(retained);
          const branches = database.getAllBranches();
          for (const branch of branches) database.addChunksToBranchBatch(branch, retained.map((chunk) => chunk.chunkId));
          database.deleteSymbolsByFile(file.path);
          database.deleteCallEdgesByFile(file.path);
        }
        // A cached non-JS catalog sentinel proves the scoped upgrade never reparses it.
        const unrelated = database.getSymbolsByFile(unrelatedPath).find((symbol) => symbol.name === "unrelatedEntry");
        if (!unrelated) throw new Error("Unrelated-language fixture symbol missing");
        database.upsertSymbol({ ...unrelated, name: "NON_JS_CACHED_SYMBOL" });
        unrelatedSymbols = database.getSymbolsByFile(unrelatedPath);
        database.setMetadata(`index.parser.javascriptVersion.${hashContent("default").slice(0, 24)}`, "1");
        expect(database.getSymbolsByName("getCallers")).toEqual([]);
        expect(database.getChunksByName("getCallers")).toEqual([]);
      } finally {
        database.close();
      }
      if (mode === "hybrid") {
        const vectors = new VectorStore(path.join(status.indexPath, "vectors"), 8);
        vectors.loadStrict();
        const keywords = new InvertedIndex(path.join(status.indexPath, "inverted-index.json"));
        keywords.load();
        for (const id of removedIds) {
          vectors.remove(id);
          keywords.removeChunk(id);
        }
        vectors.save();
        keywords.save();
      }

      const reader = new Indexer(tempDir, config, "opencode");
      _indexers.push(reader);
      await expect(reader.getIndexFreshness()).resolves.toMatchObject({ current: false, reason: "migration-required" });
      fetchSpy.mockClear();
      await reader.index();
      await expect(reader.getIndexFreshness()).resolves.toMatchObject({ current: true });
      const upgraded = new Database(path.join(status.indexPath, "codebase.db"));
      try {
        for (const file of sources) {
          expect(upgraded.getSymbolsByFile(file.path)).toContainEqual(expect.objectContaining({
            name: "getCallers", kind: "function", startLine: 1, startCol: 17, endLine: 3, endCol: 1,
          }));
          expect(upgraded.getChunksByFile(file.path).filter((chunk) => chunk.name === "getCallers")).toEqual([
            expect.objectContaining({ nodeType: "function", startLine: 1, endLine: 3 }),
          ]);
          expect(fs.readFileSync(path.join(tempDir, file.path), "utf8")).toBe(file.content);
        }
        expect(upgraded.getSymbolsByFile(unrelatedPath)).toEqual(unrelatedSymbols);
      } finally {
        upgraded.close();
      }
      expect(fs.readFileSync(path.join(tempDir, unrelatedPath), "utf8")).toBe(unrelatedSource);
      const embedded = fetchSpy.mock.calls.flatMap(([, init]) => {
        const body: unknown = JSON.parse(String(init?.body ?? "{}"));
        if (!body || typeof body !== "object" || !("input" in body) || !Array.isArray(body.input)) return [];
        return body.input.filter((value: unknown): value is string => typeof value === "string");
      });
      expect(embedded.join("\n")).not.toContain("NON_JS_CACHE_SENTINEL");
      await reader.close();

      const reopened = new Indexer(tempDir, config, "opencode");
      _indexers.push(reopened);
      await expect(reopened.getIndexFreshness()).resolves.toMatchObject({ current: true });
      const exact = await reopened.search("getCallers", 1, {
        definitionIntent: "getCallers", filterByBranch: false, fileType: "js",
      });
      expect(exact).toEqual([expect.objectContaining({
        name: "getCallers", chunkType: "function", content: expect.stringContaining("return ['caller-evidence']"),
      })]);
    },
  );

  it.each(["hybrid", "structural"] as const)(
    "repairs unchanged Ruby callable catalogs once without touching unrelated caches in %s mode",
    async (mode) => {
      const names = ["to_date", "build_keys", "map_value", "compile_fn", "registry_tree", "infer_predicate"];
      const sources = names.map((name, index) => ({
        path: `ruby_${index}.rb`,
        content: `module Catalog\n  class Entry${index}\n    def ${name}(value)\n      value\n    end\n  end\nend\n`,
      }));
      for (const source of sources) fs.writeFileSync(path.join(tempDir, source.path), source.content);
      const unrelatedPath = "unchanged.ts";
      fs.writeFileSync(path.join(tempDir, unrelatedPath),
        'export function unchangedEntry() { return "NON_RUBY_CACHE_SENTINEL"; }\n');
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
        indexing: { mode, watchFiles: false, requireProjectMarker: false },
      });
      const writer = new Indexer(tempDir, config, "opencode");
      _indexers.push(writer);
      await writer.index();
      const status = await writer.getStatus();
      await writer.close();
      const versionKey = `index.parser.rubyVersion.${hashContent("default").slice(0, 24)}`;
      const database = new Database(path.join(status.indexPath, "codebase.db"));
      const unrelatedChunks = database.getChunksByFile(unrelatedPath);
      const unrelatedSymbols = database.getSymbolsByFile(unrelatedPath);
      const unrelatedEmbeddings = unrelatedChunks.map((chunk) => database.getEmbedding(chunk.contentHash));
      try {
        const branch = database.getAllBranches()[0];
        if (!branch) throw new Error("Fixture branch catalog missing");
        // The old allowlist persisted Ruby containers but dropped every method.
        for (const source of sources) {
          const containers = database.getSymbolsByFile(source.path)
            .filter((symbol) => symbol.kind === "class" || symbol.kind === "module");
          database.deleteSymbolsByFile(source.path);
          database.upsertSymbolsBatch(containers);
          database.addSymbolsToBranchBatch(branch, containers.map((symbol) => symbol.id));
        }
        database.deleteMetadata(versionKey);
      } finally {
        database.close();
      }

      const reader = new Indexer(tempDir, config, "opencode");
      _indexers.push(reader);
      expect((await reader.getCallGraphSymbols()).filter((symbol) => names.includes(symbol.name))).toEqual([]);
      await expect(reader.getIndexFreshness()).resolves.toMatchObject({ current: false, reason: "migration-required" });
      fetchSpy.mockClear();
      await reader.index();
      await expect(reader.getIndexFreshness()).resolves.toMatchObject({ current: true });
      const upgraded = new Database(path.join(status.indexPath, "codebase.db"));
      try {
        expect(upgraded.getMetadata(versionKey)).toBe("1");
        for (const [index, source] of sources.entries()) {
          expect(upgraded.getSymbolsByFile(source.path)).toContainEqual(expect.objectContaining({
            name: names[index], kind: "method", startLine: 3, startCol: 4, endLine: 5, endCol: 7,
          }));
          expect(fs.readFileSync(path.join(tempDir, source.path), "utf8")).toBe(source.content);
        }
        expect(upgraded.getChunksByFile(unrelatedPath)).toEqual(unrelatedChunks);
        expect(upgraded.getSymbolsByFile(unrelatedPath)).toEqual(unrelatedSymbols);
        expect(unrelatedChunks.map((chunk) => upgraded.getEmbedding(chunk.contentHash))).toEqual(unrelatedEmbeddings);
      } finally {
        upgraded.close();
      }
      const embedded = fetchSpy.mock.calls.flatMap(([, init]) => {
        const body: unknown = JSON.parse(String(init?.body ?? "{}"));
        if (!body || typeof body !== "object" || !("input" in body) || !Array.isArray(body.input)) return [];
        return body.input.filter((value: unknown): value is string => typeof value === "string");
      });
      expect(embedded.join("\n")).not.toContain("NON_RUBY_CACHE_SENTINEL");
      await reader.close();

      const reopened = new Indexer(tempDir, config, "opencode");
      _indexers.push(reopened);
      await expect(reopened.getIndexFreshness()).resolves.toMatchObject({ current: true });
      for (const [index, source] of sources.entries()) {
        const exact = await reopened.search(names[index], 1, {
          definitionIntent: true, fileType: "rb", filterByBranch: false,
        });
        expect(exact).toEqual([expect.objectContaining({
          name: names[index], chunkType: "method", filePath: path.join(tempDir, source.path),
          startLine: 3, endLine: 5, content: source.content.split("\n").slice(2, 5).join("\n"),
        })]);
      }
      const repeatStats = await reopened.index();
      expect(repeatStats.indexedChunks).toBe(0);
    },
  );

  it.each(["hybrid", "structural"] as const)(
    "upgrades unchanged Kotlin text caches into declarations and call edges in %s mode",
    async (mode) => {
      const sources = [
        { path: "CacheProbe.kt", content: "class CacheProbe {\n  val generation = 7\n  fun refreshEntry() = readEntry()\n}\nfun readEntry() = 9\n" },
        { path: "startup.kts", content: "fun scriptSeed() = 11\nfun scriptEntry() = scriptSeed()\nscriptEntry()\n" },
      ];
      for (const source of sources) fs.writeFileSync(path.join(tempDir, source.path), source.content);
      fs.writeFileSync(path.join(tempDir, "unchanged.ts"), 'export function unchangedEntry() { return "NON_KOTLIN_CACHE_SENTINEL"; }\n');
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
        indexing: { mode, watchFiles: false, requireProjectMarker: false },
      });
      const writer = new Indexer(tempDir, config, "opencode");
      _indexers.push(writer);
      await writer.index();
      const status = await writer.getStatus();
      expect(status).toMatchObject({ indexed: true, migrationRequired: false });
      await writer.close();

      const legacyChunks = sources.map((source) => ({
        chunkId: `legacy_kotlin_${source.path}`,
        contentHash: hashContent(source.content),
        filePath: source.path,
        startLine: 1,
        endLine: source.content.trimEnd().split("\n").length,
        nodeType: "block",
        language: "text",
      }));
      const database = new Database(path.join(status.indexPath, "codebase.db"));
      try {
        const branch = database.getAllBranches()[0];
        if (!branch) throw new Error("Fixture branch catalog missing");
        const originalChunkIds = sources.flatMap((source) =>
          database.getChunksByFile(source.path).map((chunk) => chunk.chunkId));
        for (const source of sources) {
          database.deleteChunksByFile(source.path);
          database.deleteSymbolsByFile(source.path);
          database.deleteCallEdgesByFile(source.path);
        }
        database.upsertChunksBatch(legacyChunks);
        database.addChunksToBranchBatch(branch, legacyChunks.map((chunk) => chunk.chunkId));
        database.deleteMetadata(`index.parser.kotlinVersion.${hashContent("default").slice(0, 24)}`);
        if (mode === "hybrid") {
          const vectors = new VectorStore(path.join(status.indexPath, "vectors"), 8);
          vectors.loadStrict();
          const keywords = new InvertedIndex(path.join(status.indexPath, "inverted-index.json"));
          keywords.load();
          for (const id of originalChunkIds) {
            vectors.remove(id);
            keywords.removeChunk(id);
          }
          for (const [index, chunk] of legacyChunks.entries()) {
            vectors.add(chunk.chunkId, Array(8).fill(0.1), {
              filePath: chunk.filePath, startLine: chunk.startLine, endLine: chunk.endLine,
              chunkType: "other", language: "text", hash: chunk.contentHash,
            });
            keywords.addChunk(chunk.chunkId, sources[index].content);
          }
          vectors.save();
          keywords.save();
        }
      } finally {
        database.close();
      }

      const reader = new Indexer(tempDir, config, "opencode");
      _indexers.push(reader);
      expect((await reader.getCallGraphSymbols()).filter((symbol) => symbol.language === "kotlin")).toEqual([]);
      await expect(reader.getIndexFreshness()).resolves.toMatchObject({ current: false, reason: "migration-required" });
      await expect(reader.getStatus()).resolves.toMatchObject({
        indexed: true,
        migrationRequired: true,
        branchReadiness: { state: "ready" },
        compatibility: { compatible: true },
      });
      fetchSpy.mockClear();
      await reader.index();
      const symbols = await reader.getCallGraphSymbols();
      const refresh = symbols.find((symbol) => symbol.name === "refreshEntry");
      const read = symbols.find((symbol) => symbol.name === "readEntry");
      const script = symbols.find((symbol) => symbol.name === "scriptEntry");
      const seed = symbols.find((symbol) => symbol.name === "scriptSeed");
      expect(refresh).toMatchObject({ filePath: path.join(tempDir, "CacheProbe.kt"), kind: "method_declaration", language: "kotlin", startLine: 3, endLine: 3 });
      expect(symbols.find((symbol) => symbol.name === "generation")).toMatchObject({ filePath: path.join(tempDir, "CacheProbe.kt"), kind: "property_declaration", startLine: 2, endLine: 2 });
      expect(script).toMatchObject({ filePath: path.join(tempDir, "startup.kts"), kind: "function_declaration", language: "kotlin", startLine: 2, endLine: 2 });
      if (!refresh || !read || !script || !seed) throw new Error("Migrated callable declarations missing");
      expect(await reader.getCallees(refresh.id)).toContainEqual(expect.objectContaining({
        targetName: "readEntry", toSymbolId: read.id, isResolved: true, line: 3,
      }));
      expect(await reader.getCallees(script.id)).toContainEqual(expect.objectContaining({
        targetName: "scriptSeed", toSymbolId: seed.id, isResolved: true, line: 2,
      }));
      for (const source of sources) expect(fs.readFileSync(path.join(tempDir, source.path), "utf8")).toBe(source.content);
      await expect(reader.getIndexFreshness()).resolves.toMatchObject({ current: true });
      await expect(reader.getStatus()).resolves.toMatchObject({ indexed: true, migrationRequired: false });
      if (mode === "hybrid") {
        const embedded = fetchSpy.mock.calls.flatMap(([, init]) => {
          const body: unknown = JSON.parse(String(init?.body ?? "{}"));
          if (!body || typeof body !== "object" || !("input" in body) || !Array.isArray(body.input)) return [];
          return body.input.filter((value: unknown): value is string => typeof value === "string");
        });
        expect(embedded.join("\n")).not.toContain("NON_KOTLIN_CACHE_SENTINEL");
      }
      const upgraded = new Database(path.join(status.indexPath, "codebase.db"));
      try {
        for (const source of sources) {
          expect(upgraded.getChunksByFile(source.path).map((chunk) => chunk.language)).not.toContain("text");
          expect(upgraded.getChunksByFile(source.path).map((chunk) => chunk.chunkId)).not.toContain(`legacy_kotlin_${source.path}`);
        }
      } finally {
        upgraded.close();
      }
      await reader.close();
      const reopened = new Indexer(tempDir, config, "opencode");
      _indexers.push(reopened);
      await expect(reopened.getStatus()).resolves.toMatchObject({ indexed: true, migrationRequired: false });
      await expect(reopened.getIndexFreshness()).resolves.toMatchObject({ current: true });
      const definitions = await reopened.search("refreshEntry", 1, {
        definitionIntent: true, fileType: "kt", filterByBranch: false,
      });
      expect(definitions).toEqual([expect.objectContaining({
        name: "refreshEntry", chunkType: "method_declaration", startLine: 3, endLine: 3,
      })]);
    },
  );

  describe.each(["search", "reranker", "similar"] as const)("sanitized SVG retrieval through %s", (surface) => {
    it.each([
      { separator: "", maxChunksPerFile: 100, contextLines: 0 },
      { separator: "\n", maxChunksPerFile: 1, contextLines: 3 },
    ])("preserves semantic content after reopening ($maxChunksPerFile chunks, $contextLines context lines)", async ({ separator, maxChunksPerFile, contextLines }) => {
      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
        include: [],
        additionalInclude: ["**/*.svg", "**/*.SVG"],
        indexing: { watchFiles: false, maxChunksPerFile, fallbackToTextOnMaxChunks: true },
        search: { maxResults: 20, minScore: 0, includeContext: true, contextLines },
        reranker: { enabled: surface === "reranker", provider: "custom", model: "mock-reranker", baseUrl: "https://rerank.example/v1", topN: 20 },
      });
      const files = ["first.svg", "second.SVG"].map((filePath, index) => ({
        path: filePath,
        content: [
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="VIEWBOX_NOISE">',
          `<title>Quarterly revenue title ${index}</title>`,
          '<g aria-hidden="true"><text>HIDDEN_NOISE</text></g>',
          '<text style="display:none">DISPLAY_NOISE</text>',
          '<path d="GEOMETRY_NOISE" />',
          `<text x="COORD_NOISE">Quarterly revenue visible ${index}</text>`,
          '</svg>',
        ].join(separator),
      }));
      for (const file of files) fs.writeFileSync(path.join(tempDir, file.path), file.content);
      const expectedChunks = parseFiles(files, config.indexing.linesPerChunk, maxChunksPerFile)
        .flatMap((file) => file.chunks);
      expect(expectedChunks.length).toBeGreaterThanOrEqual(2);
      const writer = new Indexer(tempDir, config, "opencode");
      _indexers.push(writer);
      await writer.index();
      await writer.close();
      const reader = new Indexer(tempDir, config, "opencode");
      _indexers.push(reader);

      const embeddingFetch = fetchSpy.getMockImplementation()!;
      const outgoingDocuments: string[] = [];
      fetchSpy.mockImplementation(async (url, init) => {
        if (String(url).endsWith("/rerank")) {
          const body = JSON.parse(String(init?.body)) as { documents: string[] };
          outgoingDocuments.push(...body.documents);
          return new Response(JSON.stringify({ results: body.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.01 })) }));
        }
        return embeddingFetch(url, init);
      });

      const results = surface === "similar"
        ? await reader.findSimilar("Quarterly revenue", 20, { filterByBranch: false })
        : await reader.search("quarterly revenue", 20, { filterByBranch: false, contextLines });
      expect(results.length).toBeGreaterThanOrEqual(2);
      const contents = surface === "reranker"
        ? outgoingDocuments.map((document) => document.split("snippet:\n")[1])
        : results.map((result) => result.content);
      expect(contents.length).toBeGreaterThanOrEqual(2);
      for (const content of contents) {
        expect(content).toContain("Quarterly revenue");
        expect(content).not.toContain("NOISE");
        expect(expectedChunks.map((chunk) => chunk.content)).toContain(content);
      }
      if (surface !== "reranker") {
        for (const result of results) {
          expect(expectedChunks).toContainEqual(expect.objectContaining({
            content: result.content, startLine: result.startLine, endLine: result.endLine,
          }));
        }
      }

      // A later request must neither reuse stale semantic text nor fall back to
      // raw source when an indexed chunk changes or the document becomes invalid.
      fs.writeFileSync(path.join(tempDir, files[0].path), '<svg><text>CHANGED_NOISE</text></svg>');
      fs.writeFileSync(path.join(tempDir, files[1].path), '<svg><text>MALFORMED_NOISE');
      outgoingDocuments.length = 0;
      const staleResults = surface === "similar"
        ? await reader.findSimilar("Quarterly revenue", 20, { filterByBranch: false })
        : await reader.search("quarterly revenue", 20, { filterByBranch: false, contextLines });
      expect(staleResults.length).toBeGreaterThanOrEqual(2);
      const staleContents = surface === "reranker"
        ? outgoingDocuments.map((document) => document.split("snippet:\n")[1])
        : staleResults.map((result) => result.content);
      expect(staleContents.length).toBeGreaterThanOrEqual(2);
      for (const content of staleContents) {
        expect(content).toBe(surface === "reranker" ? "[unavailable]" : "[Markup content unavailable; reindex the file]");
      }
    });
  });

  it("preserves generator callees when a later indexing batch imports the generator", async () => {
    fs.writeFileSync(path.join(tempDir, "a-generator.ts"), [
      "export function* generateRecords() {",
      "  yield readRecord();",
      "}",
      "function readRecord() { return 42; }",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(tempDir, "z-consumer.ts"), [
      'import { generateRecords } from "./a-generator.js";',
      "export function consumeRecords() { return generateRecords(); }",
      "",
    ].join("\n"));
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-embedding-model", dimensions: 8 },
      include: ["a-generator.ts", "z-consumer.ts"],
      indexing: { watchFiles: false },
    });
    const indexer = new Indexer(tempDir, config, "opencode", {
      fileBatchLimits: { maxFiles: 1, maxBytes: 1024 * 1024 },
    });
    _indexers.push(indexer);
    await indexer.index();
    const symbols = await indexer.getSymbolsForBranch();
    const generator = symbols.find((symbol) => symbol.name === "generateRecords")!;
    const helper = symbols.find((symbol) => symbol.name === "readRecord")!;
    const consumer = symbols.find((symbol) => symbol.name === "consumeRecords")!;
    expect(await indexer.getCallees(consumer.id)).toEqual([
      expect.objectContaining({ targetName: generator.name, toSymbolId: generator.id, isResolved: true }),
    ]);
    expect(await indexer.getCallees(generator.id)).toEqual([
      expect.objectContaining({ targetName: helper.name, toSymbolId: helper.id, isResolved: true, line: 2 }),
    ]);

    const status = await indexer.getStatus();
    const legacyDatabase = new Database(path.join(status.indexPath, "codebase.db"));
    try {
      legacyDatabase.deleteCallEdgesByFile("a-generator.ts");
      legacyDatabase.setMetadata(`index.callGraphResolutionVersion.${hashContent("default").slice(0, 24)}`, "10");
    } finally {
      legacyDatabase.close();
    }
    await expect(indexer.getIndexFreshness()).resolves.toMatchObject({ current: false, reason: "migration-required" });
    const embeddingCallsBeforeMigration = fetchSpy.mock.calls.length;
    await indexer.index();
    expect(await indexer.getCallees(generator.id)).toEqual([
      expect.objectContaining({ targetName: helper.name, toSymbolId: helper.id, isResolved: true, line: 2 }),
    ]);
    expect(fetchSpy.mock.calls.length).toBe(embeddingCallsBeforeMigration);

    fs.appendFileSync(path.join(tempDir, "z-consumer.ts"), "export function consumeAgain() { return generateRecords(); }\n");
    await indexer.index();
    expect(await indexer.getCallees(generator.id)).toEqual([
      expect.objectContaining({ targetName: helper.name, toSymbolId: helper.id, isResolved: true, line: 2 }),
    ]);
  });

  it("migrates unchanged JavaScript-family chunks, symbols, and generator call edges incrementally", async () => {
    const generatorSource = [
      'import { readRecord } from "./helper.js";',
      "export function* generateRecords() {",
      "  yield readRecord();",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(tempDir, "generator.ts"), generatorSource);
    fs.writeFileSync(path.join(tempDir, "helper.ts"), "export function readRecord() { return 42; }\n");
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      include: ["generator.ts", "helper.ts"],
      indexing: { watchFiles: false },
      search: { minScore: 0 },
    });
    const writer = new Indexer(tempDir, config, "opencode");
    _indexers.push(writer);
    await writer.index();
    const status = await writer.getStatus();
    await writer.close();
    const versionKey = `index.parser.javascriptVersion.${hashContent("default").slice(0, 24)}`;
    const legacyDatabase = new Database(path.join(status.indexPath, "codebase.db"));
    try {
      legacyDatabase.upsertChunksBatch(legacyDatabase.getChunksByFile("generator.ts").map((chunk) => ({
        ...chunk,
        name: undefined,
        nodeType: "export_statement",
      })));
      legacyDatabase.deleteSymbolsByFile("generator.ts");
      legacyDatabase.deleteMetadata(versionKey);
    } finally {
      legacyDatabase.close();
    }

    const reader = new Indexer(tempDir, config, "opencode");
    _indexers.push(reader);
    expect((await reader.getSymbolsForBranch()).some((symbol) => symbol.name === "generateRecords")).toBe(false);
    await expect(reader.getIndexFreshness()).resolves.toEqual({
      readable: true,
      current: false,
      reason: "migration-required",
    });
    await reader.index();
    expect(fs.readFileSync(path.join(tempDir, "generator.ts"), "utf8")).toBe(generatorSource);
    const symbols = await reader.getSymbolsForBranch();
    const generator = symbols.find((symbol) => symbol.name === "generateRecords")!;
    const helper = symbols.find((symbol) => symbol.name === "readRecord")!;
    expect(generator).toMatchObject({ kind: "function_declaration", startLine: 2, endLine: 4 });
    expect(await reader.getCallees(generator.id)).toEqual([
      expect.objectContaining({
        fromSymbolId: generator.id,
        targetName: "readRecord",
        toSymbolId: helper.id,
        isResolved: true,
        line: 3,
      }),
    ]);
    const results = await reader.search("generateRecords", 5, {
      metadataOnly: true,
      definitionIntent: true,
    });
    expect(results[0]).toMatchObject({ name: "generateRecords", startLine: 2, endLine: 4 });
    const migratedDatabase = Database.openReadOnly(path.join(status.indexPath, "codebase.db"));
    try {
      expect(migratedDatabase.getChunksByName("generateRecords")).toEqual([
        expect.objectContaining({ filePath: "generator.ts", nodeType: "function_declaration" }),
      ]);
    } finally {
      migratedDatabase.close();
    }
    await expect(reader.getIndexFreshness()).resolves.toEqual({
      readable: true,
      current: true,
      reason: "current",
    });
  });

  it("indexes sanitized SVG chunks and reparses unchanged markup after a parser upgrade", async () => {
    const svgFile = path.join(tempDir, "diagram.svg");
    const geometryOnlySvgFile = path.join(tempDir, "geometry-only.svg");
    const xmlFile = path.join(tempDir, "service.xml");
    fs.writeFileSync(
      svgFile,
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" aria-label="Accessible diagram" viewBox="VIEWBOX_NOISE" data-layer="LAYER_NOISE">
  <title>Diagram title</title>
  <desc>Diagram description</desc>
  <defs><title>DEFS_TEXT_NOISE</title></defs>
  <g aria-hidden="true"><text>ARIA_HIDDEN_TEXT_NOISE</text></g>
  <text style="display:none">DISPLAY_NONE_TEXT_NOISE</text>
  <style>.STYLE_NOISE { fill: red; }</style>
  <g id="LAYER_NOISE" fill="FILL_NOISE" stroke="STROKE_NOISE" inkscape:groupmode="layer" inkscape:label="INKSCAPE_LAYER_NOISE">
    <path d="PATH_NOISE" />
    <text x="COORD_NOISE">Visible sales <tspan>2026</tspan></text>
    <circle aria-description="Current marker" cx="COORD_NOISE" />
  </g>
</svg>`,
      "utf-8",
    );
    fs.writeFileSync(
      geometryOnlySvgFile,
      '<svg xmlns="http://www.w3.org/2000/svg"><path d="GEOMETRY_ONLY_NOISE" fill="red"/></svg>',
      "utf-8",
    );
    fs.writeFileSync(
      xmlFile,
      `<service environment="production">
  <display-name>Billing API</display-name>
  <endpoint method="POST">/payments</endpoint>
</service>`,
      "utf-8",
    );

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      include: [],
      additionalInclude: ["**/*.svg", "**/*.xml"],
      indexing: {
        watchFiles: false,
        maxChunksPerFile: 1,
        fallbackToTextOnMaxChunks: true,
      },
      search: { maxResults: 10, minScore: 0 },
    });
    const markupVersionKey = `index.parser.markupVersion.${hashContent("default").slice(0, 24)}`;
    const firstIndexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    const firstStats = await firstIndexer.index();

    expect(firstStats.indexedChunks).toBe(2);
    expect(firstStats.parseFailures).toEqual([]);
    const embeddedText = fetchSpy.mock.calls.flatMap(([, init]) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      return body.input ?? [];
    }).join("\n");
    expect(embeddedText).toContain("Visible sales 2026");
    expect(embeddedText).toContain('service/endpoint [method="POST"]: /payments');
    expect(embeddedText).not.toContain("PATH_NOISE");
    expect(embeddedText).not.toContain("COORD_NOISE");
    expect(embeddedText).not.toContain("STYLE_NOISE");
    expect(embeddedText).not.toContain("LAYER_NOISE");
    expect(embeddedText).not.toContain("VIEWBOX_NOISE");
    expect(embeddedText).not.toContain("FILL_NOISE");
    expect(embeddedText).not.toContain("STROKE_NOISE");
    expect(embeddedText).not.toContain("INKSCAPE_LAYER_NOISE");
    expect(embeddedText).not.toContain("GEOMETRY_ONLY_NOISE");
    expect(embeddedText).not.toContain("DEFS_TEXT_NOISE");
    expect(embeddedText).not.toContain("ARIA_HIDDEN_TEXT_NOISE");
    expect(embeddedText).not.toContain("DISPLAY_NONE_TEXT_NOISE");

    const svgResults = await firstIndexer.search("Visible sales 2026", 5, {
      metadataOnly: true,
      filterByBranch: false,
      fileType: "svg",
    });
    expect(svgResults[0]?.filePath).toContain("diagram.svg");
    const xmlResults = await firstIndexer.search("POST payments", 5, {
      metadataOnly: true,
      filterByBranch: false,
      fileType: "xml",
    });
    expect(xmlResults[0]?.filePath).toContain("service.xml");
    const xmlContentResults = await firstIndexer.search("POST payments", 5, {
      filterByBranch: false,
      fileType: "xml",
      contextLines: 3,
    });
    expect(xmlContentResults[0]?.content).toBe(
      parseFiles([{ path: "service.xml", content: fs.readFileSync(xmlFile, "utf-8") }], config.indexing.linesPerChunk, 1)[0].chunks[0].content,
    );

    const firstStatus = await firstIndexer.getStatus();
    await firstIndexer.close();
    const legacyChunks = [
      {
        chunkId: "legacy_svg_line_chunk",
        contentHash: hashContent(fs.readFileSync(svgFile, "utf-8")),
        filePath: "diagram.svg",
        startLine: 1,
        endLine: 11,
        nodeType: "block",
        language: "text",
        content: fs.readFileSync(svgFile, "utf-8"),
      },
      {
        chunkId: "legacy_xml_line_chunk",
        contentHash: hashContent(fs.readFileSync(xmlFile, "utf-8")),
        filePath: "service.xml",
        startLine: 1,
        endLine: 4,
        nodeType: "block",
        language: "text",
        content: fs.readFileSync(xmlFile, "utf-8"),
      },
    ];
    const staleDatabase = new Database(path.join(firstStatus.indexPath, "codebase.db"));
    try {
      const originalChunkIds = [
        ...staleDatabase.getChunksByFile("diagram.svg"),
        ...staleDatabase.getChunksByFile("service.xml"),
      ].map((chunk) => chunk.chunkId);
      const branchKey = staleDatabase.getAllBranches()[0];
      expect(branchKey).toBeDefined();

      staleDatabase.deleteChunksByFile("diagram.svg");
      staleDatabase.deleteChunksByFile("service.xml");
      staleDatabase.upsertChunksBatch(legacyChunks.map(({ content: _content, ...chunk }) => chunk));
      staleDatabase.addChunksToBranchBatch(
        branchKey!,
        legacyChunks.map((chunk) => chunk.chunkId),
      );
      staleDatabase.deleteMetadata(markupVersionKey);

      const vectorStore = new VectorStore(path.join(firstStatus.indexPath, "vectors"), 8);
      vectorStore.loadStrict();
      for (const chunkId of originalChunkIds) {
        vectorStore.remove(chunkId);
      }
      for (const [index, chunk] of legacyChunks.entries()) {
        vectorStore.add(chunk.chunkId, Array(8).fill((index + 1) / 10), {
          filePath: chunk.filePath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          chunkType: "other",
          language: chunk.language,
          hash: chunk.contentHash,
        });
      }
      vectorStore.save();

      const invertedIndex = new InvertedIndex(
        path.join(firstStatus.indexPath, "inverted-index.json"),
      );
      invertedIndex.load();
      for (const chunkId of originalChunkIds) {
        invertedIndex.removeChunk(chunkId);
      }
      for (const chunk of legacyChunks) {
        invertedIndex.addChunk(chunk.chunkId, chunk.content);
      }
      invertedIndex.save();
    } finally {
      staleDatabase.close();
    }

    const legacyReader = new Indexer(tempDir, config, "opencode");
    _indexers.push(legacyReader);
    const legacyResults = await legacyReader.search("Visible sales 2026", 5, {
      filterByBranch: false,
      fileType: "svg",
      contextLines: 0,
    });
    expect(legacyResults.length).toBeGreaterThan(0);
    expect(legacyResults.every((result) => result.content === "[Markup content unavailable; reindex the file]")).toBe(true);
    await legacyReader.close();

    const embeddingCallsBeforeReindex = fetchSpy.mock.calls.length;
    const secondIndexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await secondIndexer.index();
    const restoredDatabase = new Database(path.join(firstStatus.indexPath, "codebase.db"));
    try {
      expect(restoredDatabase.getChunksByFile("diagram.svg")).toEqual([
        expect.objectContaining({ language: "svg", nodeType: "element" }),
      ]);
      expect(restoredDatabase.getChunksByFile("service.xml")).toEqual([
        expect.objectContaining({ language: "xml", nodeType: "element" }),
      ]);
      expect(restoredDatabase.getChunk("legacy_svg_line_chunk")).toBeNull();
      expect(restoredDatabase.getChunk("legacy_xml_line_chunk")).toBeNull();
      expect(restoredDatabase.getMetadata(markupVersionKey)).toBe("1");
    } finally {
      restoredDatabase.close();
    }
    const migratedVectorStore = new VectorStore(path.join(firstStatus.indexPath, "vectors"), 8);
    migratedVectorStore.loadStrict();
    expect(migratedVectorStore.getAllKeys()).not.toContain("legacy_svg_line_chunk");
    expect(migratedVectorStore.getAllKeys()).not.toContain("legacy_xml_line_chunk");
    const migratedInvertedIndex = new InvertedIndex(
      path.join(firstStatus.indexPath, "inverted-index.json"),
    );
    migratedInvertedIndex.load();
    expect(migratedInvertedIndex.hasChunk("legacy_svg_line_chunk")).toBe(false);
    expect(migratedInvertedIndex.hasChunk("legacy_xml_line_chunk")).toBe(false);
    expect(fetchSpy.mock.calls.length).toBe(embeddingCallsBeforeReindex);
  });

  it("keeps global-scope database paths absolute", async () => {
    const sourceFile = path.join(tempDir, "app", "indexer", "index.ts");
    const indexPath = path.join(tempDir, "global-index");
    const config = parseConfig({
      embeddingProvider: "custom",
      scope: "global",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: { watchFiles: false },
      search: { maxResults: 10, minScore: 0 },
    });
    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode", { indexPath })) - 1];
    await indexer.index();

    const database = new Database(path.join(indexPath, "codebase.db"));
    try {
      expect(database.getSymbolsByName("rankHybridResults")).toContainEqual(
        expect.objectContaining({ filePath: sourceFile }),
      );
    } finally {
      database.close();
    }

    const results = await indexer.search("where is rankHybridResults implementation", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });
    expect(results[0]?.filePath).toBe(sourceFile);
  });

  it("does not rescue capped symbols from another branch", () => {
    const database = new Database(path.join(tempDir, "branch-symbols.db"));
    try {
      const symbol = {
        id: "sym_feature_only",
        filePath: path.join(tempDir, "app", "feature.ts"),
        name: "featureOnlyCappedDefinition",
        kind: "export_statement",
        startLine: 31,
        startCol: 0,
        endLine: 31,
        endCol: 64,
        language: "typescript",
      };
      database.upsertSymbol(symbol);
      database.addSymbolsToBranch("feature", [symbol.id]);

      const featureResults = buildSymbolDefinitionLane(
        "where is featureOnlyCappedDefinition implementation",
        database,
        new Set(),
        new Set(database.getBranchSymbolIds("feature")),
        5,
        [],
        true,
      );
      const mainResults = buildSymbolDefinitionLane(
        "where is featureOnlyCappedDefinition implementation",
        database,
        new Set(),
        new Set(database.getBranchSymbolIds("main")),
        5,
        [],
        true,
      );

      expect(featureResults[0]).toMatchObject({
        id: symbol.id,
        metadata: { name: symbol.name, filePath: symbol.filePath },
      });
      expect(mainResults).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("keeps language-specific symbol kinds eligible after rescue", async () => {
    const pythonFile = path.join(tempDir, "app", "indexer", "large.py");
    const declarations = Array.from({ length: 30 }, (_, index) =>
      index === 15
        ? `def capped_python_definition():
    values = [
        "python",
        "semantic",
        "definition",
        "omitted",
        "from",
        "embedding",
        "chunks",
    ]
    return "-".join(values)`
        : `def python_filler_${index}():
    value = ${index}
    return value`
    );
    fs.writeFileSync(pythonFile, `${declarations.join("\n\n")}\n`, "utf-8");

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
        maxChunksPerFile: 2,
        fallbackToTextOnMaxChunks: true,
      },
      search: { maxResults: 10, minScore: 0 },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();
    const results = await indexer.search("where is capped_python_definition implementation", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    expect(results[0]).toMatchObject({
      filePath: pythonFile,
      name: "capped_python_definition",
      chunkType: "function_definition",
    });
  });

  it("honors explicit file hints when duplicate rescued symbols exist", () => {
    const database = new Database(path.join(tempDir, "path-symbols.db"));
    try {
      const symbols = ["first", "second"].map((directory, index) => ({
        id: `sym_duplicate_${directory}`,
        filePath: path.join(tempDir, "app", directory, "target.ts"),
        name: "duplicateCappedDefinition",
        kind: "export_statement",
        startLine: index + 10,
        startCol: 0,
        endLine: index + 12,
        endCol: 1,
        language: "typescript",
      }));
      database.upsertSymbolsBatch(symbols);
      database.upsertChunksBatch(["first", "third", "fourth"].map((directory, index) => ({
        chunkId: `chunk_duplicate_${index}`,
        contentHash: `hash_duplicate_${index}`,
        filePath: path.join(tempDir, "app", directory, "target.ts"),
        startLine: index + 20,
        endLine: index + 22,
        nodeType: "export_statement",
        name: "duplicateCappedDefinition",
        language: "typescript",
      })));

      const results = buildSymbolDefinitionLane(
        "where is duplicateCappedDefinition implementation in app/second/target.ts",
        database,
        null,
        null,
        1,
        [],
        true,
      );

      expect(results).toHaveLength(1);
      expect(results[0]?.metadata.filePath).toBe(symbols[1]?.filePath);
    } finally {
      database.close();
    }
  });

  it("annotates indexed chunks with git blame and filters by blame author", async () => {
    const authoredDir = fs.mkdtempSync(path.join(os.tmpdir(), "search-blame-"));
    try {
      execFileSync("git", ["init"], { cwd: authoredDir });
      execFileSync("git", ["config", "user.name", "Default User"], { cwd: authoredDir });
      execFileSync("git", ["config", "user.email", "default@example.com"], { cwd: authoredDir });

      fs.writeFileSync(
        path.join(authoredDir, "auth.ts"),
        `export function validateSession() { return "auth session token"; }\n`,
        "utf-8"
      );
      execFileSync("git", ["add", "auth.ts"], { cwd: authoredDir });
      execFileSync("git", ["commit", "-m", "auth: add session validation"], {
        cwd: authoredDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Jane Doe",
          GIT_AUTHOR_EMAIL: "jane@example.com",
          GIT_AUTHOR_DATE: "2025-03-14T12:00:00Z",
          GIT_COMMITTER_NAME: "Jane Doe",
          GIT_COMMITTER_EMAIL: "jane@example.com",
          GIT_COMMITTER_DATE: "2025-03-14T12:00:00Z",
        },
      });

      fs.writeFileSync(
        path.join(authoredDir, "payments.ts"),
        `export function chargeCard() { return "payment flow"; }\n`,
        "utf-8"
      );
      execFileSync("git", ["add", "payments.ts"], { cwd: authoredDir });
      execFileSync("git", ["commit", "-m", "payments: add card charge"], {
        cwd: authoredDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Alex Roe",
          GIT_AUTHOR_EMAIL: "alex@example.com",
          GIT_AUTHOR_DATE: "2025-04-01T12:00:00Z",
          GIT_COMMITTER_NAME: "Alex Roe",
          GIT_COMMITTER_EMAIL: "alex@example.com",
          GIT_COMMITTER_DATE: "2025-04-01T12:00:00Z",
        },
      });

      const disabledConfig = parseConfig({
        embeddingProvider: "custom",
        customProvider: {
          baseUrl: "http://localhost:11434/v1",
          model: "mock-embedding-model",
          dimensions: 8,
        },
        indexing: {
          watchFiles: false,
          gitBlame: { enabled: false },
        },
        search: {
          maxResults: 10,
          minScore: 0,
        },
      });
      const disabledIndexer = new Indexer(authoredDir, disabledConfig, "opencode");
      await disabledIndexer.index();
      await disabledIndexer.close();

      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: {
          baseUrl: "http://localhost:11434/v1",
          model: "mock-embedding-model",
          dimensions: 8,
        },
        indexing: {
          watchFiles: false,
          gitBlame: { enabled: true },
        },
        search: {
          maxResults: 10,
          minScore: 0,
        },
      });

      const indexer = new Indexer(authoredDir, config, "opencode");
      _indexers.push(indexer);
      await indexer.index();

      const janeResults = await indexer.search("session token", 5, {
        metadataOnly: true,
        filterByBranch: false,
        blameAuthor: "jane@example.com",
      });

      expect(janeResults).toHaveLength(1);
      expect(janeResults[0]?.filePath).toContain("auth.ts");
      expect(janeResults[0]?.blame?.authorEmail).toBe("jane@example.com");
      expect(janeResults[0]?.blame?.summary).toBe("auth: add session validation");

      const blameSha = janeResults[0]?.blame?.sha.slice(0, 8);
      if (!blameSha) {
        throw new Error("expected blame SHA");
      }

      const shaResults = await indexer.search("session token", 5, {
        metadataOnly: true,
        filterByBranch: false,
        blameSha,
      });
      expect(shaResults).toHaveLength(1);
      expect(shaResults[0]?.filePath).toContain("auth.ts");

      const sinceResults = await indexer.search("payment flow", 5, {
        metadataOnly: true,
        filterByBranch: false,
        blameSince: "2025-03-20",
      });
      expect(sinceResults).toHaveLength(1);
      expect(sinceResults[0]?.filePath).toContain("payments.ts");

      const untilResults = await indexer.search("session token payment flow", 5, {
        metadataOnly: true,
        filterByBranch: false,
        blameUntil: "2025-03-14",
      });
      expect(untilResults).toHaveLength(1);
      expect(untilResults[0]?.filePath).toContain("auth.ts");

      const boundedResults = await indexer.search("session token payment flow", 5, {
        metadataOnly: true,
        filterByBranch: false,
        blameSince: "2025-03-01T00:00:00Z",
        blameUntil: "2025-03-31T23:59:59Z",
      });
      expect(boundedResults).toHaveLength(1);
      expect(boundedResults[0]?.filePath).toContain("auth.ts");

      const recentSimilar = await indexer.findSimilar(
        `export function validateSession() { return "auth session token"; }`,
        5,
        {
          filterByBranch: false,
          blameSince: "2025-03-20T00:00:00Z",
        },
      );
      expect(recentSimilar).toHaveLength(1);
      expect(recentSimilar[0]?.filePath).toContain("payments.ts");

      const olderSimilar = await indexer.findSimilar(
        `export function chargeCard() { return "payment flow"; }`,
        5,
        {
          filterByBranch: false,
          blameUntil: "2025-03-14",
        },
      );
      expect(olderSimilar).toHaveLength(1);
      expect(olderSimilar[0]?.filePath).toContain("auth.ts");
    } finally {
      fs.rmSync(authoredDir, { recursive: true, force: true });
    }
  });

  it("prefers documentation paths for doc-intent phrasing with 'where is'", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
      },
      search: {
        maxResults: 10,
        minScore: 0,
        fusionStrategy: "rrf",
        rrfK: 60,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const results = await indexer.search("rankHybridResults documentation guide", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    expect(results[0]?.filePath).toContain("README.md");
  });

  it("returns implementation definitions with definitionIntent option even for ambiguous queries", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
      },
      search: {
        maxResults: 10,
        minScore: 0,
        fusionStrategy: "rrf",
        rrfK: 60,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const results = await indexer.search("rankHybridResults", 5, {
      metadataOnly: true,
      filterByBranch: false,
      definitionIntent: true,
    });

    expect(results.length).toBeGreaterThan(0);
    const topPaths = results.slice(0, 3).map((r) => r.filePath);
    expect(topPaths[0]).toContain(path.join("app", "indexer", "index.ts"));
  });

  it("keeps plain identifier queries discoverable without definitionIntent", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
      },
      search: {
        maxResults: 10,
        minScore: 0,
        fusionStrategy: "rrf",
        rrfK: 60,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const results = await indexer.search("rankHybridResults", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    expect(results.length).toBeGreaterThan(0);
    const topPaths = results.slice(0, 3).map((r) => r.filePath);
    expect(topPaths[0]).toContain(path.join("app", "indexer", "index.ts"));
  });

  it("forces definition lanes for doc-leaning queries when definitionIntent is true", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: {
        watchFiles: false,
      },
      search: {
        maxResults: 10,
        minScore: 0,
        fusionStrategy: "rrf",
        rrfK: 60,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const withoutOverride = await indexer.search("where is rankHybridResults documentation", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });
    expect(withoutOverride[0]?.filePath).toContain("README.md");

    const withOverride = await indexer.search("where is rankHybridResults documentation", 5, {
      metadataOnly: true,
      filterByBranch: false,
      definitionIntent: true,
    });

    expect(withOverride.length).toBeGreaterThan(0);
    expect(withOverride[0]?.filePath).toContain(path.join("app", "indexer", "index.ts"));
    expect(withOverride[0]?.filePath).not.toContain("README.md");
  });

  it("keeps implementation results ahead of docs even when external reranker prefers docs for implementation intent", async () => {
    fetchSpy.mockImplementation(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(url).includes("/rerank")) {
        return new Response(JSON.stringify({
          results: [
            { index: 0, relevance_score: 0.99 },
            { index: 1, relevance_score: 0.5 },
          ],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      const data = texts.map((text) => {
        let seed = 0;
        for (const ch of text) {
          seed = (seed * 31 + ch.charCodeAt(0)) % 1000;
        }
        const embedding = Array.from({ length: 8 }, (_, idx) => ((seed + idx * 17) % 997) / 997);
        return { embedding };
      });

      return new Response(JSON.stringify({
        data,
        usage: { total_tokens: Math.max(1, texts.length * 8) },
      }), { status: 200 });
    });

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      reranker: {
        enabled: true,
        provider: "custom",
        model: "mock-reranker",
        baseUrl: "https://rerank.example/v1",
        topN: 10,
      },
      indexing: {
        watchFiles: false,
      },
      search: {
        maxResults: 10,
        minScore: 0,
        fusionStrategy: "rrf",
        rrfK: 60,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const results = await indexer.search("where is rankHybridResults implementation", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    expect(results[0]?.filePath).toContain(path.join("app", "indexer", "index.ts"));
    expect(results[0]?.filePath).not.toContain("README.md");
  });

  it("keeps documentation results ahead of code when external reranker prefers code for doc intent", async () => {
    fetchSpy.mockImplementation(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(url).includes("/rerank")) {
        return new Response(JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.99 },
            { index: 0, relevance_score: 0.4 },
          ],
        }), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      const data = texts.map((text) => {
        let seed = 0;
        for (const ch of text) {
          seed = (seed * 31 + ch.charCodeAt(0)) % 1000;
        }
        const embedding = Array.from({ length: 8 }, (_, idx) => ((seed + idx * 17) % 997) / 997);
        return { embedding };
      });

      return new Response(JSON.stringify({
        data,
        usage: { total_tokens: Math.max(1, texts.length * 8) },
      }), { status: 200 });
    });

    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      reranker: {
        enabled: true,
        provider: "custom",
        model: "mock-reranker",
        baseUrl: "https://rerank.example/v1",
        topN: 10,
      },
      indexing: {
        watchFiles: false,
      },
      search: {
        maxResults: 10,
        minScore: 0,
        fusionStrategy: "rrf",
        rrfK: 60,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();

    const results = await indexer.search("rankHybridResults documentation guide", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    expect(results[0]?.filePath).toContain("README.md");
    expect(results[0]?.filePath).not.toContain(path.join("app", "indexer", "index.ts"));
  });

  it("applies directory, file type, and blame scopes before sending candidates to an external reranker", async () => {
    const scopedDir = fs.mkdtempSync(path.join(os.tmpdir(), "search-reranker-scope-"));
    let scopedIndexer: Indexer | undefined;
    try {
      execFileSync("git", ["init"], { cwd: scopedDir });
      execFileSync("git", ["config", "user.name", "Default User"], { cwd: scopedDir });
      execFileSync("git", ["config", "user.email", "default@example.com"], { cwd: scopedDir });
      fs.mkdirSync(path.join(scopedDir, "private", "scope"), { recursive: true });
      fs.mkdirSync(path.join(scopedDir, "public"), { recursive: true });

      fs.writeFileSync(path.join(scopedDir, "private", "scope", "allowed-a.ts"),
        "export function authorizeRequest() { return 'active session request'; }\n", "utf-8");
      fs.writeFileSync(path.join(scopedDir, "private", "scope", "allowed-b.ts"),
        "export function refreshAuthorization() { return 'active session request'; }\n", "utf-8");
      execFileSync("git", ["add", "."], { cwd: scopedDir });
      execFileSync("git", ["commit", "-m", "add allowed scoped sources"], {
        cwd: scopedDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Jane Doe",
          GIT_AUTHOR_EMAIL: "jane@example.com",
          GIT_COMMITTER_NAME: "Jane Doe",
          GIT_COMMITTER_EMAIL: "jane@example.com",
        },
      });

      fs.writeFileSync(path.join(scopedDir, "private", "scope", "excluded.md"),
        "# active session request FILE_TYPE_SECRET\n", "utf-8");
      fs.writeFileSync(path.join(scopedDir, "private", "scope", "excluded-blame.ts"),
        "export function leakedByBlame() { return 'active session request BLAME_SECRET'; }\n", "utf-8");
      fs.writeFileSync(path.join(scopedDir, "public", "excluded-directory.ts"),
        "export function leakedByDirectory() { return 'active session request DIRECTORY_SECRET'; }\n", "utf-8");
      execFileSync("git", ["add", "."], { cwd: scopedDir });
      execFileSync("git", ["commit", "-m", "add excluded sources"], {
        cwd: scopedDir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Alex Roe",
          GIT_AUTHOR_EMAIL: "alex@example.com",
          GIT_COMMITTER_NAME: "Alex Roe",
          GIT_COMMITTER_EMAIL: "alex@example.com",
        },
      });

      const rerankerRequests: string[][] = [];
      fetchSpy.mockImplementation(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).includes("/rerank")) {
          const documents = (JSON.parse(String(init?.body ?? "{}")) as { documents?: string[] }).documents ?? [];
          rerankerRequests.push(documents);
          return new Response(JSON.stringify({
            results: documents.map((_, index) => ({ index, relevance_score: 1 - index / 100 })),
          }), { status: 200 });
        }

        const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
        const texts = Array.isArray(body.input) ? body.input : [];
        return new Response(JSON.stringify({
          data: texts.map((text) => ({
            embedding: Array.from({ length: 8 }, (_, index) => ((text.length + index * 13) % 97) / 97),
          })),
          usage: { total_tokens: Math.max(1, texts.length * 8) },
        }), { status: 200 });
      });

      const config = parseConfig({
        embeddingProvider: "custom",
        customProvider: {
          baseUrl: "http://localhost:11434/v1",
          model: "mock-embedding-model",
          dimensions: 8,
        },
        reranker: {
          enabled: true,
          provider: "custom",
          model: "mock-reranker",
          baseUrl: "https://rerank.example/v1",
          topN: 10,
        },
        indexing: {
          watchFiles: false,
          gitBlame: { enabled: true },
        },
        search: {
          maxResults: 10,
          minScore: 0,
          rerankTopN: 20,
        },
      });

      scopedIndexer = new Indexer(scopedDir, config, "opencode");
      await scopedIndexer.index();
      const results = await scopedIndexer.search("authorize incoming requests with active sessions", 10, {
        metadataOnly: true,
        filterByBranch: false,
        directory: "private/scope",
        fileType: "ts",
        blameAuthor: "jane@example.com",
      });

      expect(results).toHaveLength(2);
      expect(results.every((result) => result.filePath.includes(path.join("private", "scope", "allowed-")))).toBe(true);
      expect(rerankerRequests.length).toBeGreaterThan(0);
      const sentDocuments = rerankerRequests.flat();
      expect(sentDocuments).toHaveLength(2);
      expect(sentDocuments.every((document) => document.includes(path.join("private", "scope", "allowed-")))).toBe(true);
      expect(sentDocuments.join("\n")).not.toContain("FILE_TYPE_SECRET");
      expect(sentDocuments.join("\n")).not.toContain("BLAME_SECRET");
      expect(sentDocuments.join("\n")).not.toContain("DIRECTORY_SECRET");
    } finally {
      await scopedIndexer?.close();
      fs.rmSync(scopedDir, { recursive: true, force: true });
    }
  });

  it("falls back to weighted keyword search when query embedding generation fails", async () => {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-embedding-model",
        dimensions: 8,
      },
      indexing: { watchFiles: false },
      search: {
        maxResults: 10,
        minScore: 0.01,
        fusionStrategy: "weighted",
        hybridWeight: 0,
        rerankTopN: 20,
      },
    });

    const indexer = _indexers[_indexers.push(new Indexer(tempDir, config, "opencode")) - 1];
    await indexer.index();
    fetchSpy.mockRejectedValue(new Error("embedding endpoint unavailable"));
    const warningLog = vi.spyOn(indexer.getLogger(), "warn");

    const results = await indexer.search("rankHybridResults", 5, {
      metadataOnly: true,
      filterByBranch: false,
    });

    expect(results[0]?.filePath).toContain(path.join("app", "indexer", "index.ts"));
    expect(results[0]?.score).toBeGreaterThan(0);
    expect(warningLog).toHaveBeenCalledWith(
      "Query embedding failed; falling back to keyword-only search",
      expect.objectContaining({
        error: "Custom embedding provider request failed.",
        action: expect.stringContaining("embedding provider"),
      })
    );
  });
});
