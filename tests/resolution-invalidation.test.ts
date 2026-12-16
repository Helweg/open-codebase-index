import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ParsedCodebaseIndexConfig } from "../src/config/schema.js";
import type { IndexStats } from "../src/indexer/index.js";
import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import {
  getLocalWorkspacePackageManifestPaths,
  getLocalWorkspacePackages,
  isJavaScriptFamilyFilePath,
  TsConfigPathAliasCache,
} from "../src/indexer/local-module-resolution.js";
import {
  computeResolutionConfigState,
  createResolutionConfigChange,
} from "../src/indexer/resolution-config-state.js";
import { Database, hashContent } from "../src/native/index.js";
import {
  configureAutoIndex,
  resetAutoIndexCoordinatorsForTests,
  runCoordinatedIndex,
} from "../src/utils/auto-index.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

function write(repo: string, relativePath: string, content: string): void {
  const filePath = path.join(repo, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function writeJson(repo: string, relativePath: string, value: unknown): void {
  write(repo, relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(repo: string, relativePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(repo, relativePath), "utf8")) as Record<string, unknown>;
}

const FILLER_FILE_COUNT = 12;
const MANIFEST_PATHS = [
  "package.json",
  "packages/app/package.json",
  "packages/lib/package.json",
  "packages/cjs/package.json",
];

/**
 * A small workspace whose call edges each depend on one resolver input: a tsconfig
 * alias scoped to one package, a conditional package export, workspace membership,
 * a package that does not exist yet, and a nearest-manifest module format.
 */
function writeWorkspace(repo: string): void {
  writeJson(repo, "package.json", {
    name: "fixture-root",
    version: "1.0.0",
    private: true,
    workspaces: ["packages/*"],
    scripts: { build: "tsc -b" },
  });
  write(repo, "tsconfig.json", `{\n  "compilerOptions": { "strict": true }\n}\n`);

  writeJson(repo, "packages/app/package.json", {
    name: "@fixture/app",
    version: "1.0.0",
    description: "Application package",
    type: "module",
    dependencies: { "@fixture/lib": "^1.0.0" },
  });
  write(repo, "packages/app/tsconfig.json", `{
  "extends": "../../tsconfig.json",
  "compilerOptions": {
    "baseUrl": ".",
    "paths": { "~/*": ["src/*"] }
  }
}
`);
  write(repo, "packages/app/src/helpers.ts", `export function helper(): number {\n  return 1;\n}\n`);
  write(repo, "packages/app/src/alt/helpers.ts", `export function helper(): number {\n  return 2;\n}\n`);
  write(repo, "packages/app/src/use-alias.ts", `import { helper } from "~/helpers";

export function useAlias(): number {
  return helper();
}
`);
  write(repo, "packages/app/src/nested/use-nested.ts", `import { helper } from "~/helpers";

export function useNested(): number {
  return helper();
}
`);
  write(repo, "packages/app/src/use-lib.ts", `import { libFn } from "@fixture/lib";

export function useLib(): number {
  return libFn();
}
`);
  write(repo, "packages/app/src/use-later.ts", `import { later } from "@fixture/later";

export function useLater(): number {
  return later();
}
`);

  writeJson(repo, "packages/lib/package.json", {
    name: "@fixture/lib",
    version: "1.0.0",
    type: "module",
    exports: { ".": { import: "./src/index.ts", require: "./src/required.ts" } },
  });
  write(repo, "packages/lib/src/index.ts", `export function libFn(): number {\n  return 3;\n}\n`);
  write(repo, "packages/lib/src/alt.ts", `export function libFn(): number {\n  return 4;\n}\n`);
  write(repo, "packages/lib/src/required.ts", `export function libFn(): number {\n  return 5;\n}\n`);

  writeJson(repo, "packages/cjs/package.json", { name: "@fixture/cjs", version: "1.0.0" });
  write(repo, "packages/cjs/lib.js", `function cjsHelper() {\n  return 6;\n}\nmodule.exports = cjsHelper;\n`);
  write(repo, "packages/cjs/use.js", `const cjsHelper = require("./lib");

function useCjs() {
  return cjsHelper();
}
module.exports = useCjs;
`);

  for (let index = 0; index < FILLER_FILE_COUNT; index += 1) {
    write(repo, `src/filler/filler-${index}.ts`, `function localStep${index}(value: number): number {
  return value + ${index};
}

export function filler${index}(): number {
  return localStep${index}(${index});
}
`);
  }
}

/** Edits no resolver reads: versions, prose, scripts, dependency ranges, key order, and whitespace. */
function applyIrrelevantConfigEdits(repo: string): void {
  for (const manifestPath of MANIFEST_PATHS) {
    const manifest = readJson(repo, manifestPath);
    const { name, ...rest } = manifest;
    write(repo, manifestPath, `${JSON.stringify({
      ...rest,
      name,
      version: "2.5.0",
      description: `Rewritten ${manifestPath}`,
      scripts: { build: "tsc -b --force", test: "vitest run" },
      dependencies: { ...(manifest.dependencies as Record<string, string> | undefined), "left-pad": "^1.3.0" },
      devDependencies: { typescript: "~5.9.0" },
    }, null, 4)}\n\n`);
  }
  write(repo, "tsconfig.json", `// Shared compiler options.\n{\n    "compilerOptions": { "strict": true, "target": "ES2022", },\n}\n`);
  write(repo, "packages/app/tsconfig.json", `{
    /* Aliases are unchanged; only layout and unrelated options differ. */
    "extends": "../../tsconfig.json",
    "compilerOptions": {
        "noEmit": true,
        "baseUrl": ".",
        "paths": {
            "~/*": [
                "src/*",
            ],
        },
    },
}
`);
}

interface GraphSnapshot {
  symbols: string[];
  edges: string[];
}

function graphSnapshot(database: Database, branch: string): GraphSnapshot {
  const symbols = database.getSymbolsForBranch(branch);
  const labels = new Map(symbols.map((symbol) => [
    symbol.id,
    `${symbol.filePath}#${symbol.name}:${symbol.kind}@${symbol.startLine}:${symbol.startCol}`,
  ]));
  const edges = symbols.flatMap((symbol) => database.getCallees(symbol.id, branch).map((edge) => {
    const target = edge.toSymbolId ? labels.get(edge.toSymbolId) ?? `foreign:${edge.toSymbolId}` : "unresolved";
    return `${labels.get(edge.fromSymbolId)} -> ${edge.targetName} => ${target} [${edge.callType}@${edge.line}:${edge.col}]`;
  }));
  return { symbols: [...labels.values()].sort(), edges: edges.sort() };
}

/** The file a caller's call edge resolves to, or "unresolved". */
function calleeFile(snapshot: GraphSnapshot, caller: string, targetName: string): string | undefined {
  const edge = snapshot.edges.find((candidate) =>
    candidate.includes(`#${caller}:`) && candidate.includes(` -> ${targetName} => `) && candidate.includes("[Call@"));
  return edge?.split(" => ")[1]?.split(" [")[0]?.split("#")[0];
}

function artifactPath(repo: string, fileName: string, branch: string): string {
  const extension = path.extname(fileName);
  return path.join(
    repo,
    ".opencode",
    "index",
    `${fileName.slice(0, fileName.length - extension.length)}.${hashContent(branch).slice(0, 16)}${extension}`,
  );
}

const RESOLUTION_METADATA_PREFIX = "index.localModuleResolutionConfigHash";

function resolutionMetadataKey(branch: string): string {
  return `${RESOLUTION_METADATA_PREFIX}.${hashContent(branch).slice(0, 24)}`;
}

function listSources(root: string, directory = ""): string[] {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const relativePath = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return entry.name.startsWith(".") ? [] : listSources(root, relativePath);
    return isJavaScriptFamilyFilePath(relativePath) ? [relativePath] : [];
  }).sort();
}

