import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { FileWatcher, GitHeadWatcher, FileChange, createWatcherWithIndexer } from "../src/watcher/index.js";
import { ParsedCodebaseIndexConfig } from "../src/config/schema.js";
import { IndexLockContentionError } from "../src/indexer/index-lock.js";
import { Indexer } from "../src/indexer/index.js";
import { parseConfig } from "../src/config/schema.js";
import * as autoIndex from "../src/utils/auto-index.js";

const createTestConfig = (overrides: Partial<ParsedCodebaseIndexConfig> = {}): ParsedCodebaseIndexConfig => ({
  embeddingProvider: "auto",
  embeddingModel: undefined,
  scope: "project",
  include: ["**/*.ts", "**/*.js"],
  exclude: [],
  indexing: {
    autoIndex: false,
    autoIndexWaitMs: 10_000,
    autoIndexMaxRetries: 5,
    autoIndexRetryDelayMs: 100,
    watchFiles: true,
    pauseBackgroundIndexingOnBattery: false,
    maxFileSize: 1048576,
    maxChunksPerFile: 100,
    semanticOnly: false,
    retries: 3,
    retryDelayMs: 1000,
    autoGc: true,
    gcIntervalDays: 7,
    gcOrphanThreshold: 100,
    requireProjectMarker: true,
    includeIgnored: [],
    includeExcluded: [],
  },
  search: {
    maxResults: 20,
    minScore: 0.1,
    includeContext: true,
    hybridWeight: 0.5,
    fusionStrategy: "rrf",
    rrfK: 60,
    rerankTopN: 20,
    contextLines: 0,
    routingHints: true,
    routingGraphHandoffHints: false,
    routingHintRole: "system",
  },
  debug: {
    enabled: false,
    logLevel: "info",
    logSearch: true,
    logEmbedding: true,
    logCache: true,
    logGc: true,
    logBranch: true,
    metrics: true,
  },
  ...overrides,
});

const waitForIndexerCalls = async (
  indexer: { index: ReturnType<typeof vi.fn> },
  expectedCalls: number,
  timeoutMs = 3000,
): Promise<void> => {
  await vi.waitFor(() => {
    expect(indexer.index).toHaveBeenCalledTimes(expectedCalls);
  }, { timeout: timeoutMs });
};

