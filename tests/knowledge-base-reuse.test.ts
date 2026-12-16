import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ParsedCodebaseIndexConfig } from "../src/config/schema.js";
import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, InvertedIndex } from "../src/native/index.js";
import {
  buildKnowledgeBaseReuseCache,
  computeKnowledgeBaseRoots,
  selectReusableKnowledgeBaseFiles,
} from "../src/indexer/knowledge-base-reuse.js";

const nativeSpies = vi.hoisted(() => ({
  parsedPaths: [] as string[],
  extractedContents: [] as string[],
  failParsePaths: new Set<string>(),
}));

vi.mock("../src/native/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/native/index.js")>();
  return {
    ...actual,
    parseFiles: (...args: Parameters<typeof actual.parseFiles>) => {
      for (const file of args[0]) nativeSpies.parsedPaths.push(file.path);
      return actual.parseFiles(...args).map((parsed) =>
        nativeSpies.failParsePaths.has(parsed.path) ? { ...parsed, chunks: [], symbols: [], parseFailed: true } : parsed
      );
    },
    extractCalls: (...args: Parameters<typeof actual.extractCalls>) => {
      nativeSpies.extractedContents.push(args[0]);
      return actual.extractCalls(...args);
    },
  };
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const KB_MARKER = "kbReuseMarker";