function fileLoader(root: string): (filePath: string) => string | undefined {
  return (filePath) => {
    try {
      return fs.readFileSync(path.join(root, filePath), "utf8");
    } catch {
      return undefined;
    }
  };
}

/** The digest of raw config text and missing lookups that versions before resolver-input digests stored. */
function rawTextConfigHash(root: string): string {
  const importerPaths = listSources(root);
  const loadFileText = fileLoader(root);
  const tsconfig = new TsConfigPathAliasCache(loadFileText).getConfigState(importerPaths);
  const packageManifests = getLocalWorkspacePackageManifestPaths(importerPaths, loadFileText)
    .map((manifestPath) => [manifestPath, loadFileText(manifestPath) ?? null] as const);
  return hashContent(JSON.stringify({ tsconfig, packageManifests }));
}

function resolutionState(root: string): ReturnType<typeof computeResolutionConfigState> {
  const importerPaths = listSources(root);
  const loadFileText = fileLoader(root);
  return computeResolutionConfigState({
    importerPaths,
    loadFileText,
    pathAliasCache: new TsConfigPathAliasCache(loadFileText),
    workspacePackages: getLocalWorkspacePackages(importerPaths, loadFileText),
    hash: hashContent,
    packageManifestMaxBytes: 64 * 1024,
  });
}