const writeUntilObserved = async (
  write: (attempt: number) => void,
  assertion: () => void,
  timeoutMs = 10000,
): Promise<void> => {
  const startedAt = Date.now();
  let attempt = 0;
  let lastError: unknown;

  while (Date.now() - startedAt < timeoutMs) {
    write(attempt++);
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    try {
      await vi.waitFor(assertion, { timeout: Math.min(2500, remainingMs), interval: 50 });
      return;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
};

describe("FileWatcher", () => {
  let tempDir: string;
  let watcher: FileWatcher;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-test-"));
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
  });

  afterEach(async () => {
    await watcher?.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("constructor and lifecycle", () => {
    it("should create watcher without starting", () => {
      watcher = new FileWatcher(tempDir, createTestConfig(), "opencode");
      expect(watcher.isRunning()).toBe(false);
    });

    it("should start and stop correctly", () => {
      watcher = new FileWatcher(tempDir, createTestConfig(), "opencode");
      const handler = vi.fn();

      watcher.start(handler);
      expect(watcher.isRunning()).toBe(true);

      watcher.stop();
      expect(watcher.isRunning()).toBe(false);
    });

    it("should not start twice", () => {
      watcher = new FileWatcher(tempDir, createTestConfig(), "opencode");
      const handler1 = vi.fn();
      const handler2 = vi.fn();

      watcher.start(handler1);
      watcher.start(handler2);

      expect(watcher.isRunning()).toBe(true);
    });

    it("should clear pending changes on stop", () => {
      watcher = new FileWatcher(tempDir, createTestConfig(), "opencode");
      const handler = vi.fn();

      watcher.start(handler);
      watcher.stop();

      expect(watcher.isRunning()).toBe(false);
    });
  });

  it("reports pending changes and active callbacks as busy for idle shutdown", async () => {
    watcher = new FileWatcher(tempDir, createTestConfig(), "opencode");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const handler = vi.fn(async () => held);
    watcher.start(handler);
    expect(watcher.isBusy()).toBe(true);
    try {
      await watcher.waitUntilReady();
      await vi.waitFor(() => expect(watcher.isBusy()).toBe(false));
      fs.writeFileSync(path.join(tempDir, "src", "idle-guard.ts"), "export const value = 1;");
      await vi.waitFor(() => expect(watcher.isBusy()).toBe(true), { timeout: 5000 });
      await vi.waitFor(() => expect(handler).toHaveBeenCalled(), { timeout: 5000 });
      expect(watcher.isBusy()).toBe(true);
      release();
      await vi.waitFor(() => expect(watcher.isBusy()).toBe(false));
    } finally {
      release();
    }
  });

  describe("file filtering", () => {
    it.each(["chokidar", "native"] as const)("watches only selected build paths with %s", async (backend) => {
      const buildFile = path.join(tempDir, "BUILD-source", "nested", "index.ts");
      const siblingBuildFile = path.join(tempDir, "BUILD-sibling", "nested", "index.ts");
      const rootBuildFile = path.join(tempDir, "build-helper.ts");
      const explicitlyExcluded = path.join(tempDir, "BUILD-source", "excluded", "skip.ts");
      fs.mkdirSync(path.dirname(buildFile), { recursive: true });
      fs.mkdirSync(path.dirname(siblingBuildFile), { recursive: true });
      fs.mkdirSync(path.dirname(explicitlyExcluded), { recursive: true });
      const changes: FileChange[] = [];
      const config = createTestConfig({
        exclude: ["**/BUILD-source/excluded/**"],
        include: ["**/*.ts"],
      });
      config.indexing.includeExcluded = ["BUILD-source/**"];
      watcher = new FileWatcher(
        tempDir,
        config,
        "opencode",
        { backend },
      );
      watcher.start(async (batch) => { changes.push(...batch); });
      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => {
          fs.writeFileSync(buildFile, `export const build = ${attempt};`);
          fs.writeFileSync(siblingBuildFile, `export const sibling = ${attempt};`);
          fs.writeFileSync(rootBuildFile, `export const rebuild = ${attempt};`);
          fs.writeFileSync(explicitlyExcluded, `export const excluded = ${attempt};`);
        },
        () => expect(changes.some((change) => change.path === buildFile)).toBe(true),
      );

      expect(changes.some((change) => change.path === explicitlyExcluded)).toBe(false);
      expect(changes.some((change) => change.path === siblingBuildFile)).toBe(false);
      expect(changes.some((change) => change.path === rootBuildFile)).toBe(false);
    });

    it.each(["chokidar", "native"] as const)("watches a selected root build file with %s", async (backend) => {
      const rootBuildFile = path.join(tempDir, "build-helper.ts");
      const config = createTestConfig({ include: ["**/*.ts"] });
      config.indexing.includeExcluded = ["build-helper.ts"];
      const changes: FileChange[] = [];
      watcher = new FileWatcher(tempDir, config, "opencode", { backend });
      watcher.start(async (batch) => { changes.push(...batch); });
      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => fs.writeFileSync(rootBuildFile, `export const build = ${attempt};`),
        () => expect(changes.some((change) => change.path === rootBuildFile)).toBe(true),
      );
    });

    it("never watches a protected runtime index path even when explicitly selected", async () => {
      const protectedRoot = path.join(tempDir, "runtime-cache");
      const protectedFile = path.join(protectedRoot, "selected.ts");
      const siblingFile = path.join(tempDir, "src", "selected.ts");
      fs.mkdirSync(protectedRoot, { recursive: true });
      const config = createTestConfig({ include: ["**/*.ts"] });
      config.indexing.includeExcluded = ["runtime-cache/**"];
      const changes: FileChange[] = [];
      watcher = new FileWatcher(tempDir, config, "codex", { backend: "chokidar", indexPath: protectedRoot });
      watcher.start(async (batch) => { changes.push(...batch); });
      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => {
          fs.writeFileSync(protectedFile, `export const protectedValue = ${attempt};`);
          fs.writeFileSync(siblingFile, `export const siblingValue = ${attempt};`);
        },
        () => expect(changes.some((change) => change.path === siblingFile)).toBe(true),
      );

      expect(changes.some((change) => change.path === protectedFile)).toBe(false);
    });

    it("watches selected files below ignored parents without emitting unrelated ignored paths", async () => {
      const selectedPath = path.join(tempDir, "generated", "nested", "selected.ts");
      const unrelatedPath = path.join(tempDir, "other-generated", "unrelated.ts");
      fs.mkdirSync(path.dirname(selectedPath), { recursive: true });
      fs.mkdirSync(path.dirname(unrelatedPath), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".gitignore"), "generated/\nother-generated/\n");
      const config = createTestConfig();
      config.indexing.includeIgnored = ["generated/nested/**"];
      const changes: FileChange[] = [];
      watcher = new FileWatcher(tempDir, config, "opencode", { backend: "chokidar" });
      watcher.start(async (batch) => { changes.push(...batch); });
      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => {
          fs.writeFileSync(selectedPath, `export const selected = ${attempt};`);
          fs.writeFileSync(unrelatedPath, `export const unrelated = ${attempt};`);
        },
        () => expect(changes.some((change) => change.path === selectedPath)).toBe(true),
      );

      expect(changes.some((change) => change.path === unrelatedPath)).toBe(false);
      changes.length = 0;
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(selectedPath, `export const updated = ${attempt};`),
        () => expect(changes).toContainEqual({ path: selectedPath, type: "change" }),
      );
    });

    it("watches an opted-in directory when reading its opt-in removes the ignore rule during setup", async () => {
      const gitignore = path.join(tempDir, ".gitignore");
      const generated = path.join(tempDir, "generated");
      const selectedPath = path.join(generated, "selected.ts");
      fs.mkdirSync(generated);
      fs.writeFileSync(gitignore, "generated\n");
      const config = createTestConfig();
      let selectionReads = 0;
      Object.defineProperty(config.indexing, "includeIgnored", {
        get: () => {
          // Startup refreshes the tracker twice before capturing Chokidar's traversal inputs.
          if (++selectionReads === 3) fs.rmSync(gitignore);
          return ["generated/**"];
        },
      });
      const changes: FileChange[] = [];
      watcher = new FileWatcher(tempDir, config, "opencode", { backend: "chokidar" });
      // Use polling so snapshot reconciliation cannot substitute for a missing subscription.
      const previousUsePolling = process.env.CHOKIDAR_USEPOLLING;
      const previousInterval = process.env.CHOKIDAR_INTERVAL;
      process.env.CHOKIDAR_USEPOLLING = "true";
      process.env.CHOKIDAR_INTERVAL = "100";
      try {
        watcher.start(async (batch) => { changes.push(...batch); });
      } finally {
        if (previousUsePolling === undefined) delete process.env.CHOKIDAR_USEPOLLING;
        else process.env.CHOKIDAR_USEPOLLING = previousUsePolling;
        if (previousInterval === undefined) delete process.env.CHOKIDAR_INTERVAL;
        else process.env.CHOKIDAR_INTERVAL = previousInterval;
      }
      await watcher.waitUntilReady();

      fs.writeFileSync(selectedPath, "export const selected = true;");
      await vi.waitFor(() => {
        expect(changes).toContainEqual({ path: selectedPath, type: "add" });
      }, { timeout: 3000 });
    });

    it("captures only matching include-pattern changes after watcher ready", async () => {
      const changes: FileChange[] = [];
      watcher = new FileWatcher(tempDir, createTestConfig({ include: ["**/*.ts"] }), "opencode");

      watcher.start(async (c) => {
        changes.push(...c);
      });

      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => {
          fs.writeFileSync(path.join(tempDir, "src", "test.ts"), `const x = ${attempt};`);
          fs.writeFileSync(path.join(tempDir, "src", "test.md"), `# README ${attempt}`);
        },
        () => expect(changes.some((change) => change.path.endsWith("test.ts"))).toBe(true),
      );

      const tsChanges = changes.filter((c) => c.path.endsWith(".ts"));
      const mdChanges = changes.filter((c) => c.path.endsWith(".md"));

      expect(tsChanges).toHaveLength(1);
      expect(mdChanges.length).toBe(0);
    });

    it("includes matching root-level files without missed events", async () => {
      const changes: FileChange[] = [];
      watcher = new FileWatcher(tempDir, createTestConfig({ include: ["**/*.ts"] }), "opencode");

      watcher.start(async (c) => {
        changes.push(...c);
      });

      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => fs.writeFileSync(path.join(tempDir, "root.ts"), `export const root = ${attempt};`),
        () => expect(changes.some((change) => change.path.endsWith("root.ts"))).toBe(true),
      );

      expect(changes.some((c) => c.path.endsWith("root.ts"))).toBe(true);
    });

    it("watches nested jsconfig changes outside source include patterns with Chokidar", async () => {
      const changes: FileChange[] = [];
      const configPath = path.join(tempDir, "packages", "app", "jsconfig.json");
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ compilerOptions: { baseUrl: "./src" } }));
      watcher = new FileWatcher(
        tempDir,
        createTestConfig({ include: ["**/*.ts"] }),
        "codex",
        { backend: "chokidar" },
      );

      watcher.start(async (batch) => {
        changes.push(...batch);
      });
      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => {
          fs.writeFileSync(configPath, JSON.stringify({ compilerOptions: { baseUrl: `./src-${attempt}` } }));
        },
        () => expect(changes).toContainEqual({ path: configPath, type: "change" }),
      );
    });

    it("watches an arbitrary local extends target with Chokidar", async () => {
      const appConfig = path.join(tempDir, "packages", "app", "tsconfig.json");
      const baseConfig = path.join(tempDir, "packages", "config", "base.json");
      fs.mkdirSync(path.dirname(appConfig), { recursive: true });
      fs.mkdirSync(path.dirname(baseConfig), { recursive: true });
      fs.writeFileSync(appConfig, JSON.stringify({ extends: "../config/base" }));
      fs.writeFileSync(baseConfig, JSON.stringify({ compilerOptions: { baseUrl: "./src" } }));
      const changes: FileChange[] = [];
      watcher = new FileWatcher(
        tempDir,
        createTestConfig({ include: ["**/*.ts"] }),
        "codex",
        { backend: "chokidar" },
      );

      watcher.start(async (batch) => {
        changes.push(...batch);
      });
      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          baseConfig,
          JSON.stringify({ compilerOptions: { baseUrl: `./src-${attempt}` } }),
        ),
        () => expect(changes).toContainEqual({ path: baseConfig, type: "change" }),
      );
    });

    it("watches only root-declared workspace manifests and refreshes ownership with Chokidar", async () => {
      const rootManifest = path.join(tempDir, "package.json");
      const packageManifest = path.join(tempDir, "packages", "shared", "package.json");
      const excludedManifest = path.join(tempDir, "packages", "private", "package.json");
      const newlyDeclaredManifest = path.join(tempDir, "tools", "private", "package.json");
      for (const manifestPath of [packageManifest, excludedManifest, newlyDeclaredManifest]) {
        fs.mkdirSync(path.join(path.dirname(manifestPath), "src"), { recursive: true });
        fs.writeFileSync(path.join(path.dirname(manifestPath), "src", "index.ts"), "export const value = 1;");
      }
      fs.writeFileSync(rootManifest, JSON.stringify({ workspaces: ["packages/*", "!packages/private"] }));
      fs.writeFileSync(packageManifest, JSON.stringify({ name: "@scope/shared", main: "./src/index.ts" }));
      fs.writeFileSync(excludedManifest, JSON.stringify({ name: "excluded", main: "./src/index.ts" }));
      fs.writeFileSync(newlyDeclaredManifest, JSON.stringify({ name: "private", main: "./src/index.ts" }));
      const changes: FileChange[] = [];
      watcher = new FileWatcher(
        tempDir,
        createTestConfig({ include: ["**/*.ts"] }),
        "codex",
        { backend: "chokidar" },
      );

      watcher.start(async (batch) => {
        changes.push(...batch);
      });
      await watcher.waitUntilReady();

      await writeUntilObserved(
        (attempt) => {
          fs.writeFileSync(
            packageManifest,
            JSON.stringify({ name: "@scope/shared", main: `./src-${attempt}/index.ts` }),
          );
          fs.writeFileSync(
            excludedManifest,
            JSON.stringify({ name: "excluded", main: `./src-${attempt}/index.ts` }),
          );
        },
        () => expect(changes).toContainEqual({ path: packageManifest, type: "change" }),
      );
      expect(changes.some((change) => change.path === excludedManifest)).toBe(false);

      changes.length = 0;
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          rootManifest,
          JSON.stringify({ attempt, workspaces: { packages: ["tools/*"] } }),
        ),
        () => expect(changes).toContainEqual({ path: rootManifest, type: "change" }),
      );

      changes.length = 0;
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          newlyDeclaredManifest,
          JSON.stringify({ name: "private", main: `./updated-${attempt}/index.ts` }),
        ),
        () => expect(changes).toContainEqual({ path: newlyDeclaredManifest, type: "change" }),
      );
    });

    it("should watch codex-native config without watching codex index files", async () => {
      const changes: FileChange[] = [];
      fs.mkdirSync(path.join(tempDir, ".codebase-index", "index"), { recursive: true });
      watcher = new FileWatcher(tempDir, createTestConfig({ include: ["**/*.ts"] }), "codex");

      watcher.start(async (c) => {
        changes.push(...c);
      });

      await watcher.waitUntilReady();

      fs.writeFileSync(path.join(tempDir, ".codebase-index", "index", "codebase.db"), "index");
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          path.join(tempDir, ".codebase-index", "config.json"),
          JSON.stringify({ attempt }),
        ),
        () => expect(
          changes.some((c) => c.path.endsWith(path.join(".codebase-index", "config.json"))),
        ).toBe(true),
      );

      expect(changes.some((c) => c.path.includes(path.join(".codebase-index", "index")))).toBe(false);
    });

    it("should watch legacy OpenCode config in codex mode without watching legacy index files", async () => {
      const changes: FileChange[] = [];
      fs.mkdirSync(path.join(tempDir, ".opencode"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".opencode", "codebase-index.json"), "{}");
      watcher = new FileWatcher(tempDir, createTestConfig({ include: ["**/*.ts"] }), "codex");

      watcher.start(async (c) => {
        changes.push(...c);
      });

      await watcher.waitUntilReady();

      fs.mkdirSync(path.join(tempDir, ".opencode", "index"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".opencode", "index", "codebase.db"), "index");
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          path.join(tempDir, ".opencode", "codebase-index.json"),
          JSON.stringify({ include: ["src/**/*.ts"], attempt }),
        ),
        () => expect(
          changes.some((c) => c.path.endsWith(path.join(".opencode", "codebase-index.json"))),
        ).toBe(true),
      );

      expect(changes.some((c) => c.path.includes(path.join(".opencode", "index")))).toBe(false);
    });
  });

  describe("createWatcherWithIndexer", () => {
    it("requests startup catch-up without an observer and does not wait for indexing to finish", async () => {
      const indexing = Promise.withResolvers<void>();
      const indexer = { index: vi.fn(() => indexing.promise) };
      const config = createTestConfig();
      config.indexing.autoIndex = true;
      const combinedWatcher = createWatcherWithIndexer(() => indexer, tempDir, config, "opencode");

      try {
        await waitForIndexerCalls(indexer, 1);
        await Promise.all([combinedWatcher.whenReady(), combinedWatcher.whenReady()]);
        indexing.resolve();
        await indexing.promise;
        expect(indexer.index).toHaveBeenCalledTimes(1);
      } finally {
        indexing.resolve();
        await combinedWatcher.stop();
      }
    }, 5000);

    it("makes a startup-gap edit searchable without a readiness observer", async () => {
      const config = parseConfig({
        include: ["**/*.ts"],
        indexing: { mode: "structural", autoIndex: true, pauseBackgroundIndexingOnBattery: false },
      });
      const sourcePath = path.join(tempDir, "src", "startup.ts");
      const symbol = "startupGapDefinition";
      const indexer = new Indexer(tempDir, config, "opencode");
      fs.writeFileSync(sourcePath, "export function initialDefinition() { return 1; }\n");

      await indexer.index();
      expect(await indexer.search("initialDefinition", 10, { definitionIntent: true }))
        .toContainEqual(expect.objectContaining({ name: "initialDefinition", filePath: sourcePath }));

      const release = Promise.withResolvers<void>();
      const start = FileWatcher.prototype.start;
      const waitUntilReady = FileWatcher.prototype.waitUntilReady;
      let subscription: Promise<void> | undefined;
      // Delay registration itself so no live file notification can recover the edit.
      const startSpy = vi.spyOn(FileWatcher.prototype, "start").mockImplementation(function (this: FileWatcher, handler) {
        subscription = release.promise.then(() => start.call(this, handler));
      });
      const readySpy = vi.spyOn(FileWatcher.prototype, "waitUntilReady").mockImplementation(async function (this: FileWatcher) {
        await subscription;
        await waitUntilReady.call(this);
      });
      const refreshSpy = vi.spyOn(autoIndex, "requestBackgroundIndex");
      const combinedWatcher = createWatcherWithIndexer(() => indexer, tempDir, config, "opencode");

      try {
        await vi.waitFor(() => expect(readySpy).toHaveBeenCalledOnce());
        fs.writeFileSync(sourcePath, `export function ${symbol}() { return 2; }\n`);
        expect(refreshSpy).not.toHaveBeenCalled();
        release.resolve();

        await vi.waitFor(async () => {
          expect(await indexer.search(symbol, 10, { definitionIntent: true }))
            .toContainEqual(expect.objectContaining({ name: symbol, filePath: sourcePath }));
        }, { timeout: 5000 });
      } finally {
        release.resolve();
        await subscription;
        await combinedWatcher.stop();
        await autoIndex.stopAutoIndex(tempDir, "opencode", true);
        refreshSpy.mockRestore();
        readySpy.mockRestore();
        startSpy.mockRestore();
        await indexer.close();
      }
    }, 10_000);

    it("does not request startup catch-up when stopped before readiness", async () => {
      const indexer = { index: vi.fn().mockResolvedValue(undefined) };
      const config = createTestConfig();
      config.indexing.autoIndex = true;
      const combinedWatcher = createWatcherWithIndexer(() => indexer, tempDir, config, "opencode");

      await combinedWatcher.stop();
      await combinedWatcher.whenReady();
      expect(indexer.index).not.toHaveBeenCalled();
    });

    it("records branch changes without writing to stdout and still reindexes", async () => {
      fs.mkdirSync(path.join(tempDir, ".git", "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      const branch = vi.fn();
      const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
      const indexer = {
        index: vi.fn().mockResolvedValue(undefined),
        refreshBranchInfo: vi.fn(),
        getLogger: vi.fn().mockReturnValue({ branch }),
      };
      const combinedWatcher = createWatcherWithIndexer(
        () => indexer,
        tempDir,
        createTestConfig({
          debug: {
            ...createTestConfig().debug,
            enabled: false,
            logBranch: false,
          },
        }),
        "opencode",
      );

      await combinedWatcher.whenReady();
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/feature\n");

      await vi.waitFor(() => {
        expect(branch).toHaveBeenCalledWith("info", "Branch changed", {
          oldBranch: "main",
          newBranch: "feature",
        });
      }, { timeout: 2500 });
      await vi.waitFor(() => expect(indexer.index).toHaveBeenCalledOnce(), { timeout: 2500 });
      expect(indexer.refreshBranchInfo).toHaveBeenCalledOnce();
      expect(consoleLog).not.toHaveBeenCalled();

      await combinedWatcher.stop();
    });

    it("handles file-triggered reindexing in the background", async () => {
      vi.setConfig({ testTimeout: 12000 });
      let resolveIndex: (() => void) | null = null;
      const indexer = {
        index: vi.fn(() => new Promise<void>((resolve) => {
          resolveIndex = resolve;
        })),
      };
      const combinedWatcher = createWatcherWithIndexer(
        () => indexer,
        tempDir,
        createTestConfig(),
        "opencode",
      );

      await combinedWatcher.whenReady();
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          path.join(tempDir, "src", "background.ts"),
          `export const value = ${attempt};`,
        ),
        () => expect(indexer.index).toHaveBeenCalledTimes(1),
      );

      expect(indexer.index).toHaveBeenCalledTimes(1);
      expect(resolveIndex).toBeTypeOf("function");

      await combinedWatcher.stop();
      resolveIndex?.();
    });

    it("reindexes when an existing nested tsconfig changes outside source include patterns", async () => {
      const configPath = path.join(tempDir, "packages", "app", "tsconfig.json");
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ compilerOptions: { baseUrl: "./src" } }));
      const indexer = { index: vi.fn().mockResolvedValue(undefined) };
      const combinedWatcher = createWatcherWithIndexer(
        () => indexer,
        tempDir,
        createTestConfig({ include: ["**/*.ts"] }),
        "codex",
      );

      await combinedWatcher.whenReady();
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          configPath,
          JSON.stringify({ compilerOptions: { baseUrl: `./src-${attempt}` } }),
        ),
        () => expect(indexer.index).toHaveBeenCalledOnce(),
      );

      await combinedWatcher.stop();
    });

    it("reindexes when an inherited local extends config changes", async () => {
      const appConfig = path.join(tempDir, "packages", "app", "tsconfig.json");
      const baseConfig = path.join(tempDir, "packages", "config", "base.json");
      fs.mkdirSync(path.dirname(appConfig), { recursive: true });
      fs.mkdirSync(path.dirname(baseConfig), { recursive: true });
      fs.writeFileSync(appConfig, JSON.stringify({ extends: "../config/base" }));
      fs.writeFileSync(baseConfig, JSON.stringify({ compilerOptions: { baseUrl: "./src" } }));
      const indexer = { index: vi.fn().mockResolvedValue(undefined) };
      const combinedWatcher = createWatcherWithIndexer(
        () => indexer,
        tempDir,
        createTestConfig({ include: ["**/*.ts"] }),
        "codex",
      );

      await combinedWatcher.whenReady();
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          baseConfig,
          JSON.stringify({ compilerOptions: { baseUrl: `./src-${attempt}` } }),
        ),
        () => expect(indexer.index).toHaveBeenCalledOnce(),
      );

      await combinedWatcher.stop();
    });

    it("coalesces file-triggered reindex requests while one is running", async () => {
      vi.setConfig({ testTimeout: 6000 });
      const pendingResolves: Array<() => void> = [];
      const indexer = {
        index: vi.fn(() => new Promise<void>((resolve) => {
          pendingResolves.push(resolve);
        })),
      };
      const combinedWatcher = createWatcherWithIndexer(
        () => indexer,
        tempDir,
        createTestConfig(),
        "opencode",
      );

      await combinedWatcher.whenReady();
      fs.writeFileSync(path.join(tempDir, "src", "first.ts"), "export const first = 1;");
      await waitForIndexerCalls(indexer, 1);
      fs.writeFileSync(path.join(tempDir, "src", "second.ts"), "export const second = 2;");
      await new Promise((resolve) => setTimeout(resolve, 1500));

      expect(indexer.index).toHaveBeenCalledTimes(1);
      pendingResolves[0]?.();
      await vi.waitFor(() => expect(indexer.index).toHaveBeenCalledTimes(2));

      await combinedWatcher.stop();
      pendingResolves[1]?.();
    });

    it("keeps one pending request and retries after INDEX_BUSY", async () => {
      const owner = {
        pid: process.pid,
        hostname: os.hostname(),
        startedAt: new Date().toISOString(),
        operation: "index" as const,
        token: "busy-owner",
      };
      let rejectFirst: ((error: unknown) => void) | null = null;
      const firstAttempt = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
      const indexer = { index: vi.fn().mockReturnValueOnce(firstAttempt).mockResolvedValue(undefined) };
      const combinedWatcher = createWatcherWithIndexer(
        () => indexer,
        tempDir,
        createTestConfig(),
        "opencode",
      );

      await combinedWatcher.whenReady();
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          path.join(tempDir, "src", "retry.ts"),
          `export const retry = ${attempt};`,
        ),
        () => expect(indexer.index).toHaveBeenCalledTimes(1),
      );
      rejectFirst?.(new IndexLockContentionError("/tmp/indexing.lock", owner, "active"));
      await vi.waitFor(() => expect(indexer.index).toHaveBeenCalledTimes(2), { timeout: 1000 });

      await combinedWatcher.stop();
    });

    it("logs a non-transient lock state without retrying forever", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const owner = {
        pid: process.pid,
        hostname: os.hostname(),
        startedAt: new Date().toISOString(),
        operation: "index" as const,
        token: "unknown-owner",
      };
      const indexer = {
        index: vi.fn().mockRejectedValue(
          new IndexLockContentionError("/tmp/indexing.lock", owner, "unknown-owner"),
        ),
      };
      const combinedWatcher = createWatcherWithIndexer(
        () => indexer,
        tempDir,
        createTestConfig(),
        "opencode",
      );

      await combinedWatcher.whenReady();
      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          path.join(tempDir, "src", "blocked.ts"),
          `export const blocked = ${attempt};`,
        ),
        () => expect(indexer.index).toHaveBeenCalledOnce(),
      );
      await vi.waitFor(() => expect(consoleError).toHaveBeenCalledOnce(), { timeout: 1000 });
      await new Promise((resolve) => setTimeout(resolve, 600));

      expect(indexer.index).toHaveBeenCalledOnce();
      await combinedWatcher.stop();
    }, 7000);

    it("uses the latest indexer instance for file-triggered reindexing", async () => {
      const staleIndexer = {
        index: vi.fn().mockResolvedValue(undefined),
      };
      const refreshedIndexer = {
        index: vi.fn().mockResolvedValue(undefined),
      };

      let currentIndexer = staleIndexer;
      const combinedWatcher = createWatcherWithIndexer(
        () => currentIndexer,
        tempDir,
        createTestConfig(),
        "opencode",
      );

      await combinedWatcher.whenReady();
      currentIndexer = refreshedIndexer;

      await writeUntilObserved(
        (attempt) => fs.writeFileSync(
          path.join(tempDir, "src", "reindex-me.ts"),
          `export const value = ${attempt};`,
        ),
        () => expect(refreshedIndexer.index).toHaveBeenCalledTimes(1),
      );

      expect(refreshedIndexer.index).toHaveBeenCalledTimes(1);
      expect(staleIndexer.index).not.toHaveBeenCalled();

      await combinedWatcher.stop();
    });

    it("does not catch up on startup in watcher-only mode", async () => {
      const indexer = { index: vi.fn().mockResolvedValue(undefined) };
      const combinedWatcher = createWatcherWithIndexer(() => indexer, tempDir, createTestConfig(), "opencode");

      try {
        await combinedWatcher.whenReady();
        expect(indexer.index).not.toHaveBeenCalled();
      } finally {
        await combinedWatcher.stop();
      }
    });
  });
});

