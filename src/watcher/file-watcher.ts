import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync, type Stats } from "fs";
import { stat } from "node:fs/promises";
import { FSWatcher } from "chokidar";
import * as path from "path";

import type { HostMode } from "../config/host.js";
import type { CodebaseIndexConfig } from "../config/schema.js";
import { getProjectConfigCandidatePaths, resolveProjectIndexPath } from "../config/paths.js";
import { isJavaScriptFamilyFilePath } from "../indexer/local-module-resolution.js";
import {
  createGitIgnoreFilter,
  createIgnoreFilter,
  shouldIncludeFile,
  shouldTraverseDirectory,
  type PathFilterOptions,
} from "../utils/files.js";
import {
  LocalModuleConfigTracker,
  shouldTrackLocalModuleConfigPath,
} from "./local-module-config.js";
import { NativeRecursiveWatcher } from "./native-recursive-watcher.js";
import { FileSnapshotReconciler, type SnapshotInvalidation } from "./snapshot-reconciler.js";
import { buildFileSnapshotScan, isWithinPath, type FileSnapshotScan } from "./snapshot.js";

export type FileChangeType = "add" | "change" | "unlink";

export interface FileChange {
  type: FileChangeType;
  path: string;
}

export type ChangeHandler = (changes: FileChange[]) => Promise<void>;
export type FileWatcherBackend = "auto" | "chokidar" | "native";

export interface FileWatcherOptions {
  backend?: FileWatcherBackend;
  configPath?: string;
  indexPath?: string;
}

interface ConfigPathState {
  mtimeMs: number;
  size: number;
}

interface ChokidarRecovery {
  watcher: FSWatcher;
  previousPaths: ReadonlySet<string>;
  liveChanges: Map<string, FileChangeType>;
  configOnly: boolean;
}

interface ChokidarReconciliation {
  watcher: FSWatcher;
  reconciler: FileSnapshotReconciler;
  realProjectRoot: string;
  initialized: boolean;
  running: boolean;
  directories: Set<string>;
  liveChanges: Map<string, FileChange>;
  timer: NodeJS.Timeout | null;
}