describe("resolution config state", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "resolution-state-test-"));
    writeWorkspace(root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("ignores config text and missing lookups that no resolution reads", () => {
    const before = resolutionState(root);
    const rawBefore = rawTextConfigHash(root);

    applyIrrelevantConfigEdits(root);
    // A new source directory adds missing config lookups and nothing else.
    write(root, "tools/scripts/run.ts", `export function run(): void {}\n`);
    // A nested config and manifest that resolve like their parents are not boundaries.
    write(root, "src/filler/tsconfig.json", `{ "extends": "../../tsconfig.json" }\n`);
    write(root, "packages/app/src/nested/tsconfig.json", `{ "extends": "../../tsconfig.json" }\n`);
    writeJson(root, "packages/app/src/nested/package.json", { type: "module" });

    expect(rawTextConfigHash(root)).not.toBe(rawBefore);
    expect(resolutionState(root)).toEqual(before);
  });

  it.each([
    ["an alias target", (): void => write(root, "packages/app/tsconfig.json",
      `{ "compilerOptions": { "baseUrl": ".", "paths": { "~/*": ["src/alt/*"] } } }\n`)],
    ["an alias base directory", (): void => write(root, "packages/app/tsconfig.json",
      `{ "compilerOptions": { "baseUrl": "src", "paths": { "~/*": ["src/*"] } } }\n`)],
    ["an inherited alias", (): void => write(root, "tsconfig.json",
      `{ "compilerOptions": { "baseUrl": ".", "paths": { "#root/*": ["src/*"] } } }\n`)],
    ["a nested config that drops the aliases", (): void => write(root, "packages/app/src/nested/tsconfig.json", "{}\n")],
    ["a conditional export target", (): void => writeJson(root, "packages/lib/package.json", {
      ...readJson(root, "packages/lib/package.json"),
      exports: { ".": { import: "./src/alt.ts", require: "./src/required.ts" } },
    })],
    ["the order of export conditions", (): void => writeJson(root, "packages/lib/package.json", {
      ...readJson(root, "packages/lib/package.json"),
      exports: { ".": { default: "./src/alt.ts", import: "./src/index.ts" } },
    })],
    ["a package name", (): void => writeJson(root, "packages/lib/package.json", {
      ...readJson(root, "packages/lib/package.json"),
      name: "@fixture/renamed",
    })],
    ["workspace membership", (): void => writeJson(root, "package.json", {
      ...readJson(root, "package.json"),
      workspaces: ["packages/app", "packages/cjs"],
    })],
    ["a duplicate package name", (): void => {
      writeJson(root, "packages/copy/package.json", { name: "@fixture/lib", exports: "./index.ts" });
      write(root, "packages/copy/index.ts", `export function libFn(): number {\n  return 9;\n}\n`);
    }],
    ["a package format", (): void => writeJson(root, "packages/cjs/package.json", {
      ...readJson(root, "packages/cjs/package.json"),
      type: "module",
    })],
    ["a nested package format boundary", (): void => writeJson(root, "packages/app/src/nested/package.json", {})],
    ["a manifest too large to read a format from", (): void => writeJson(root, "packages/cjs/package.json", {
      ...readJson(root, "packages/cjs/package.json"),
      description: "x".repeat(70 * 1024),
    })],
  ])("changes with %s", (_label, edit) => {
    const before = resolutionState(root);
    edit();
    expect(resolutionState(root).configHash).not.toBe(before.configHash);
  });

  it("limits a change to the files whose recorded dependencies read it", () => {
    const before = resolutionState(root);
    writeJson(root, "packages/lib/package.json", {
      ...readJson(root, "packages/lib/package.json"),
      exports: { ".": "./src/alt.ts" },
    });
    write(root, "packages/app/src/nested/tsconfig.json", "{}\n");
    const change = createResolutionConfigChange(before, resolutionState(root));

    expect(change.affects(["#", "#@fixture/lib", "packages/app/src/use-lib.ts"])).toBe(true);
    expect(change.affects(["#", "#@fixture/later", "packages/app/src/use-later.ts"])).toBe(false);
    expect(change.affects(["#", "packages/app/src/nested/use-nested.ts"])).toBe(true);
    // A dependency on a module under the changed alias scope counts, wherever the importer is.
    expect(change.affects(["#", "src/filler/filler-0.ts", "packages/app/src/nested/use-nested.ts"])).toBe(true);
    expect(change.affects(["#", "src/filler/filler-0.ts", "?packages/app/src/nested/use-nested"])).toBe(false);
    // A record captured before package lookups were recorded may hide one.
    expect(change.affects(["src/filler/filler-0.ts"])).toBe(true);
    expect(change.affects(["#", "/outside/knowledge-base/file.ts"])).toBe(false);
  });
});