describe("GitHeadWatcher", () => {
  let tempDir: string;
  let watcher: GitHeadWatcher;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "git-watcher-test-"));
  });

  afterEach(async () => {
    await watcher?.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("constructor and lifecycle", () => {
    it("should create watcher without starting", () => {
      watcher = new GitHeadWatcher(tempDir);
      expect(watcher.isRunning()).toBe(false);
    });

    it("should not start for non-git directory", () => {
      watcher = new GitHeadWatcher(tempDir);
      const handler = vi.fn();

      watcher.start(handler);

      expect(watcher.isRunning()).toBe(false);
    });

    it("should start for git directory", () => {
      fs.mkdirSync(path.join(tempDir, ".git", "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      watcher = new GitHeadWatcher(tempDir);
      const handler = vi.fn();

      watcher.start(handler);

      expect(watcher.isRunning()).toBe(true);
    });

    it("should stop correctly", () => {
      fs.mkdirSync(path.join(tempDir, ".git", "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      watcher = new GitHeadWatcher(tempDir);
      watcher.start(vi.fn());
      watcher.stop();

      expect(watcher.isRunning()).toBe(false);
    });

    it("should not start twice", () => {
      fs.mkdirSync(path.join(tempDir, ".git", "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      watcher = new GitHeadWatcher(tempDir);
      const handler1 = vi.fn();
      const handler2 = vi.fn();

      watcher.start(handler1);
      watcher.start(handler2);

      expect(watcher.isRunning()).toBe(true);
    });
  });

  describe("branch tracking", () => {
    it("should return current branch after start", () => {
      fs.mkdirSync(path.join(tempDir, ".git", "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      watcher = new GitHeadWatcher(tempDir);
      watcher.start(vi.fn());

      expect(watcher.getCurrentBranch()).toBe("main");
    });

    it("should return null before start", () => {
      fs.mkdirSync(path.join(tempDir, ".git", "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      watcher = new GitHeadWatcher(tempDir);

      expect(watcher.getCurrentBranch()).toBe(null);
    });

    it("should detect branch change when HEAD is modified", async () => {
      fs.mkdirSync(path.join(tempDir, ".git", "refs", "heads"), { recursive: true });
      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/main\n");

      const branchChanges: Array<{ old: string | null; new: string }> = [];
      watcher = new GitHeadWatcher(tempDir);

      watcher.start(async (oldBranch, newBranch) => {
        branchChanges.push({ old: oldBranch, new: newBranch });
      });

      await watcher.waitUntilReady();

      fs.writeFileSync(path.join(tempDir, ".git", "HEAD"), "ref: refs/heads/feature\n");

      await vi.waitFor(() => {
        expect(branchChanges[0]).toEqual({ old: "main", new: "feature" });
      }, { timeout: 2500 });

      expect(branchChanges).not.toHaveLength(0);
    });
  });
});