interface WatcherReadiness {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface WatcherStart {
  handler: ChangeHandler;
  ready: WatcherReadiness;
  readySignals: number;
  nativeTasks: Set<Promise<void>>;
}

function createWatcherReadiness(): WatcherReadiness {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolveReady, rejectReady) => {
    resolve = resolveReady;
    reject = rejectReady;
  });
  // No caller is required to wait for readiness before stopping the watcher.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function watcherStopped(): DOMException {
  return new DOMException("File watcher stopped before becoming ready.", "AbortError");
}

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private activeCallbacks = 0;
  private projectRoot: string;
  private config: CodebaseIndexConfig;
  private configPath: string | undefined;
  private indexPath: string;
  private backend: FileWatcherBackend;
  private readonly projectConfigPaths: string[];
  private readonly projectConfigRelativePaths: string[];
  private pendingChanges: Map<string, FileChangeType> = new Map();
  private debounceTimer: NodeJS.Timeout | null = null;
  private debounceMs = 1000;
  private currentStart: WatcherStart | null = null;
  private readinessFailure: { error: unknown } | null = null;
  private failedStartDrains = new Set<Promise<void>>();
  private pollingFallbackAttempted = false;
  private pendingClose: Promise<void> | null = null;
  private chokidarRecovery: ChokidarRecovery | null = null;
  private recoveryTask: Promise<void> | null = null;
  private chokidarReconciliation: ChokidarReconciliation | null = null;
  private chokidarReconciliationTask: Promise<void> = Promise.resolve();
  private nativeWatcher: NativeRecursiveWatcher | null = null;
  private nativeReconciler: FileSnapshotReconciler | null = null;
  private nativeStarting = false;
  private nativeInitializing = false;
  private nativeReconcileTimer: NodeJS.Timeout | null = null;
  private nativeInvalidatedPaths: Map<string | null, boolean> = new Map();
  private configPathStates: Map<string, ConfigPathState> = new Map();
  private localModuleConfigTracker: LocalModuleConfigTracker;

  constructor(projectRoot: string, config: CodebaseIndexConfig, host: HostMode, options: FileWatcherOptions = {}) {
    this.projectRoot = projectRoot;
    this.config = config;
    this.backend = options.backend ?? "auto";
    this.configPath = options.configPath;
    this.indexPath = path.resolve(options.indexPath ?? resolveProjectIndexPath(projectRoot, config.scope, host, config.indexPath));
    this.projectConfigPaths = options.configPath
      ? [options.configPath]
      : getProjectConfigCandidatePaths(projectRoot, host);
    this.projectConfigRelativePaths = this.projectConfigPaths.map(
      (configPath) => path.relative(projectRoot, configPath),
    );
    this.localModuleConfigTracker = new LocalModuleConfigTracker(projectRoot, this.getSnapshotConfig());
  }

  start(handler: ChangeHandler): void {
    if (this.currentStart) return;

    this.refreshLocalModuleConfigTracker();
    const start: WatcherStart = {
      handler,
      ready: createWatcherReadiness(),
      readySignals: 1,
      nativeTasks: new Set(),
    };
    this.readinessFailure = null;
    this.currentStart = start;
    this.pollingFallbackAttempted = false;
    try {
      if (this.shouldUseNativeWatcher()) {
        if (this.hasExternalConfigWatchTarget()) {
          start.readySignals = 2;
          this.startExternalConfigWatcher();
        }
        this.nativeStarting = true;
        this.trackNativeTask(start, this.createNativeWatcher(start));
      } else {
        this.createWatcher();
      }
    } catch (error) {
      // Synchronous setup can fail after publishing the start or an auxiliary watcher.
      this.rollbackStart(start);
      throw error;
    }
  }

  private resetReady(start: WatcherStart): void {
    start.ready = createWatcherReadiness();
    start.readySignals = 1;
  }

  private reportStartupReadySignal(start: WatcherStart): void {
    if (this.currentStart === start && start.readySignals > 0 && --start.readySignals === 0) {
      start.ready.resolve();
    }
  }

  private createWatcher(
    watchTargets?: string | string[],
    usePolling = false,
    reportsStartupReady = true,
    recoveryPaths?: ReadonlySet<string>,
  ): void {
    const start = this.currentStart;
    if (!start) return;
    let reportedStartupReady = false;
    let pathsRegistered = false;
    this.retireChokidarReconciliation(true);
    // Backend cutover invalidates the old scan owner, but not its already-observed changes.
    const previousRecovery = this.chokidarRecovery;
    this.chokidarRecovery = null;
    if (previousRecovery) {
      const selected = this.getChokidarRecoveryPathFilter();
      this.recordChanges([...previousRecovery.liveChanges]
        .filter(([filePath]) => previousRecovery.configOnly
          ? this.isProjectConfigPath(filePath)
          : previousRecovery.previousPaths.has(filePath) || selected(filePath))
        .map(([filePath, type]) => ({ path: filePath, type })));
    }
    this.refreshLocalModuleConfigTracker();
    if (!usePolling && !previousRecovery) this.configPathStates = this.getConfigPathStates();
    // Capture filters at setup; the ignored callback still reads root and excludes when invoked.
    const traversalInputs = this.getWatchTraversalInputs("setup");
    const resolvedWatchTargets = watchTargets ?? this.getFullChokidarWatchTargets();

    const watcherOptions = {
      ignored: (filePath: string, stats?: Stats) => {
        const relativePath = path.relative(this.projectRoot, filePath);
        if (!relativePath) return false;

        if (this.isProjectConfigPathOrAncestor(relativePath)) {
          return false;
        }

        if (this.isOutsideProjectPath(relativePath)) {
          return true;
        }

        if (this.localModuleConfigTracker.hasPathOrAncestor(filePath)) {
          return false;
        }

        if (stats?.isFile() || (!stats && this.isExistingFile(filePath))) {
          return false;
        }

        return !shouldTraverseDirectory(
          filePath,
          this.projectRoot,
          this.config.exclude,
          ...traversalInputs,
        );
      },
      persistent: true,
      ignoreInitial: true,
      ...(usePolling ? { usePolling: true } : {}),
      awaitWriteFinish: {
        stabilityThreshold: 300,
        pollInterval: 100,
      },
    };
    let watcher: FSWatcher;
    if (usePolling) {
      const previousUsePolling = process.env.CHOKIDAR_USEPOLLING;
      process.env.CHOKIDAR_USEPOLLING = "true";
      try {
        watcher = new FSWatcher(watcherOptions);
      } finally {
        if (previousUsePolling === undefined) {
          delete process.env.CHOKIDAR_USEPOLLING;
        } else {
          process.env.CHOKIDAR_USEPOLLING = previousUsePolling;
        }
      }
    } else {
      watcher = new FSWatcher(watcherOptions);
    }
    this.watcher = watcher;
    const reconciliation: ChokidarReconciliation | null = !watcher.options.usePolling && watchTargets === undefined
      ? {
        watcher,
        reconciler: new FileSnapshotReconciler(
          this.projectRoot, this.getSnapshotConfig(),
          () => [...this.projectConfigPaths, ...this.localModuleConfigTracker.getPaths()],
        ),
        realProjectRoot: this.getRealProjectRoot(),
        initialized: false, running: false, directories: new Set(), liveChanges: new Map(), timer: null,
      }
      : null;
    this.chokidarReconciliation = reconciliation;
    if (recoveryPaths) {
      this.chokidarRecovery = {
        watcher, previousPaths: recoveryPaths, liveChanges: new Map(),
        configOnly: this.nativeWatcher !== null || this.nativeStarting,
      };
    }
    const reportReady = (): void => {
      if (this.watcher !== watcher) return;
      const recovery = this.chokidarRecovery;
      if (recovery?.watcher === watcher) {
        this.recoveryTask = this.reconcileChokidarRecovery(recovery);
      } else {
        this.reconcileConfigPathStates();
      }
      if (reportsStartupReady) {
        this.reportStartupReadySignal(start);
        reportedStartupReady = true;
      }
    };
    watcher.on("ready", () => {
      if (!reconciliation) {
        reportReady();
        return;
      }
      this.enqueueChokidarReconciliation(reconciliation, async () => {
        try {
          // Seed only after Chokidar's initial scan; existing files are not synthetic changes.
          await reconciliation.reconciler.initialize();
          if (this.isCurrentChokidarReconciliation(reconciliation)) reconciliation.initialized = true;
        } finally {
          reportReady();
          this.scheduleChokidarReconciliation(reconciliation);
        }
      });
    });
    if (reconciliation) watcher.on("raw", (event: unknown, filePath: unknown, details: unknown) => {
      this.invalidateChokidarDirectory(reconciliation, event, filePath, details);
    });

    watcher.on("error", (error: unknown) => {
      const err = error instanceof Error ? (error as NodeJS.ErrnoException) : null;
      let recoverablePermissionError = false;
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        if (
          this.watcher !== watcher
          || watcher.options.usePolling
          || this.pollingFallbackAttempted
          || !this.canRecoverSourceWatchPermissionError(err)
        ) {
          // Restricted, unreadable, unselected, and unidentified targets remain ignored.
          return;
        }
        recoverablePermissionError = true;
      }

      if (
        (err?.code === "EMFILE" || recoverablePermissionError)
        && !watcher.options.usePolling
        && !this.pollingFallbackAttempted
        && this.watcher === watcher
      ) {
        this.pollingFallbackAttempted = true;
        console.warn(recoverablePermissionError
          ? "[codebase-index] File watcher could not watch a readable selected source; retrying with polling."
          : "[codebase-index] File watcher exhausted open file handles; retrying with polling.");
        // Capture before close clears Chokidar's inventory, including files deleted during replacement.
        const recoveryPaths = this.nativeWatcher || this.nativeStarting
          ? new Set(this.configPathStates.keys())
          : this.getChokidarRecoveryPaths(watcher);
        this.pendingClose = watcher.close().catch((closeError: unknown) => {
          console.error("[codebase-index] Failed to close file watcher before polling recovery:", closeError);
        });
        if (this.currentStart === start) {
          const replacementReportsStartupReady = reportsStartupReady || reportedStartupReady;
          if (start.readySignals === 0) {
            this.resetReady(start);
          } else if (reportedStartupReady) {
            start.readySignals += 1;
          }
          try {
            this.createWatcher(resolvedWatchTargets, true, replacementReportsStartupReady, recoveryPaths);
          } catch (setupError) {
            // Startup and auxiliary coverage keep their existing error paths.
            if (!pathsRegistered || watchTargets !== undefined) throw setupError;
            // The original close is already tracked; rollback owns only a published replacement.
            if (this.watcher === watcher) this.watcher = null;
            this.failStart(start, setupError);
            console.error("[codebase-index] Failed to install polling file watcher:", setupError);
          }
        } else {
          this.watcher = null;
        }
        return;
      }

      console.error("[codebase-index] Watcher error:", err?.message ?? error);
    });

    watcher.on("add", (filePath) => this.handleChange(watcher, "add", filePath));
    watcher.on("change", (filePath) => this.handleChange(watcher, "change", filePath));
    watcher.on("unlink", (filePath) => this.handleChange(watcher, "unlink", filePath));
    watcher.add(resolvedWatchTargets);
    pathsRegistered = true;
  }

  private getRealProjectRoot(): string {
    try {
      return realpathSync(this.projectRoot);
    } catch {
      return path.resolve(this.projectRoot);
    }
  }

  private isCurrentChokidarReconciliation(owner: ChokidarReconciliation): boolean {
    return this.chokidarReconciliation === owner && this.watcher === owner.watcher;
  }

  private retireChokidarReconciliation(deliverLiveChanges: boolean): void {
    const owner = this.chokidarReconciliation;
    this.chokidarReconciliation = null;
    if (!owner) return;
    clearTimeout(owner.timer ?? undefined);
    owner.timer = null;
    if (deliverLiveChanges) this.recordChanges([...owner.liveChanges.values()]);
    owner.liveChanges.clear();
    owner.directories.clear();
  }

  private enqueueChokidarReconciliation(owner: ChokidarReconciliation, work: () => Promise<void>): void {
    this.chokidarReconciliationTask = this.chokidarReconciliationTask.then(async () => {
      if (!this.isCurrentChokidarReconciliation(owner)) return;
      this.activeCallbacks += 1;
      try {
        await work();
      } catch (error) {
        if (this.isCurrentChokidarReconciliation(owner)) {
          console.error("[codebase-index] Failed to reconcile Chokidar directory invalidation:", error);
          // Preserve genuine leaf events if supplemental snapshot work fails.
          this.retireChokidarReconciliation(true);
        }
      } finally {
        this.activeCallbacks -= 1;
      }
    });
  }

  private invalidateChokidarDirectory(owner: ChokidarReconciliation, event: unknown, filePath: unknown, details: unknown): void {
    if (!this.isCurrentChokidarReconciliation(owner) || (event !== "rename" && event !== "change")) return;
    if (!details || typeof details !== "object" || !("watchedPath" in details) || typeof details.watchedPath !== "string") return;
    if (filePath !== null && filePath !== undefined && typeof filePath !== "string") return;
    let directory = path.resolve(details.watchedPath, typeof filePath === "string" ? filePath : "");
    if (isWithinPath(owner.realProjectRoot, directory)) {
      directory = path.join(path.resolve(this.projectRoot), path.relative(owner.realProjectRoot, directory));
    }
    const relativePath = path.relative(this.projectRoot, directory);
    if (this.isOutsideProjectPath(relativePath) || !this.isChokidarSnapshotDirectory(directory)) return;
    if (relativePath !== "" && !this.isProjectConfigPathOrAncestor(relativePath) && !this.localModuleConfigTracker.hasPathOrAncestor(directory)
      && !shouldTraverseDirectory(
        directory, this.projectRoot, this.config.exclude, createIgnoreFilter(this.projectRoot),
        this.config.indexing?.includeIgnored ?? [], createGitIgnoreFilter(this.projectRoot), this.getPathFilterOptions(),
      )) return;
    owner.directories.add(directory);
    this.scheduleChokidarReconciliation(owner);
  }

  private isChokidarSnapshotDirectory(directory: string): boolean {
    const root = path.resolve(this.projectRoot);
    if (!isWithinPath(root, directory)) return false;
    try {
      for (let current = directory; path.relative(root, current) !== ""; current = path.dirname(current)) {
        // Match the initial snapshot's real-directory traversal; do not newly scan symlink subtrees.
        if (!lstatSync(current).isDirectory()) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private recordChokidarChange(watcher: FSWatcher, change: FileChange): void {
    const owner = this.chokidarReconciliation;
    if (!owner || owner.watcher !== watcher || !owner.initialized || !isWithinPath(path.resolve(this.projectRoot), change.path)) {
      this.recordChanges([change]);
      return;
    }
    if (!this.isProjectConfigPath(change.path) && !this.localModuleConfigTracker.has(change.path)
      && !this.isChokidarSnapshotDirectory(path.dirname(change.path))) {
      this.recordChanges([change]);
      return;
    }
    // Refresh the snapshot before publishing a leaf event, so a later ancestor
    // invalidation cannot rediscover it or acknowledge a newer write without delivery.
    owner.liveChanges.set(change.path, change);
    this.scheduleChokidarReconciliation(owner);
  }

  private scheduleChokidarReconciliation(owner: ChokidarReconciliation): void {
    if (!this.isCurrentChokidarReconciliation(owner) || !owner.initialized || owner.running
      || (owner.directories.size === 0 && owner.liveChanges.size === 0)) return;
    clearTimeout(owner.timer ?? undefined);
    owner.timer = setTimeout(() => {
      owner.timer = null;
      owner.running = true;
      const liveChanges = new Map(owner.liveChanges);
      const scopes = [...owner.directories, ...liveChanges.keys()];
      owner.directories.clear();
      this.enqueueChokidarReconciliation(owner, async () => {
        try {
          // Directory invalidations compare facts; they never force every descendant changed.
          const changes = new Map<string, FileChangeType>(
            (await owner.reconciler.reconcile(scopes)).map((change) => [change.path, change.type]),
          );
          if (!this.isCurrentChokidarReconciliation(owner)) return;
          for (const [filePath, change] of owner.liveChanges) {
            if (!scopes.some((scope) => isWithinPath(scope, filePath))) continue;
            if (liveChanges.get(filePath) === change) changes.set(filePath, change.type);
            else changes.delete(filePath); // A newer leaf event owns the next snapshot and delivery.
          }
          const reconciledChanges = [...changes].map(([filePath, type]) => ({ path: filePath, type }));
          this.refreshLocalModuleConfigForChanges(reconciledChanges, owner.watcher);
          if (!this.isCurrentChokidarReconciliation(owner)) return;
          this.recordChanges(reconciledChanges);
          for (const [filePath, change] of liveChanges) {
            if (owner.liveChanges.get(filePath) === change) owner.liveChanges.delete(filePath);
          }
        } finally {
          owner.running = false;
          this.scheduleChokidarReconciliation(owner);
        }
      });
    }, 100);
  }

  private shouldRefreshLocalModuleConfigForPath(
    filePath: string,
    ignoreFilter = createIgnoreFilter(this.projectRoot),
  ): boolean {
    return (
      shouldTrackLocalModuleConfigPath(filePath, this.projectRoot, ignoreFilter, this.getSnapshotConfig())
      || this.localModuleConfigTracker.shouldTrackPackagePath(filePath)
      || this.localModuleConfigTracker.has(filePath)
    );
  }

  private refreshLocalModuleConfigForChanges(changes: FileChange[], watcher?: FSWatcher): void {
    if (changes.length === 0) return;
    const ignoreFilter = createIgnoreFilter(this.projectRoot);
    const dependencyChanged = changes.some((change) =>
      this.shouldRefreshLocalModuleConfigForPath(change.path, ignoreFilter)
    );
    const importerSetChanged = changes.some((change) => this.isSelectedJavaScriptPath(change.path) && (
      change.type === "add" || change.type === "unlink" || !this.localModuleConfigTracker.hasImporterPath(change.path)
    ));
    if (dependencyChanged || importerSetChanged) this.refreshLocalModuleConfigTracker(watcher);
  }

  private canRecoverSourceWatchPermissionError(error: NodeJS.ErrnoException): boolean {
    if (error.syscall !== "watch" || typeof error.path !== "string" || !path.isAbsolute(error.path)) return false;
    // The auxiliary Chokidar watcher must not take ownership of native source coverage.
    if (this.nativeWatcher || this.nativeStarting) return false;

    const projectRoot = path.resolve(this.projectRoot);
    const watchPath = path.resolve(error.path);
    if (this.isOutsideProjectPath(path.relative(projectRoot, watchPath))) return false;

    const ignoreFilter = createIgnoreFilter(projectRoot);
    const gitIgnoreFilter = createGitIgnoreFilter(projectRoot);
    const includeIgnored = this.config.indexing?.includeIgnored ?? [];
    const filterOptions = this.getPathFilterOptions();
    try {
      const state = lstatSync(watchPath);
      let directory = watchPath;
      if (state.isFile()) {
        if (
          this.isProjectConfigPath(watchPath)
          || this.localModuleConfigTracker.has(watchPath)
          || shouldTrackLocalModuleConfigPath(watchPath, projectRoot, ignoreFilter, this.getSnapshotConfig())
          || (path.basename(watchPath).toLowerCase() === "package.json"
            && this.localModuleConfigTracker.shouldTrackPackagePath(watchPath))
          || !shouldIncludeFile(
            watchPath, projectRoot, [...this.config.include, ...(this.config.additionalInclude ?? [])],
            this.config.exclude, ignoreFilter, includeIgnored, gitIgnoreFilter, filterOptions,
          )
        ) return false;
        accessSync(watchPath, constants.R_OK);
        directory = path.dirname(watchPath);
      } else if (!state.isDirectory()) {
        return false;
      }

      // Chokidar 6 registers directories, including empty ones that can gain selected files.
      // Reuse watch traversal policy rather than requiring an already-present source file.
      for (;;) {
        if (!shouldTraverseDirectory(
          directory, projectRoot, this.config.exclude, ignoreFilter, includeIgnored, gitIgnoreFilter, filterOptions,
        ) || !lstatSync(directory).isDirectory()) return false;
        accessSync(directory, constants.R_OK | constants.X_OK);
        if (path.relative(projectRoot, directory) === "") return true;
        const parent = path.dirname(directory);
        if (parent === directory) return false;
        directory = parent;
      }
    } catch {
      return false;
    }
  }

  private getChokidarRecoveryPathFilter(): (filePath: string) => boolean {
    const ignoreFilter = createIgnoreFilter(this.projectRoot);
    const gitIgnoreFilter = createGitIgnoreFilter(this.projectRoot);
    const includePatterns = [...this.config.include, ...(this.config.additionalInclude ?? [])];
    const includeIgnored = this.config.indexing?.includeIgnored ?? [];
    const options = this.getPathFilterOptions();
    const snapshotConfig = this.getSnapshotConfig();
    return (filePath) => {
      if (this.isProjectConfigPath(filePath) || this.localModuleConfigTracker.has(filePath)) return true;
      if (this.isOutsideProjectPath(path.relative(this.projectRoot, filePath))) return false;
      return (path.extname(filePath).toLowerCase() === ".json" && (
        shouldTrackLocalModuleConfigPath(filePath, this.projectRoot, ignoreFilter, snapshotConfig)
        || (path.basename(filePath) === "package.json" && this.localModuleConfigTracker.shouldTrackPackagePath(filePath))
      )) || shouldIncludeFile(
        filePath, this.projectRoot, includePatterns, this.config.exclude,
        ignoreFilter, includeIgnored, gitIgnoreFilter, options,
      );
    };
  }

  private getChokidarRecoveryPaths(watcher: FSWatcher): ReadonlySet<string> {
    const watched = watcher.getWatched();
    const directories = new Set(Object.keys(watched));
    const selected = this.getChokidarRecoveryPathFilter();
    const paths = new Set([
      ...this.configPathStates.keys(),
      ...this.localModuleConfigTracker.getPaths().filter((filePath) => this.isExistingFile(filePath)),
    ]);
    for (const [directory, names] of Object.entries(watched)) {
      for (const name of names) {
        const filePath = path.join(directory, name);
        if (!directories.has(filePath) && selected(filePath) && !this.isExistingDirectory(filePath)) {
          paths.add(filePath);
        }
      }
    }
    return paths;
  }

  private async getRecoveryFileState(filePath: string): Promise<ConfigPathState | "missing" | "unreadable"> {
    try {
      const state = await stat(filePath);
      return state.isFile() ? { size: state.size, mtimeMs: state.mtimeMs } : "missing";
    } catch (error) {
      if (error instanceof Error && "code" in error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return "missing";
        if (error.code === "EACCES" || error.code === "EPERM") return "unreadable";
      }
      throw error;
    }
  }

  private async scanChokidarRecovery(recovery: ChokidarRecovery): Promise<FileSnapshotScan> {
    if (!recovery.configOnly) {
      return buildFileSnapshotScan(
        this.projectRoot, this.getSnapshotConfig(),
        [...this.projectConfigPaths, ...this.localModuleConfigTracker.getPaths()],
      );
    }
    const entries = new Map<string, ConfigPathState>();
    const unreadablePrefixes = new Set<string>();
    for (const filePath of this.projectConfigPaths) {
      const state = await this.getRecoveryFileState(filePath);
      if (state === "unreadable") unreadablePrefixes.add(filePath);
      else if (state !== "missing") entries.set(filePath, state);
    }
    return { entries, unreadablePrefixes };
  }

  private async reconcileChokidarRecovery(recovery: ChokidarRecovery): Promise<void> {
    try {
      const scan = await this.scanChokidarRecovery(recovery);
      if (this.chokidarRecovery !== recovery || this.watcher !== recovery.watcher) return;
      const changes = new Map<string, FileChangeType>();
      for (const filePath of scan.entries.keys()) {
        changes.set(filePath, recovery.previousPaths.has(filePath) ? "change" : "add");
      }
      const unreadablePrefixes = [...scan.unreadablePrefixes];
      const recoveredConfigStates = new Map<string, ConfigPathState>();
      for (const filePath of recovery.previousPaths) {
        if (scan.entries.has(filePath) || unreadablePrefixes.some((prefix) => isWithinPath(prefix, filePath))) continue;
        // A filtered snapshot omission is not evidence of deletion (depth, traversal, symlinks).
        const state = await this.getRecoveryFileState(filePath);
        if (this.chokidarRecovery !== recovery || this.watcher !== recovery.watcher) return;
        if (state === "missing") changes.set(filePath, "unlink");
        else if (state !== "unreadable") {
          changes.set(filePath, "change");
          if (this.isProjectConfigPath(filePath)) recoveredConfigStates.set(filePath, state);
        }
      }
      if (this.chokidarRecovery !== recovery || this.watcher !== recovery.watcher) return;

      // Refresh once for new importers/dependencies before filtering buffered events.
      if (!recovery.configOnly) this.refreshLocalModuleConfigTracker(recovery.watcher);
      const selected = recovery.configOnly ? null : this.getChokidarRecoveryPathFilter();
      for (const [filePath, type] of recovery.liveChanges) {
        if (selected
          ? recovery.previousPaths.has(filePath) || selected(filePath)
          : this.isProjectConfigPath(filePath)) {
          changes.set(filePath, type);
        }
      }
      for (const filePath of this.projectConfigPaths) {
        // Buffered config events already updated the state; don't replace it with older scan metadata.
        if (recovery.liveChanges.has(filePath)) continue;
        const state = scan.entries.get(filePath) ?? recoveredConfigStates.get(filePath);
        if (state) this.configPathStates.set(filePath, state);
        else if (changes.get(filePath) === "unlink") this.configPathStates.delete(filePath);
      }
      // No async gap between overlaying newer events and handing delivery back to the live watcher.
      this.chokidarRecovery = null;
      this.recordChanges([...changes].map(([filePath, type]) => ({ path: filePath, type })));
      if (this.pendingChanges.size > 0) this.scheduleFlush();
    } catch (error) {
      if (this.chokidarRecovery !== recovery || this.watcher !== recovery.watcher) return;
      console.error("[codebase-index] Failed to reconcile polling watcher replacement:", error);
      this.chokidarRecovery = null;
      for (const [filePath, type] of recovery.liveChanges) this.handleChange(recovery.watcher, type, filePath);
      if (this.pendingChanges.size > 0) this.scheduleFlush();
    }
  }

  private shouldUseNativeWatcher(): boolean {
    if (this.backend === "chokidar") {
      return false;
    }

    return true;
  }

  private getFullChokidarWatchTargets(): string[] {
    const configTargets = this.configPath ? [this.configPath] : this.getExternalConfigWatchTargets();
    // Explicit config roots retain Chokidar's first-event coverage when recursive callbacks are omitted.
    return [this.projectRoot, ...configTargets, ...this.localModuleConfigTracker.getPaths()];
  }

  private getExternalConfigWatchTargets(): string[] {
    return [...new Set(this.projectConfigPaths
      .filter((projectConfigPath) => {
        const relativeConfigPath = path.relative(this.projectRoot, projectConfigPath);
        return this.isOutsideProjectPath(relativeConfigPath);
      })
      .map((projectConfigPath) => {
        if (existsSync(projectConfigPath)) {
          return projectConfigPath;
        }

        return this.getNearestExistingDirectory(path.dirname(projectConfigPath));
      }),
    )];
  }

  private hasExternalConfigWatchTarget(): boolean {
    return this.getExternalConfigWatchTargets().length > 0;
  }

  private startExternalConfigWatcher(usePolling = false): void {
    const externalTargets = this.getExternalConfigWatchTargets();
    if (externalTargets.length === 0) {
      return;
    }

    this.createWatcher(externalTargets, usePolling);
  }

  private async createNativeWatcher(start: WatcherStart): Promise<void> {
    const reconciler = new FileSnapshotReconciler(
      this.projectRoot,
      this.getSnapshotConfig(),
      () => [...this.projectConfigPaths, ...this.localModuleConfigTracker.getPaths()],
    );
    const watcher: NativeRecursiveWatcher = new NativeRecursiveWatcher(
      this.projectRoot,
      (filePath) => this.scheduleNativeReconciliation(start, watcher, filePath),
      { onError: (error) => this.handleNativeError(start, watcher, error) },
    );

    this.nativeReconciler = reconciler;
    this.nativeWatcher = watcher;
    this.nativeInitializing = true;

    try {
      watcher.start();
      if (!this.isCurrentNativeWatcher(start, watcher)) return;

      await reconciler.initialize();
      if (!this.isCurrentNativeWatcher(start, watcher)) return;

      this.nativeStarting = false;
      this.nativeInitializing = false;
      const invalidations = this.popNativeInvalidations();
      if (invalidations.length > 0) await this.reconcileNativeWatcher(start, watcher, invalidations);
      if (this.isCurrentNativeWatcher(start, watcher)) this.reportStartupReadySignal(start);
    } catch (error) {
      this.handleNativeError(start, watcher, error);
    }
  }

  private isCurrentNativeWatcher(start: WatcherStart, watcher: NativeRecursiveWatcher): boolean {
    return this.currentStart === start && this.nativeWatcher === watcher;
  }

  private trackNativeTask(start: WatcherStart, task: Promise<void>): void {
    start.nativeTasks.add(task);
    void task.then(
      () => { start.nativeTasks.delete(task); },
      (error: unknown) => {
        // Remove the failed task before cleanup snapshots its owner's remaining work.
        start.nativeTasks.delete(task);
        console.error("[codebase-index] Native watcher setup or fallback failed:", error);
        this.failStart(start, error);
      },
    );
  }

  private failStart(start: WatcherStart, error: unknown): void {
    if (this.currentStart !== start) return;
    this.readinessFailure = { error };
    if (start.readySignals > 0) {
      start.readySignals = 0;
      start.ready.reject(error);
    }
    this.rollbackStart(start);
  }

  private rollbackStart(start: WatcherStart): void {
    const drain = this.stopStart(start);
    this.failedStartDrains.add(drain);
    void drain.then(
      () => { this.failedStartDrains.delete(drain); },
      (error: unknown) => {
        this.failedStartDrains.delete(drain);
        console.error("[codebase-index] Failed to roll back file watcher start:", error);
      },
    );
  }

  private scheduleNativeReconciliation(
    start: WatcherStart, watcher: NativeRecursiveWatcher, filePath: string | null,
  ): void {
    if (!this.isCurrentNativeWatcher(start, watcher)) return;

    if (filePath !== null && filePath !== path.join(this.projectRoot, ".gitignore")) {
      const relativePath = path.relative(this.projectRoot, filePath);
      const traversalPath = this.isExistingDirectory(filePath) ? filePath : path.dirname(filePath);
      const traversalRelativePath = path.relative(this.projectRoot, traversalPath);
      // Match snapshot filtering before scheduling work: internal lease heartbeats
      // must not count as watcher activity and keep an idle MCP engine alive.
      if (!this.isProjectConfigPathOrAncestor(relativePath)
        && traversalRelativePath !== ""
        && !shouldTraverseDirectory(
          traversalPath,
          this.projectRoot,
          this.config.exclude,
          ...this.getWatchTraversalInputs("event"),
        )
        && !this.localModuleConfigTracker.hasPathOrAncestor(filePath)) return;
    }

    if (
      filePath === null
      || filePath === path.join(this.projectRoot, ".gitignore")
      || this.shouldRefreshLocalModuleConfigForPath(filePath)
    ) {
      this.refreshLocalModuleConfigTracker();
    }

    const requiresFullReconciliation = filePath === path.join(this.projectRoot, ".gitignore");
    const invalidatedPath = requiresFullReconciliation ? null : filePath;
    this.nativeInvalidatedPaths.set(invalidatedPath, invalidatedPath !== null);

    if (this.nativeReconcileTimer) {
      clearTimeout(this.nativeReconcileTimer);
    }
    this.nativeReconcileTimer = setTimeout(() => {
      this.nativeReconcileTimer = null;
      this.reconcileNativeWatcherFromQueue(start, watcher);
    }, 100);
  }

  private reconcileNativeWatcherFromQueue(start: WatcherStart, watcher: NativeRecursiveWatcher): void {
    if (!this.isCurrentNativeWatcher(start, watcher) || this.nativeInitializing) return;

    const invalidatedPaths = this.popNativeInvalidations();
    if (invalidatedPaths.length === 0) return;

    this.trackNativeTask(start, this.reconcileNativeWatcher(start, watcher, invalidatedPaths));
  }

  private async reconcileNativeWatcher(
    start: WatcherStart, watcher: NativeRecursiveWatcher, invalidatedPaths: readonly SnapshotInvalidation[],
  ): Promise<void> {
    if (!this.isCurrentNativeWatcher(start, watcher) || !this.nativeReconciler) return;

    this.activeCallbacks += 1;
    try {
      const reconciler = this.nativeReconciler;
      const changes = await reconciler.reconcile(invalidatedPaths);
      if (!this.isCurrentNativeWatcher(start, watcher)) return;

      this.refreshLocalModuleConfigForChanges(changes);
      this.recordChanges(changes);
    } catch (error) {
      this.handleNativeError(start, watcher, error);
    } finally {
      this.activeCallbacks -= 1;
    }
  }

  private popNativeInvalidations(): SnapshotInvalidation[] {
    if (this.nativeInvalidatedPaths.size === 0) return [];

    const invalidations = [...this.nativeInvalidatedPaths].map(([invalidatedPath, forceChange]) => ({
      path: invalidatedPath,
      forceChange,
    }));
    this.nativeInvalidatedPaths.clear();
    return invalidations;
  }

  private handleNativeError(start: WatcherStart, watcher: NativeRecursiveWatcher, error: unknown): void {
    if (!this.isCurrentNativeWatcher(start, watcher)) return;
    this.trackNativeTask(start, this.fallbackFromNativeWatcher(start, watcher, error));
  }

  private async fallbackFromNativeWatcher(
    start: WatcherStart, watcher: NativeRecursiveWatcher, error: unknown,
  ): Promise<void> {
    const externalWatcher = this.watcher;
    this.nativeWatcher = null;
    this.watcher = null;
    this.nativeReconciler = null;
    this.nativeStarting = false;
    this.nativeInitializing = false;
    if (this.nativeReconcileTimer) {
      clearTimeout(this.nativeReconcileTimer);
      this.nativeReconcileTimer = null;
    }
    this.nativeInvalidatedPaths.clear();
    if (start.readySignals === 0) this.resetReady(start);
    else start.readySignals = 1;

    console.warn("[codebase-index] Native recursive watcher failed; using Chokidar fallback.", error);
    try {
      await watcher.stop();
    } finally {
      await externalWatcher?.close();
    }
    if (this.currentStart === start) this.createWatcher();
  }

  private handleChange(watcher: FSWatcher, type: FileChangeType, filePath: string): void {
    if (this.watcher !== watcher) {
      return;
    }

    if (this.chokidarRecovery?.watcher === watcher) {
      this.chokidarRecovery.liveChanges.set(filePath, type);
      if (this.isProjectConfigPath(filePath)) {
        if (type === "unlink") this.configPathStates.delete(filePath);
        else {
          const state = this.getConfigPathState(filePath);
          if (state) this.configPathStates.set(filePath, state);
        }
      }
      return;
    }

    if (this.isProjectConfigPath(filePath)) {
      this.updateConfigPathState(filePath);
      this.recordChokidarChange(watcher, { path: filePath, type });
      return;
    }

    if (this.shouldRefreshLocalModuleConfigForPath(filePath)) {
      this.refreshLocalModuleConfigTracker(watcher);
      this.recordChokidarChange(watcher, { path: filePath, type });
      return;
    }

    if (!this.isSelectedSourcePath(filePath)) {
      return;
    }

    if (
      isJavaScriptFamilyFilePath(filePath)
      && (type === "add" || type === "unlink" || !this.localModuleConfigTracker.hasImporterPath(filePath))
    ) {
      this.refreshLocalModuleConfigTracker(watcher);
    }

    this.recordChokidarChange(watcher, { path: filePath, type });
  }

  private recordChanges(changes: FileChange[]): void {
    if (changes.length === 0) return;

    for (const change of changes) {
      this.pendingChanges.set(change.path, change.type);
    }
    this.scheduleFlush();
  }

  private getWatchTraversalInputs(phase: "setup" | "event") {
    const ignoreFilter = createIgnoreFilter(this.projectRoot);
    // Setup captures both filters before reading selection; event admission reads it between the filters.
    let includeIgnored = phase === "event" ? this.config.indexing?.includeIgnored ?? [] : undefined;
    const gitIgnoreFilter = createGitIgnoreFilter(this.projectRoot);
    includeIgnored ??= this.config.indexing?.includeIgnored ?? [];
    return [ignoreFilter, includeIgnored, gitIgnoreFilter, this.getPathFilterOptions()] as const;
  }

  private getPathFilterOptions(): PathFilterOptions {
    return {
      includeExcluded: this.config.indexing?.includeExcluded ?? [],
      protectedPaths: [this.indexPath],
      purpose: "watch",
    };
  }

  private isSelectedSourcePath(filePath: string): boolean {
    const includePatterns = [...this.config.include, ...(this.config.additionalInclude ?? [])];
    return shouldIncludeFile(
      filePath,
      this.projectRoot,
      includePatterns,
      this.config.exclude,
      createIgnoreFilter(this.projectRoot),
      this.config.indexing?.includeIgnored ?? [],
      createGitIgnoreFilter(this.projectRoot),
      this.getPathFilterOptions(),
    );
  }

  private isSelectedJavaScriptPath(filePath: string): boolean {
    return isJavaScriptFamilyFilePath(filePath) && this.isSelectedSourcePath(filePath);
  }

  private refreshLocalModuleConfigTracker(watcher?: FSWatcher): void {
    const previousPaths = new Set(this.localModuleConfigTracker.getPaths());
    this.localModuleConfigTracker.refresh();
    const nextPaths = this.localModuleConfigTracker.getPaths();
    const changed = previousPaths.size !== nextPaths.length
      || nextPaths.some((trackedPath) => !previousPaths.has(trackedPath));
    if (changed && watcher && this.watcher === watcher) {
      const watchPaths = this.localModuleConfigTracker.getWatchPaths();
      if (watchPaths.length > 0) watcher.add([...watchPaths]);
    }
  }

  private isExistingFile(filePath: string): boolean {
    try {
      return statSync(filePath).isFile();
    } catch {
      return false;
    }
  }

  private isExistingDirectory(filePath: string): boolean {
    try {
      return statSync(filePath).isDirectory();
    } catch {
      return false;
    }
  }

  private getSnapshotConfig(): CodebaseIndexConfig & { protectedPaths: string[] } {
    return { ...this.config, protectedPaths: [this.indexPath] };
  }

  hasProjectConfigChange(changes: readonly FileChange[]): boolean {
    return changes.some(({ path: filePath }) => this.isProjectConfigPath(filePath));
  }

  private isProjectConfigPath(filePath: string): boolean {
    return this.projectConfigRelativePaths.includes(path.relative(this.projectRoot, filePath));
  }

  private isProjectConfigPathOrAncestor(relativePath: string): boolean {
    const normalizedRelativePath = path.normalize(relativePath);
    return this.projectConfigRelativePaths.some(
      (configPath) => configPath === normalizedRelativePath || configPath.startsWith(`${normalizedRelativePath}${path.sep}`),
    );
  }

  private isOutsideProjectPath(relativePath: string): boolean {
    return relativePath === ".."
      || relativePath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativePath);
  }

  private getNearestExistingDirectory(directoryPath: string): string {
    let candidate = directoryPath;
    while (!existsSync(candidate)) {
      const parent = path.dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
    return candidate;
  }

  private getConfigPathStates(): Map<string, ConfigPathState> {
    const states = new Map<string, ConfigPathState>();
    for (const configPath of this.projectConfigPaths) {
      const state = this.getConfigPathState(configPath);
      if (state) states.set(configPath, state);
    }
    return states;
  }

  private getConfigPathState(configPath: string): ConfigPathState | undefined {
    try {
      const stats = statSync(configPath);
      return stats.isFile() ? { mtimeMs: stats.mtimeMs, size: stats.size } : undefined;
    } catch (error: unknown) {
      // A config file may disappear between the watch event and this stat.
      void error;
      return undefined;
    }
  }

  private updateConfigPathState(configPath: string): void {
    const state = this.getConfigPathState(configPath);
    if (state) {
      this.configPathStates.set(configPath, state);
    } else {
      this.configPathStates.delete(configPath);
    }
  }

  private reconcileConfigPathStates(): void {
    const nextStates = this.getConfigPathStates();
    const changes: FileChange[] = [];
    for (const configPath of this.projectConfigPaths) {
      const previous = this.configPathStates.get(configPath);
      const next = nextStates.get(configPath);
      if (!previous && next) {
        changes.push({ path: configPath, type: "add" });
      } else if (previous && !next) {
        changes.push({ path: configPath, type: "unlink" });
      } else if (previous && next && (previous.size !== next.size || previous.mtimeMs !== next.mtimeMs)) {
        changes.push({ path: configPath, type: "change" });
      }
    }
    this.configPathStates = nextStates;
    this.recordChanges(changes);
  }

  private scheduleFlush(): void {
    const start = this.currentStart;
    if (!start) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      void this.flush(start);
    }, this.debounceMs);
  }

  isBusy(): boolean {
    return this.activeCallbacks > 0 || (this.currentStart?.readySignals ?? 0) > 0 || this.nativeStarting
      || this.nativeInitializing || this.nativeInvalidatedPaths.size > 0
      || this.chokidarRecovery !== null
      || (this.chokidarReconciliation !== null && (
        this.chokidarReconciliation.timer !== null || this.chokidarReconciliation.running
        || this.chokidarReconciliation.directories.size > 0 || this.chokidarReconciliation.liveChanges.size > 0
      ))
      || this.nativeReconcileTimer !== null || this.pendingChanges.size > 0;
  }

  private async flush(start: WatcherStart): Promise<void> {
    if (this.currentStart !== start || this.pendingChanges.size === 0 || this.chokidarRecovery !== null) {
      return;
    }

    const changes: FileChange[] = Array.from(this.pendingChanges.entries()).map(
      ([path, type]) => ({ path, type })
    );

    this.pendingChanges.clear();

    try {
      this.activeCallbacks += 1;
      await start.handler(changes);
    } catch (error) {
      console.error("Error handling file changes:", error);
    } finally {
      this.activeCallbacks -= 1;
    }
  }

  async stop(): Promise<void> {
    this.readinessFailure = null;
    const failedDrains = [...this.failedStartDrains];
    try {
      if (this.currentStart) await this.stopStart(this.currentStart);
    } finally {
      // Automatic rollback already reports cleanup errors; explicit stop must join it.
      await Promise.allSettled(failedDrains);
    }
  }

  private async stopStart(start: WatcherStart): Promise<void> {
    this.currentStart = null;
    if (start.readySignals > 0) {
      start.ready.reject(watcherStopped());
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.nativeReconcileTimer) {
      clearTimeout(this.nativeReconcileTimer);
      this.nativeReconcileTimer = null;
    }
    this.nativeInvalidatedPaths.clear();

    const watcher = this.watcher;
    const nativeWatcher = this.nativeWatcher;
    const pendingClose = this.pendingClose;
    const recoveryTask = this.recoveryTask;
    const chokidarReconciliationTask = this.chokidarReconciliationTask;
    this.chokidarReconciliationTask = Promise.resolve();
    this.retireChokidarReconciliation(false);
    this.chokidarRecovery = null;
    this.recoveryTask = null;
    this.watcher = null;
    this.nativeWatcher = null;
    this.nativeReconciler = null;
    this.nativeStarting = false;
    this.nativeInitializing = false;
    this.pendingClose = null;
    this.pendingChanges.clear();
    const results = await Promise.allSettled([
      watcher?.close(), nativeWatcher?.stop(), pendingClose, recoveryTask, chokidarReconciliationTask,
      ...start.nativeTasks,
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  isRunning(): boolean {
    return this.currentStart !== null;
  }

  waitUntilReady(): Promise<void> {
    const start = this.currentStart;
    if (!start && !this.readinessFailure) return Promise.resolve();
    const wait = start ? this.waitForStart(start) : Promise.reject(this.readinessFailure?.error);
    // Shutdown may cancel a wait even if a direct caller has not attached a handler.
    void wait.catch(() => undefined);
    return wait;
  }

  private async waitForStart(start: WatcherStart): Promise<void> {
    for (;;) {
      const ready = start.ready;
      await ready.promise;
      if (this.currentStart !== start) throw watcherStopped();
      // A fallback can replace the promise while the old ready signal is resolving.
      if (start.ready === ready) return;
    }
  }
}