describe("resolution config invalidation", () => {
  let tempDir: string;
  let repo: string;
  let config: ParsedCodebaseIndexConfig;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  const openIndexers: Indexer[] = [];

  beforeEach(() => {
    // Package-format lookups compare real paths, and macOS temp paths are symlinked.
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "resolution-invalidation-test-")));
    repo = path.join(tempDir, "repo");
    fs.mkdirSync(repo);
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test User"]);
    writeWorkspace(repo);
    git(repo, ["add", "-A"]);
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
      customProvider: {
        baseUrl: "http://localhost:11434/v1",
        model: "mock-model",
        dimensions: 8,
      },
      indexing: { watchFiles: false, autoGc: false },
    });
  });

  afterEach(async () => {
    for (const indexer of openIndexers.splice(0)) await indexer.close();
    fetchSpy.mockRestore();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function createIndexer(root: string): Indexer {
    const indexer = new Indexer(root, config, "opencode");
    openIndexers.push(indexer);
    return indexer;
  }

  async function databaseOf(indexer: Indexer): Promise<Database> {
    await indexer.getStatus();
    return (indexer as unknown as { database: Database }).database;
  }

  async function closeIndexer(indexer: Indexer): Promise<void> {
    openIndexers.splice(openIndexers.indexOf(indexer), 1);
    await indexer.close();
  }

  async function indexRepo(branch = "main"): Promise<{ stats: IndexStats; snapshot: GraphSnapshot }> {
    const indexer = createIndexer(repo);
    const stats = await indexer.index();
    const snapshot = graphSnapshot(await databaseOf(indexer), branch);
    await closeIndexer(indexer);
    return { stats, snapshot };
  }

  let scratchCount = 0;

  /** Indexes a copy of the working tree that has no index, as the reference result. */
  async function scratchSnapshot(branch = "main"): Promise<{ stats: IndexStats; snapshot: GraphSnapshot }> {
    scratchCount += 1;
    const scratch = path.join(tempDir, `scratch-${scratchCount}`);
    fs.cpSync(repo, scratch, {
      recursive: true,
      filter: (source) => path.basename(source) !== ".opencode",
    });
    const indexer = createIndexer(scratch);
    const stats = await indexer.index();
    const snapshot = graphSnapshot(await databaseOf(indexer), branch);
    await closeIndexer(indexer);
    return { stats, snapshot };
  }

  function storedResolutionHash(branch = "main"): string | null {
    const database = new Database(path.join(repo, ".opencode", "index", "codebase.db"));
    try {
      return database.getMetadata(resolutionMetadataKey(branch));
    } finally {
      database.close();
    }
  }

  /** Rewrites the stored state to what a version before resolver-input digests left behind. */
  function downgradeStoredState(rawHash: string, branch = "main"): void {
    const database = new Database(path.join(repo, ".opencode", "index", "codebase.db"));
    try {
      database.setMetadata(resolutionMetadataKey(branch), rawHash);
    } finally {
      database.close();
    }
    const graphPath = artifactPath(repo, "file-dependencies.json", branch);
    const graph = JSON.parse(fs.readFileSync(graphPath, "utf8")) as {
      entries: Record<string, string[]>;
      resolutionConfig?: unknown;
    };
    delete graph.resolutionConfig;
    for (const [filePath, keys] of Object.entries(graph.entries)) {
      graph.entries[filePath] = keys.filter((key) => !key.startsWith("#"));
    }
    fs.writeFileSync(graphPath, JSON.stringify(graph));
  }

  function expectBaselineEdges(snapshot: GraphSnapshot): void {
    expect(calleeFile(snapshot, "useAlias", "helper")).toBe("packages/app/src/helpers.ts");
    expect(calleeFile(snapshot, "useNested", "helper")).toBe("packages/app/src/helpers.ts");
    expect(calleeFile(snapshot, "useLib", "libFn")).toBe("packages/lib/src/index.ts");
    expect(calleeFile(snapshot, "useLater", "later")).toBe("unresolved");
    expect(calleeFile(snapshot, "useCjs", "cjsHelper")).toBe("packages/cjs/lib.js");
  }

  it.each(process.platform === "win32" ? ["__proto__"] : ["__proto__", "?lib"])("keeps a config-dependent call edge current in %s", async (dir) => {
    const setAlias = (target: string): void => writeJson(repo, `${dir}/tsconfig.json`, {
      compilerOptions: { baseUrl: ".", paths: { "tools/*": [`${target}/*`] } },
    });
    write(repo, `${dir}/one/support.ts`, "export function showThing() { return 1; }\n");
    write(repo, `${dir}/two/support.ts`, "export function showThing() { return 2; }\n");
    write(repo, `${dir}/caller.ts`, 'import { showThing } from "tools/support";\nexport function runTask() { return showThing(); }\n');
    setAlias("one");
    const initial = await indexRepo();
    expect(calleeFile(initial.snapshot, "runTask", "showThing")).toBe(`${dir}/one/support.ts`);
    setAlias("two");
    const { snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "runTask", "showThing")).toBe(`${dir}/two/support.ts`);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
  });

  it("adopts a matching legacy digest on explicit index even when retrieval is already current", async () => {
    await indexRepo();
    const rawHash = rawTextConfigHash(repo);
    const currentHash = storedResolutionHash();
    downgradeStoredState(rawHash);
    const indexer = createIndexer(repo);
    configureAutoIndex(repo, "opencode", config, () => indexer, { synchronizeBackgroundWorker: false });
    try {
      expect((await indexer.getIndexFreshness()).current).toBe(true);
      expect(storedResolutionHash()).toBe(rawHash);
      const result = await runCoordinatedIndex(repo, "opencode", false);
      expect(result).toMatchObject({ outcome: "ready", stats: { reprocessedFiles: 0 } });
      expect(storedResolutionHash()).toBe(currentHash);
      expect(await runCoordinatedIndex(repo, "opencode", false)).toMatchObject({ outcome: "ready", skipped: true });
    } finally {
      await resetAutoIndexCoordinatorsForTests();
      await closeIndexer(indexer);
    }
    applyIrrelevantConfigEdits(repo);
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);
  });

  it("reprocesses nothing for manifest and config edits that leave resolution unchanged", async () => {
    const initial = await indexRepo();
    expectBaselineEdges(initial.snapshot);
    const totalFiles = initial.stats.reprocessedFiles ?? 0;
    expect(totalFiles).toBeGreaterThan(FILLER_FILE_COUNT);
    const storedBefore = storedResolutionHash();

    applyIrrelevantConfigEdits(repo);
    const embeddingRequests = fetchSpy.mock.calls.length;
    const unchanged = await indexRepo();
    expect(unchanged.stats.reprocessedFiles).toBe(0);
    expect(fetchSpy.mock.calls.length).toBe(embeddingRequests);
    expect(unchanged.snapshot).toEqual(initial.snapshot);
    expect(storedResolutionHash()).toBe(storedBefore);

    // A new directory without any config only adds its own file.
    write(repo, "tools/scripts/run.ts", `export function run(): number {\n  return 1;\n}\n`);
    const added = await indexRepo();
    expect(added.stats.reprocessedFiles).toBe(1);
    expect(added.snapshot.edges).toEqual(initial.snapshot.edges);
    expect(storedResolutionHash()).toBe(storedBefore);

    const indexer = createIndexer(repo);
    expect((await indexer.index()).reprocessedFiles).toBe(0);
  });

  it("re-resolves only the importers of a package whose conditional export changes", async () => {
    await indexRepo();
    writeJson(repo, "packages/lib/package.json", {
      ...readJson(repo, "packages/lib/package.json"),
      version: "3.0.0",
      exports: { ".": { import: "./src/alt.ts", require: "./src/required.ts" } },
    });

    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useLib", "libFn")).toBe("packages/lib/src/alt.ts");
    expect(stats.reprocessedFiles).toBe(1);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);
  });

  it("tracks a workspace re-export for each importer, including cached resolutions", async () => {
    write(repo, "packages/app/src/barrel.ts", 'export * from "@fixture/lib";\n');
    for (const caller of ["firstReader", "secondReader"]) {
      write(repo, `packages/app/src/${caller}.ts`, `import { libFn } from "./barrel";
export function ${caller}() { return libFn(); }
`);
    }
    const initial = await indexRepo();
    writeJson(repo, "packages/lib/package.json", {
      ...readJson(repo, "packages/lib/package.json"),
      exports: { ".": "./src/alt.ts" },
    });
    const { snapshot, stats } = await indexRepo();
    for (const caller of ["firstReader", "secondReader"]) {
      expect(calleeFile(initial.snapshot, caller, "libFn")).toBe("packages/lib/src/index.ts");
      expect(calleeFile(snapshot, caller, "libFn")).toBe("packages/lib/src/alt.ts");
    }
    expect(stats.reprocessedFiles).toBeLessThan(FILLER_FILE_COUNT);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
  });

  it("follows an alias across a re-export outside the caller's scope on an upgraded index", async () => {
    write(repo, "packages/app/src/barrel.ts", 'export { helper } from "~/helpers";\n');
    write(repo, "src/outside.ts", `import { helper } from "../packages/app/src/barrel";
export function outsideReader() { return helper(); }
`);
    const initial = await indexRepo();
    expect(calleeFile(initial.snapshot, "outsideReader", "helper")).toBe("packages/app/src/helpers.ts");
    downgradeStoredState(rawTextConfigHash(repo));
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);

    writeJson(repo, "packages/app/tsconfig.json", {
      compilerOptions: { baseUrl: ".", paths: { "~/*": ["src/alt/*"] } },
    });
    const { snapshot, stats } = await indexRepo();
    expect(calleeFile(snapshot, "outsideReader", "helper")).toBe("packages/app/src/alt/helpers.ts");
    expect(stats.reprocessedFiles).toBeLessThan(FILLER_FILE_COUNT);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
  });

  it("re-resolves only the files under a config whose alias changes", async () => {
    const initial = await indexRepo();
    write(repo, "packages/app/tsconfig.json", `{
  "extends": "../../tsconfig.json",
  "compilerOptions": { "baseUrl": ".", "paths": { "~/*": ["src/alt/*"] } }
}
`);

    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useAlias", "helper")).toBe("packages/app/src/alt/helpers.ts");
    expect(calleeFile(snapshot, "useNested", "helper")).toBe("packages/app/src/alt/helpers.ts");
    expect(stats.reprocessedFiles).toBe(listSources(repo, "packages/app").length);
    expect(stats.reprocessedFiles).toBeLessThan((initial.stats.reprocessedFiles ?? 0) - FILLER_FILE_COUNT);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);
  });

  it("re-resolves the files a new nested config takes the aliases from", async () => {
    await indexRepo();
    write(repo, "packages/app/src/nested/tsconfig.json", "{}\n");

    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useNested", "helper")).toBe("unresolved");
    expect(calleeFile(snapshot, "useAlias", "helper")).toBe("packages/app/src/helpers.ts");
    expect(stats.reprocessedFiles).toBe(1);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);

    fs.rmSync(path.join(repo, "packages/app/src/nested/tsconfig.json"));
    const restored = await indexRepo();
    expect(calleeFile(restored.snapshot, "useNested", "helper")).toBe("packages/app/src/helpers.ts");
    expect(restored.stats.reprocessedFiles).toBe(1);
  });

  it("re-resolves importers when a package leaves or joins the workspace", async () => {
    await indexRepo();
    writeJson(repo, "package.json", { ...readJson(repo, "package.json"), workspaces: ["packages/app", "packages/cjs"] });

    const excluded = await indexRepo();
    expect(calleeFile(excluded.snapshot, "useLib", "libFn")).toBe("unresolved");
    expect(excluded.stats.reprocessedFiles).toBe(1);
    expect(excluded.snapshot).toEqual((await scratchSnapshot()).snapshot);

    writeJson(repo, "package.json", { ...readJson(repo, "package.json"), workspaces: ["packages/*"] });
    writeJson(repo, "packages/later/package.json", { name: "@fixture/later", exports: "./src/index.ts" });
    write(repo, "packages/later/src/index.ts", `export function later(): number {\n  return 7;\n}\n`);

    const joined = await indexRepo();
    expect(calleeFile(joined.snapshot, "useLib", "libFn")).toBe("packages/lib/src/index.ts");
    expect(calleeFile(joined.snapshot, "useLater", "later")).toBe("packages/later/src/index.ts");
    // The two importers and the new package's own source.
    expect(joined.stats.reprocessedFiles).toBe(3);
    expect(joined.snapshot).toEqual((await scratchSnapshot()).snapshot);
  });

  it("re-resolves a CommonJS binding when the nearest package format flips", async () => {
    await indexRepo();
    writeJson(repo, "packages/cjs/package.json", { ...readJson(repo, "packages/cjs/package.json"), type: "module" });

    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useCjs", "cjsHelper")).toBe("unresolved");
    expect(stats.reprocessedFiles).toBe(1);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
  });

  it("re-resolves an importer when a file it probed for appears or disappears", async () => {
    await indexRepo();
    fs.rmSync(path.join(repo, "packages/app/src/helpers.ts"));
    write(repo, "packages/app/src/helpers/index.ts", `export function helper(): number {\n  return 8;\n}\n`);
    applyIrrelevantConfigEdits(repo);

    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useAlias", "helper")).toBe("packages/app/src/helpers/index.ts");
    // The new module and the two importers that probed for it.
    expect(stats.reprocessedFiles).toBe(3);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
  });

  it("seeds a new branch without reprocessing for manifest edits, and targets a real change", async () => {
    const main = await indexRepo();
    const totalFiles = main.stats.reprocessedFiles ?? 0;

    git(repo, ["checkout", "-b", "release-bump"]);
    applyIrrelevantConfigEdits(repo);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "bump versions"]);
    const bumped = await indexRepo("release-bump");
    expect(bumped.stats.seededFrom).toBe("main");
    expect(bumped.stats.reprocessedFiles).toBe(0);
    expect(bumped.snapshot).toEqual(main.snapshot);
    expect(bumped.snapshot).toEqual((await scratchSnapshot("release-bump")).snapshot);

    git(repo, ["checkout", "-b", "feature"]);
    writeJson(repo, "packages/lib/package.json", {
      ...readJson(repo, "packages/lib/package.json"),
      version: "9.0.0",
      exports: { ".": { import: "./src/alt.ts" } },
    });
    write(repo, "packages/app/tsconfig.json", `{ "compilerOptions": { "baseUrl": ".", "paths": { "~/*": ["src/alt/*"] } } }\n`);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "feature"]);
    const feature = await indexRepo("feature");
    expect(feature.stats.seededFrom).toBeDefined();
    expect(calleeFile(feature.snapshot, "useLib", "libFn")).toBe("packages/lib/src/alt.ts");
    expect(calleeFile(feature.snapshot, "useAlias", "helper")).toBe("packages/app/src/alt/helpers.ts");
    expect(feature.stats.reprocessedFiles).toBe(listSources(repo, "packages/app").length);
    expect(feature.stats.reprocessedFiles).toBeLessThan(totalFiles - FILLER_FILE_COUNT);
    expect(feature.snapshot).toEqual((await scratchSnapshot("feature")).snapshot);

    // The donor branch keeps its own targets.
    const reader = createIndexer(repo);
    expect(graphSnapshot(await databaseOf(reader), "main").edges).toEqual(main.snapshot.edges);
  });

  it("adopts an index stored under the raw-text digest when no config text changed", async () => {
    const initial = await indexRepo();
    const rawHash = rawTextConfigHash(repo);
    const currentHash = storedResolutionHash();
    expect(currentHash).not.toBe(rawHash);
    downgradeStoredState(rawHash);

    const indexer = createIndexer(repo);
    expect((await indexer.getIndexFreshness()).current).toBe(true);
    await closeIndexer(indexer);
    const adopted = await indexRepo();
    expect(adopted.stats.reprocessedFiles).toBe(0);
    expect(adopted.snapshot).toEqual(initial.snapshot);
    expect(storedResolutionHash()).toBe(currentHash);

    applyIrrelevantConfigEdits(repo);
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);

    // Records carried over from the older version never named the packages they looked up.
    writeJson(repo, "packages/later/package.json", { name: "@fixture/later", exports: "./src/index.ts" });
    write(repo, "packages/later/src/index.ts", `export function later(): number {\n  return 7;\n}\n`);
    const changed = await indexRepo();
    expect(calleeFile(changed.snapshot, "useLater", "later")).toBe("packages/later/src/index.ts");
    expect(changed.stats.reprocessedFiles).toBe(listSources(repo).length);
    expect(changed.snapshot).toEqual((await scratchSnapshot()).snapshot);

    // Every record now names its packages, so the next package change is targeted.
    writeJson(repo, "packages/later/package.json", { name: "@fixture/later", exports: "./src/other.ts" });
    const targeted = await indexRepo();
    expect(calleeFile(targeted.snapshot, "useLater", "later")).toBe("unresolved");
    expect(targeted.stats.reprocessedFiles).toBe(1);
  });

  it("re-resolves every JavaScript file once when a raw-text digest no longer matches", async () => {
    await indexRepo();
    downgradeStoredState(rawTextConfigHash(repo));
    writeJson(repo, "packages/lib/package.json", {
      ...readJson(repo, "packages/lib/package.json"),
      exports: { ".": { import: "./src/alt.ts" } },
    });

    const indexer = createIndexer(repo);
    expect((await indexer.getIndexFreshness()).current).toBe(false);
    await closeIndexer(indexer);
    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useLib", "libFn")).toBe("packages/lib/src/alt.ts");
    expect(stats.reprocessedFiles).toBe(listSources(repo).length);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);

    applyIrrelevantConfigEdits(repo);
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);
  });

  it.each([
    ["is missing", (graphPath: string): void => fs.rmSync(graphPath)],
    ["describes other resolver inputs than the stored edges", (graphPath: string): void => {
      const graph = JSON.parse(fs.readFileSync(graphPath, "utf8")) as { resolutionConfig: { configHash: string } };
      graph.resolutionConfig.configHash = "resolution-1:0000000000000000";
      fs.writeFileSync(graphPath, JSON.stringify(graph));
    }],
  ])("falls back to every JavaScript file when the dependency record %s", async (_label, damage) => {
    await indexRepo();
    damage(artifactPath(repo, "file-dependencies.json", "main"));
    writeJson(repo, "packages/lib/package.json", {
      ...readJson(repo, "packages/lib/package.json"),
      exports: { ".": { import: "./src/alt.ts" } },
    });

    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useLib", "libFn")).toBe("packages/lib/src/alt.ts");
    expect(stats.reprocessedFiles).toBe(listSources(repo).length);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);
  });

  it("finishes a resolution change after an interrupted run", async () => {
    await indexRepo();
    const storedBefore = storedResolutionHash();
    writeJson(repo, "packages/lib/package.json", {
      ...readJson(repo, "packages/lib/package.json"),
      exports: { ".": { import: "./src/alt.ts" } },
    });
    write(repo, "src/filler/filler-0.ts", `export function filler0(): number {\n  return 100;\n}\n`);

    const controller = new AbortController();
    const interrupted = createIndexer(repo);
    await expect(interrupted.index((progress) => {
      if (progress.phase === "embedding" || progress.phase === "storing") controller.abort();
    }, { signal: controller.signal })).rejects.toThrow();
    await closeIndexer(interrupted);
    expect(storedResolutionHash()).toBe(storedBefore);

    const { stats, snapshot } = await indexRepo();
    expect(calleeFile(snapshot, "useLib", "libFn")).toBe("packages/lib/src/alt.ts");
    expect(stats.reprocessedFiles).toBe(2);
    expect(snapshot).toEqual((await scratchSnapshot()).snapshot);
    expect((await indexRepo()).stats.reprocessedFiles).toBe(0);
  });
});