describe("knowledge-base reuse across branches", () => {
  let tempDir: string;
  let repo: string;
  let knowledgeBase: string;
  let canonicalKnowledgeBase: string;
  let config: ParsedCodebaseIndexConfig;
  let indexer: Indexer | null = null;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-reuse-test-"));
    repo = path.join(tempDir, "repo");
    knowledgeBase = path.join(tempDir, "sdk");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(knowledgeBase);
    canonicalKnowledgeBase = fs.realpathSync.native(knowledgeBase);
    fs.writeFileSync(path.join(knowledgeBase, "client.ts"), [
      `// ${KB_MARKER} client`,
      "import { formatPayload } from \"./format\";",
      "export function sendRequest(input: string): string {",
      "  const payload = formatPayload(input);",
      "  return normalizePayload(payload);",
      "}",
      "function normalizePayload(payload: string): string {",
      "  return payload.trim();",
      "}",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(knowledgeBase, "format.ts"), [
      `// ${KB_MARKER} format`,
      "export function formatPayload(input: string): string {",
      "  return `payload:${input}`;",
      "}",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(repo, "src", "app.ts"), [
      "import { sendRequest } from \"../../sdk/client\";",
      "export function runApp(): string {",
      "  return sendRequest(\"main\");",
      "}",
      "",
    ].join("\n"));
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test User"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "main"]);

    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init?) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      return new Response(JSON.stringify({
        data: texts.map((text, index) => ({
          embedding: Array.from({ length: 8 }, (_, dimension) =>
            ((text.length + index * 11 + dimension * 17) % 101) / 101),
        })),
        usage: { total_tokens: Math.max(1, texts.length * 8) },
      }), { status: 200 });
    });

    config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-model", dimensions: 8 },
      indexing: { watchFiles: false, autoGc: false },
      knowledgeBases: [knowledgeBase],
    });
  });

  afterEach(async () => {
    await indexer?.close();
    indexer = null;
    fetchSpy.mockRestore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function indexCurrentBranch(): Promise<Database> {
    await indexer?.close();
    nativeSpies.parsedPaths.length = 0;
    nativeSpies.extractedContents.length = 0;
    nativeSpies.failParsePaths.clear();
    indexer = new Indexer(repo, config, "opencode");
    await indexer.index();
    await indexer.getStatus();
    return (indexer as unknown as { database: Database }).database;
  }

  function knowledgeBaseParses(): string[] {
    return nativeSpies.parsedPaths.filter((filePath) => filePath.startsWith(canonicalKnowledgeBase));
  }

  function knowledgeBaseCallExtractions(): number {
    return nativeSpies.extractedContents.filter((content) => content.includes(KB_MARKER)).length;
  }

  async function knowledgeBaseSearch(): Promise<string[]> {
    const results = await (indexer as Indexer).search("format payload request", 20);
    return results
      .filter((result) => result.filePath.startsWith(canonicalKnowledgeBase))
      .map((result) => `${result.filePath}:${result.startLine}-${result.endLine}:${result.name ?? ""}`)
      .sort();
  }

  function knowledgeBaseGraph(db: Database, branch: string): string[] {
    const symbols = db.getSymbolsForBranch(branch).filter((symbol) => symbol.filePath.startsWith(canonicalKnowledgeBase));
    return symbols.flatMap((symbol) =>
      db.getCallees(symbol.id, branch).map((edge) => `${symbol.name}->${edge.targetName}:${edge.toSymbolId ?? "unresolved"}`)
    ).sort();
  }

  function projectToKnowledgeBaseEdge(db: Database, branch: string): string | undefined {
    const runApp = db.getSymbolsForBranch(branch).find((symbol) => symbol.name === "runApp");
    if (!runApp) return undefined;
    const edge = db.getCallees(runApp.id, branch).find((callee) => callee.targetName === "sendRequest");
    return edge ? `${edge.targetName}:${edge.toSymbolId ?? "unresolved"}` : undefined;
  }

  it("reuses unchanged knowledge-base files on a new branch without reparsing them", async () => {
    const mainDb = await indexCurrentBranch();
    expect(knowledgeBaseParses().length).toBeGreaterThan(0);
    expect(knowledgeBaseCallExtractions()).toBeGreaterThan(0);
    const mainSearch = await knowledgeBaseSearch();
    const mainGraph = knowledgeBaseGraph(mainDb, "main");
    const mainKbSymbolIds = mainDb.getSymbolsForBranch("main")
      .filter((symbol) => symbol.filePath.startsWith(canonicalKnowledgeBase))
      .map((symbol) => symbol.id)
      .sort();
    expect(mainSearch.length).toBeGreaterThan(0);
    expect(mainGraph).toContainEqual(expect.stringMatching(/^sendRequest->normalizePayload:(?!unresolved)/));
    const mainProjectEdge = projectToKnowledgeBaseEdge(mainDb, "main");

    git(repo, ["checkout", "-b", "feature"]);
    fs.mkdirSync(path.join(repo, "src", "nested"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "nested", "extra.ts"), "export function featureOnly(): number { return 7; }\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feature"]);

    const featureDb = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
    expect(knowledgeBaseCallExtractions()).toBe(0);
    expect(nativeSpies.parsedPaths.some((filePath) => filePath.endsWith("extra.ts"))).toBe(true);
    expect(await knowledgeBaseSearch()).toEqual(mainSearch);
    expect(knowledgeBaseGraph(featureDb, "feature")).toEqual(mainGraph);
    expect(featureDb.getSymbolsForBranch("feature")
      .filter((symbol) => symbol.filePath.startsWith(canonicalKnowledgeBase))
      .map((symbol) => symbol.id)
      .sort()).toEqual(mainKbSymbolIds);
    expect(mainProjectEdge).toBe("sendRequest:unresolved");
    expect(projectToKnowledgeBaseEdge(featureDb, "feature")).toBe(mainProjectEdge);
    expect(knowledgeBaseGraph(featureDb, "main")).toEqual(mainGraph);
  });

  it("reprocesses a knowledge-base root whose call edges were marked stale on this branch", async () => {
    const mainDb = await indexCurrentBranch();
    const mainGraph = knowledgeBaseGraph(mainDb, "main");
    git(repo, ["checkout", "-b", "feature"]);
    const featureDb = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);

    const [sendRequest] = featureDb.getSymbolsByName("sendRequest");
    const [formatPayload] = featureDb.getSymbolsByName("formatPayload");
    const sharedEdge = featureDb.getCallees(sendRequest.id, "feature").find((edge) => edge.targetName === "normalizePayload");
    expect(sharedEdge).toBeDefined();
    if (!sharedEdge) return;
    featureDb.upsertCallEdge({ ...sharedEdge, toSymbolId: formatPayload.id, isResolved: true });
    const clientPath = path.join(canonicalKnowledgeBase, "client.ts");
    expect(featureDb.getStaleCallEdgeFilePaths("feature")).toContain(clientPath);

    const refreshed = await indexCurrentBranch();
    expect(knowledgeBaseParses().length).toBeGreaterThan(0);
    expect(refreshed.getStaleCallEdgeFilePaths("feature")).toEqual([]);
    expect(knowledgeBaseGraph(refreshed, "feature")).toEqual(mainGraph);

    await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
  });

  it("reprocesses a knowledge-base root whose branch call-edge targets changed without a stale marker", async () => {
    const mainDb = await indexCurrentBranch();
    const mainGraph = knowledgeBaseGraph(mainDb, "main");
    git(repo, ["checkout", "-b", "feature"]);
    const featureDb = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);

    const [sendRequest] = featureDb.getSymbolsByName("sendRequest");
    const [formatPayload] = featureDb.getSymbolsByName("formatPayload");
    const edge = featureDb.getCallees(sendRequest.id, "feature").find((callee) => callee.targetName === "normalizePayload");
    expect(edge).toBeDefined();
    if (!edge) return;
    await indexer?.close();
    indexer = null;
    const raw = new DatabaseSync(path.join(repo, ".opencode", "index", "codebase.db"));
    try {
      raw.prepare("INSERT OR REPLACE INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved) VALUES (?, ?, ?, 1)")
        .run("feature", edge.id, formatPayload.id);
    } finally {
      raw.close();
    }

    const refreshed = await indexCurrentBranch();
    expect(refreshed.getStaleCallEdgeFilePaths("feature")).toEqual([]);
    expect(knowledgeBaseParses().length).toBeGreaterThan(0);
    expect(knowledgeBaseGraph(refreshed, "feature")).toEqual(mainGraph);
  });

  it("reprocesses a knowledge-base root whose branch call-edge targets changed when the dependency record is missing", async () => {
    const mainDb = await indexCurrentBranch();
    const mainGraph = knowledgeBaseGraph(mainDb, "main");
    git(repo, ["checkout", "-b", "feature"]);
    const featureDb = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);

    const [sendRequest] = featureDb.getSymbolsByName("sendRequest");
    const [formatPayload] = featureDb.getSymbolsByName("formatPayload");
    const edge = featureDb.getCallees(sendRequest.id, "feature").find((callee) => callee.targetName === "normalizePayload");
    expect(edge).toBeDefined();
    if (!edge) return;
    await indexer?.close();
    indexer = null;
    const raw = new DatabaseSync(path.join(repo, ".opencode", "index", "codebase.db"));
    try {
      raw.prepare("INSERT OR REPLACE INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved) VALUES (?, ?, ?, 1)")
        .run("feature", edge.id, formatPayload.id);
    } finally {
      raw.close();
    }

    const artifactDir = path.join(repo, ".opencode", "index");
    const dependencyArtifacts = fs.readdirSync(artifactDir)
      .filter((name) => name.startsWith("file-dependencies.") && name.endsWith(".json"))
      .map((name) => path.join(artifactDir, name));
    expect(dependencyArtifacts.length).toBeGreaterThan(0);
    for (const artifactPath of dependencyArtifacts) fs.rmSync(artifactPath, { force: true });

    const refreshed = await indexCurrentBranch();
    expect(refreshed.getStaleCallEdgeFilePaths("feature")).toEqual([]);
    expect(knowledgeBaseGraph(refreshed, "feature")).toEqual(mainGraph);
    expect(knowledgeBaseParses().length).toBeGreaterThan(0);
  });

  it("keeps a resolved cross-file knowledge-base edge identical with and without reuse", async () => {
    fs.writeFileSync(path.join(knowledgeBase, "greet.go"), [
      `// ${KB_MARKER} greet`,
      "package sdk",
      "",
      "func Greet() string {",
      "\treturn helper()",
      "}",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(knowledgeBase, "helper.go"), [
      `// ${KB_MARKER} helper`,
      "package sdk",
      "",
      "func helper() string {",
      "\treturn \"hello\"",
      "}",
      "",
    ].join("\n"));
    const goEdge = (db: Database, branch: string): { from?: string; to?: string; target?: string } => {
      const symbols = db.getSymbolsForBranch(branch);
      const greet = symbols.find((symbol) => symbol.name === "Greet");
      const helper = symbols.find((symbol) => symbol.name === "helper");
      const edge = greet ? db.getCallees(greet.id, branch).find((callee) => callee.targetName === "helper") : undefined;
      return { from: greet?.filePath, to: edge?.toSymbolId, target: helper ? `${helper.filePath}:${helper.id}` : undefined };
    };

    const mainDb = await indexCurrentBranch();
    expect(new Set(knowledgeBaseParses()).size).toBe(4);
    const mainGraph = knowledgeBaseGraph(mainDb, "main");
    const mainEdge = goEdge(mainDb, "main");
    const helperSymbol = mainDb.getSymbolsForBranch("main").find((symbol) => symbol.name === "helper");
    expect(mainEdge.from).toBe(path.join(canonicalKnowledgeBase, "greet.go"));
    expect(helperSymbol?.filePath).toBe(path.join(canonicalKnowledgeBase, "helper.go"));
    expect(mainEdge.to).toBe(helperSymbol?.id);
    expect(mainGraph).toContain(`Greet->helper:${helperSymbol?.id}`);
    expect(projectToKnowledgeBaseEdge(mainDb, "main")).toBe("sendRequest:unresolved");

    git(repo, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(repo, "src", "app.ts"), [
      "import { sendRequest } from \"../../sdk/client\";",
      "export function runApp(): string {",
      "  return sendRequest(\"feature\");",
      "}",
      "",
    ].join("\n"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feature"]);
    const featureDb = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
    expect(knowledgeBaseCallExtractions()).toBe(0);
    expect(nativeSpies.parsedPaths.some((filePath) => filePath.endsWith(path.join("src", "app.ts")))).toBe(true);
    expect(goEdge(featureDb, "feature")).toEqual(mainEdge);
    expect(knowledgeBaseGraph(featureDb, "feature")).toEqual(mainGraph);
    expect(projectToKnowledgeBaseEdge(featureDb, "feature")).toBe("sendRequest:unresolved");

    // A new branch with an indexed neighbour is seeded from it, so the baseline starts from an empty index.
    await indexer?.close();
    indexer = null;
    fs.rmSync(path.join(repo, ".opencode", "index"), { recursive: true, force: true });
    git(repo, ["checkout", "-b", "without-reuse"]);
    const freshDb = await indexCurrentBranch();
    expect(new Set(knowledgeBaseParses()).size).toBe(4);
    expect(goEdge(freshDb, "without-reuse")).toEqual(mainEdge);
    expect(knowledgeBaseGraph(freshDb, "without-reuse")).toEqual(mainGraph);
    expect(projectToKnowledgeBaseEdge(freshDb, "without-reuse")).toBe("sendRequest:unresolved");
  });

  it("keeps a seeded branch's knowledge-base graph exact when one root file changes", async () => {
    await indexCurrentBranch();
    git(repo, ["checkout", "-b", "feature"]);
    fs.appendFileSync(path.join(knowledgeBase, "format.ts"), "export function extraFormat(): string { return \"x\"; }\n");

    const featureDb = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([path.join(canonicalKnowledgeBase, "format.ts")]);
    expect(featureDb.getSymbolsForBranch("feature").map((symbol) => symbol.name)).toContain("extraFormat");
    const seededGraph = knowledgeBaseGraph(featureDb, "feature");
    expect(seededGraph).toContainEqual(expect.stringMatching(/^sendRequest->normalizePayload:(?!unresolved)/));

    await indexer?.close();
    indexer = null;
    fs.rmSync(path.join(repo, ".opencode", "index"), { recursive: true, force: true });
    const freshDb = await indexCurrentBranch();
    expect(knowledgeBaseParses().sort()).toEqual([
      path.join(canonicalKnowledgeBase, "client.ts"),
      path.join(canonicalKnowledgeBase, "format.ts"),
    ]);
    expect(knowledgeBaseGraph(freshDb, "feature")).toEqual(seededGraph);

    git(repo, ["checkout", "-b", "second-feature"]);
    await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
  });

  it.each(["main", "seeded"])("keeps unchanged knowledge-base chunks branch-local without a reuse record on %s", async (branch) => {
    const file = path.join(knowledgeBase, "other.ts");
    const storedPath = path.join(canonicalKnowledgeBase, "other.ts");
    const original = 'export const message = "original";\n';
    git(repo, ["branch", "alternate"]);
    git(repo, ["commit", "--allow-empty", "-m", "closer main ancestor"]);
    fs.writeFileSync(file, original);
    const mainDb = await indexCurrentBranch();
    const mainIds = mainDb.getBranchChunkIds("main").sort();
    const mainGraph = knowledgeBaseGraph(mainDb, "main");

    git(repo, ["checkout", "alternate"]);
    fs.writeFileSync(file, 'export const message = "alternate";\n');
    const alternateDb = await indexCurrentBranch();
    const alternateIds = alternateDb.getBranchChunkIds("alternate").sort();
    const foreign = alternateDb.getChunksByFile(storedPath)
      .map((chunk) => chunk.chunkId)
      .filter((id) => !mainIds.includes(id));
    expect(foreign.length).toBeGreaterThan(0);
    expect(alternateIds).toEqual(expect.arrayContaining(foreign));

    git(repo, ["checkout", "main"]);
    if (branch === "seeded") git(repo, ["checkout", "-b", branch]);
    fs.writeFileSync(file, original);
    fs.rmSync(path.join(repo, ".opencode", "index", "knowledge-base-files.json"), { force: true });
    const refreshed = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
    expect(refreshed.getBranchChunkIds(branch).sort()).toEqual(mainIds);
    expect(knowledgeBaseGraph(refreshed, branch)).toEqual(mainGraph);
    expect(refreshed.getBranchChunkIds("alternate").sort()).toEqual(alternateIds);

    const repeat = await (indexer as Indexer).index();
    expect(repeat.removedChunks).toBe(0);
    expect(repeat.totalChunks).toBe(0);
    expect(knowledgeBaseParses()).toEqual([]);
    expect(refreshed.getBranchChunkIds(branch).sort()).toEqual(mainIds);
  });

  it("reprocesses JavaScript knowledge-base files when a project resolution config appears", async () => {
    await indexCurrentBranch();
    git(repo, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(repo, "tsconfig.json"), JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@sdk/*": ["vendor/sdk/*"] } },
    }));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "tsconfig"]);

    await indexCurrentBranch();
    expect(knowledgeBaseParses().sort()).toEqual([
      path.join(canonicalKnowledgeBase, "client.ts"),
      path.join(canonicalKnowledgeBase, "format.ts"),
    ]);
  });

  it("reuses JavaScript knowledge-base files when a new project config resolves no alias", async () => {
    await indexCurrentBranch();
    git(repo, ["checkout", "-b", "feature"]);
    // An alias target outside the project is never resolved, so no import can change.
    fs.writeFileSync(path.join(repo, "tsconfig.json"), JSON.stringify({
      compilerOptions: { baseUrl: ".", strict: true, paths: { "@sdk/*": ["../sdk/*"] } },
    }));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "tsconfig"]);

    await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
  });

  it("serves a seeded branch from its ancestor when the reuse cache is missing", async () => {
    await indexCurrentBranch();
    const cachePath = path.join(repo, ".opencode", "index", "knowledge-base-files.json");
    expect(fs.existsSync(cachePath)).toBe(true);
    fs.rmSync(cachePath);
    git(repo, ["checkout", "-b", "feature"]);

    const featureDb = await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
    expect(featureDb.getSymbolsForBranch("feature").map((symbol) => symbol.name)).toContain("formatPayload");
  });

  it("does not record a root with a failed embedding and reprocesses it on the next branch", async () => {
    config = parseConfig({
      embeddingProvider: "custom",
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-model",
        dimensions: 8,
        maxBatchSize: 1,
        requestIntervalMs: 0,
      },
      indexing: { watchFiles: false, autoGc: false },
      knowledgeBases: [knowledgeBase],
    });
    const respond = fetchSpy.getMockImplementation();
    fetchSpy.mockImplementation(async (url, init?) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      if ((body.input ?? []).some((text) => text.includes("formatPayload(input"))) {
        return new Response("unavailable", { status: 400 });
      }
      return respond ? respond(url, init) : new Response("{}", { status: 500 });
    });
    await indexCurrentBranch();
    const cachePath = path.join(repo, ".opencode", "index", "knowledge-base-files.json");
    expect(JSON.parse(fs.readFileSync(cachePath, "utf-8"))).toEqual({ version: 1, entries: {} });
    fetchSpy.mockImplementation(async (url, init?) =>
      respond ? respond(url, init) : new Response("{}", { status: 500 })
    );
    git(repo, ["checkout", "-b", "feature"]);

    await indexCurrentBranch();
    expect(knowledgeBaseParses().sort()).toEqual([
      path.join(canonicalKnowledgeBase, "client.ts"),
      path.join(canonicalKnowledgeBase, "format.ts"),
    ]);
  });

  it("reuses a root that contains an empty knowledge-base file", async () => {
    fs.writeFileSync(path.join(knowledgeBase, "empty.ts"), "\n");
    await indexCurrentBranch();
    expect(knowledgeBaseParses()).toContain(path.join(canonicalKnowledgeBase, "empty.ts"));
    git(repo, ["checkout", "-b", "feature"]);

    await indexCurrentBranch();
    expect(knowledgeBaseParses()).toEqual([]);
  });

  it("does not record a root whose file failed to parse", async () => {
    const failedPath = path.join(canonicalKnowledgeBase, "format.ts");
    const indexWithFailure = async (): Promise<void> => {
      await indexer?.close();
      nativeSpies.parsedPaths.length = 0;
      nativeSpies.extractedContents.length = 0;
      nativeSpies.failParsePaths.clear();
      nativeSpies.failParsePaths.add(failedPath);
      indexer = new Indexer(repo, config, "opencode");
      await indexer.index();
    };
    await indexWithFailure();
    expect(knowledgeBaseParses()).toContain(failedPath);
    const cachePath = path.join(repo, ".opencode", "index", "knowledge-base-files.json");
    expect(JSON.parse(fs.readFileSync(cachePath, "utf-8"))).toEqual({ version: 1, entries: {} });
  });

  describe("on a store whose keyword index predates tokenizer versioning", () => {
    const indexPath = (): string => path.join(repo, ".opencode", "index");

    async function downgradeKeywordIndexAndCheckoutUnseedableBranch(options: { keepReuseCache: boolean }): Promise<void> {
      await indexCurrentBranch();
      await indexer?.close();
      indexer = null;
      const keywordPath = path.join(indexPath(), "inverted-index.json");
      const snapshot = JSON.parse(fs.readFileSync(keywordPath, "utf-8")) as {
        chunk_tokens: Record<string, Record<string, number>>;
      };
      const chunkIds = Object.keys(snapshot.chunk_tokens);
      fs.writeFileSync(keywordPath, JSON.stringify({
        term_to_chunks: { legacyonlyterm: chunkIds },
        chunk_tokens: Object.fromEntries(chunkIds.map((id) => [id, { legacyonlyterm: 1 }])),
        avg_doc_length: 1,
      }));
      for (const entry of fs.readdirSync(indexPath())) {
        if (entry.startsWith("file-dependencies.")) fs.rmSync(path.join(indexPath(), entry));
      }
      if (!options.keepReuseCache) fs.rmSync(path.join(indexPath(), "knowledge-base-files.json"), { force: true });
      git(repo, ["checkout", "-b", "feature"]);
    }

    async function expectFeatureCatalogOnCurrentTokenizer(): Promise<void> {
      const featureDb = await indexCurrentBranch();
      const featureChunkIds = featureDb.getBranchChunkIds("feature");
      expect(featureChunkIds.length).toBeGreaterThan(0);
      expect(await (indexer as Indexer).getIndexFreshness()).toEqual({ readable: true, current: true, reason: "current" });
      await indexer?.close();
      indexer = null;
      const keywordIndex = new InvertedIndex(path.join(indexPath(), "inverted-index.json"));
      keywordIndex.load();
      expect(keywordIndex.outdatedTokenizerChunkIds(featureChunkIds)).toEqual([]);
      const reopened = Database.openReadOnly(path.join(indexPath(), "codebase.db"));
      try {
        const knowledgeBaseChunkIds = featureChunkIds.filter((chunkId) =>
          reopened.getChunk(chunkId)?.filePath.startsWith(canonicalKnowledgeBase));
        expect(knowledgeBaseChunkIds.length).toBeGreaterThan(0);
        const payloadHits = new Set(keywordIndex.search("payload").keys());
        expect(knowledgeBaseChunkIds.some((chunkId) => payloadHits.has(chunkId))).toBe(true);
      } finally {
        reopened.close();
      }
    }

    it("retokenizes the reused knowledge-base chunks a new unseeded branch adopts", async () => {
      await downgradeKeywordIndexAndCheckoutUnseedableBranch({ keepReuseCache: false });
      await expectFeatureCatalogOnCurrentTokenizer();
      expect(knowledgeBaseParses().length).toBeGreaterThan(0);
    });

    it("does not reuse knowledge-base files whose chunks still carry legacy keyword tokens", async () => {
      await downgradeKeywordIndexAndCheckoutUnseedableBranch({ keepReuseCache: true });
      await expectFeatureCatalogOnCurrentTokenizer();
      expect(knowledgeBaseParses().length).toBeGreaterThan(0);
    });
  });
});

describe("knowledge-base reuse helpers", () => {
  const hashContent = (content: string): string => `h${content.length}:${content}`;
  const rootFor = (storedPath: string): string | undefined => storedPath.startsWith("/kb/") ? "/kb" : undefined;

  it("refuses a root whose resolved call edges leave it", () => {
    const roots = computeKnowledgeBaseRoots(new Map([["/kb/a.ts", "1"], ["/kb/b.ts", "2"], ["src/x.ts", "3"]]), rootFor, hashContent);
    const database = {
      getChunksByFile: (filePath: string) => [{ chunkId: `chunk:${filePath}` }],
      getSymbolsByFile: (filePath: string) => [{ id: `symbol:${filePath}` }],
      getCallees: (symbolId: string) => symbolId === "symbol:/kb/a.ts" ? [{ toSymbolId: "symbol:src/x.ts" }] : [],
    };
    const options = {
      previous: new Map(),
      reused: new Map(),
      indexed: [
        { storedPath: "/kb/a.ts", hash: "1", fingerprint: "f" },
        { storedPath: "/kb/b.ts", hash: "2", fingerprint: "f" },
      ],
      database,
      branchKey: "main",
      roots,
      currentChunkIds: new Set(["chunk:/kb/a.ts", "chunk:/kb/b.ts"]),
      committedChunkIds: new Set(["chunk:/kb/a.ts", "chunk:/kb/b.ts"]),
      committedSymbolIds: new Set(["symbol:/kb/a.ts", "symbol:/kb/b.ts"]),
    };
    expect(buildKnowledgeBaseReuseCache(options).size).toBe(0);

    const selfContained = buildKnowledgeBaseReuseCache({ ...options, database: { ...database, getCallees: () => [] } });
    expect([...selfContained.keys()].sort()).toEqual(["/kb/a.ts", "/kb/b.ts"]);
    expect(buildKnowledgeBaseReuseCache({
      ...options,
      database: { ...database, getCallees: () => [] },
      isRecordable: (storedPath) => storedPath !== "/kb/b.ts",
    }).size).toBe(0);
    expect(buildKnowledgeBaseReuseCache({
      ...options,
      database: { ...database, getCallees: () => [] },
      committedChunkIds: new Set(["chunk:/kb/a.ts"]),
    }).size).toBe(0);
  });

  it("reuses a root only when every file matches and its rows are still referenced", () => {
    const fileHashes = new Map([["/kb/a.ts", "1"], ["/kb/b.ts", "2"]]);
    const roots = computeKnowledgeBaseRoots(fileHashes, rootFor, hashContent);
    const rootSignature = roots.signatures.get("/kb") ?? "";
    const cache = new Map([
      ["/kb/a.ts", { hash: "1", fingerprint: "f", rootSignature, chunkIds: ["ca"], symbolIds: ["sa"] }],
      ["/kb/b.ts", { hash: "2", fingerprint: "f", rootSignature, chunkIds: ["cb"], symbolIds: ["sb"] }],
    ]);
    const candidates = [
      { storedPath: "/kb/a.ts", hash: "1", fingerprint: "f" },
      { storedPath: "/kb/b.ts", hash: "2", fingerprint: "f" },
    ];
    const allReferenced = {
      getReferencedChunkIds: (ids: string[]) => ids,
      getReferencedSymbolIds: (ids: string[]) => ids,
    };
    expect(selectReusableKnowledgeBaseFiles({ candidates, cache, database: allReferenced, roots }).size).toBe(2);
    expect(selectReusableKnowledgeBaseFiles({
      candidates,
      cache,
      database: { ...allReferenced, getReferencedChunkIds: (ids: string[]) => ids.filter((id) => id !== "cb") },
      roots,
    }).size).toBe(0);
    expect(selectReusableKnowledgeBaseFiles({
      candidates: [candidates[0], { ...candidates[1], fingerprint: "other" }],
      cache,
      database: allReferenced,
      roots,
    }).size).toBe(0);
    expect(selectReusableKnowledgeBaseFiles({
      candidates,
      cache,
      database: allReferenced,
      roots: computeKnowledgeBaseRoots(new Map([...fileHashes, ["/kb/c.ts", "3"]]), rootFor, hashContent),
    }).size).toBe(0);
    expect(selectReusableKnowledgeBaseFiles({
      candidates,
      cache,
      database: allReferenced,
      roots,
      hasStoredChunks: (ids) => new Set(ids.filter((id) => id !== "ca")),
    }).size).toBe(0);
  });
});
