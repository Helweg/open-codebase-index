import { FSWatcher } from "chokidar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { parseConfig } from "../src/config/schema.js";
import { FileSnapshotReconciler, type SnapshotInvalidation } from "../src/watcher/snapshot-reconciler.js";
import { FileWatcher, type FileChange } from "../src/watcher/file-watcher.js";

interface FakeNativeWatcherState {
  onChange: (filePath: string | null) => void;
  onError?: (error: Error) => void;
  stop: () => Promise<void>;
}

const nativeWatcherStates: FakeNativeWatcherState[] = [];

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, release: resolve };
}

vi.mock("../src/watcher/native-recursive-watcher.js", () => {
  return {
    NativeRecursiveWatcher: class {
      public onChange: (filePath: string | null) => void;
      public onError: ((error: Error) => void) | undefined;

      constructor(_projectRoot: string, onChange: (filePath: string | null) => void, options: { onError?: (error: Error) => void } = {}) {
        this.onChange = onChange;
        this.onError = options.onError;
        nativeWatcherStates.push(this);
      }

      start(): void {
        return;
      }

      async stop(): Promise<void> {
        return;
      }
    },
  };
});

describe("native FileWatcher startup buffering", () => {
  let projectRoot: string;
  let watcher: FileWatcher | undefined;
  let resolveInitialize: (() => void) | null = null;
  const reconciliationCalls: SnapshotInvalidation[][] = [];

  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "native-startup-race-"));
    reconciliationCalls.length = 0;
    resolveInitialize = null;
    nativeWatcherStates.length = 0;

    vi.spyOn(FileSnapshotReconciler.prototype, "initialize").mockImplementation(function () {
      return new Promise<void>((resolve) => {
        resolveInitialize = resolve;
      });
    });

    vi.spyOn(FileSnapshotReconciler.prototype, "reconcile").mockImplementation(async (invalidations: readonly SnapshotInvalidation[]) => {
      reconciliationCalls.push([...invalidations]);
      return [];
    });
  });

  afterEach(async () => {
    await watcher?.stop();
    fs.rmSync(projectRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    nativeWatcherStates.length = 0;
  });

  it("buffers invalidations raised during snapshot initialization and reconciles only those entries", async () => {
    const observedFile = path.join(projectRoot, "observed.ts");

    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );
    watcher.start(vi.fn());

    const nativeWatcher = nativeWatcherStates.at(-1);
    expect(nativeWatcher).toBeDefined();
    nativeWatcher?.onChange(observedFile);

    expect(reconciliationCalls).toHaveLength(0);

    resolveInitialize?.();
    await watcher.waitUntilReady();

    expect(reconciliationCalls).toHaveLength(1);
    expect(reconciliationCalls[0]).toEqual([{ path: observedFile, forceChange: true }]);
  });

  it("does not run a startup full reconcile when no buffered changes exist", async () => {
    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );
    watcher.start(vi.fn());

    resolveInitialize?.();
    await watcher.waitUntilReady();

    expect(reconciliationCalls).toHaveLength(0);
  });

  it("waits for native initialization when its external config watcher recovers", async () => {
    vi.stubEnv("CHOKIDAR_USEPOLLING", "false");
    const externalConfigPath = path.join(path.dirname(projectRoot), "external-config.json");
    const addSpy = vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher) {
      return this;
    });
    vi.spyOn(FSWatcher.prototype, "close").mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { configPath: externalConfigPath },
    );
    watcher.start(vi.fn());

    const firstExternalWatcher = addSpy.mock.instances[0] as FSWatcher;
    firstExternalWatcher.emit("ready");
    firstExternalWatcher.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }));
    const pollingExternalWatcher = addSpy.mock.instances[1] as FSWatcher;
    pollingExternalWatcher.emit("ready");

    let readySettled = false;
    const readyPromise = watcher.waitUntilReady().then(() => {
      readySettled = true;
    });
    await Promise.resolve();
    expect(readySettled).toBe(false);

    resolveInitialize?.();
    await readyPromise;
    expect(readySettled).toBe(true);
  });

  it("preserves .gitignore semantics with full-scope invalidation during startup", async () => {
    const ignoredPath = path.join(projectRoot, ".gitignore");

    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );
    watcher.start(vi.fn());

    const nativeWatcher = nativeWatcherStates.at(-1);
    expect(nativeWatcher).toBeDefined();
    nativeWatcher?.onChange(ignoredPath);

    resolveInitialize?.();
    await watcher.waitUntilReady();

    expect(reconciliationCalls).toHaveLength(1);
    expect(reconciliationCalls[0]).toEqual([{ path: null, forceChange: false }]);
  });
});

describe("native FileWatcher fallback ownership", () => {
  let fixtureRoot: string;
  let projectRoot: string;
  let watcher: FileWatcher;

  beforeEach(() => {
    nativeWatcherStates.length = 0;
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "native-fallback-race-"));
    projectRoot = path.join(fixtureRoot, "project");
    fs.mkdirSync(projectRoot);
    const configPath = path.join(fixtureRoot, "external-config.json");
    fs.writeFileSync(configPath, "{}");
    watcher = new FileWatcher(projectRoot, parseConfig({ include: ["**/*.ts"] }), "codex", { configPath });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await watcher.stop();
    vi.restoreAllMocks();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  function gateAuxiliaryClose(auxiliary: FSWatcher) {
    const entered = gate();
    const closing = gate();
    const closed = gate();
    const originalClose = auxiliary.close.bind(auxiliary);
    vi.spyOn(auxiliary, "close").mockImplementation(async () => {
      entered.release();
      await closing.promise;
      await originalClose();
      closed.release();
    });
    // This watcher was registered by the real add(), not a stubbed polling backend.
    expect(auxiliary.options.usePolling).toBe(process.env.CHOKIDAR_USEPOLLING === "true");
    return { entered: entered.promise, closed: closed.promise, release: closing.release };
  }

  it("cancels old readiness and drains the detached close without publishing into a restart", async () => {
    const add = vi.spyOn(FSWatcher.prototype, "add");
    const oldInitialization = gate();
    const newInitialization = gate();
    const initialize = FileSnapshotReconciler.prototype.initialize;
    vi.spyOn(FileSnapshotReconciler.prototype, "initialize")
      .mockImplementationOnce(async function () { await oldInitialization.promise; })
      .mockImplementationOnce(async function (this: FileSnapshotReconciler) {
        await newInitialization.promise;
        await initialize.call(this);
      });

    const oldHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    const newHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    watcher.start(oldHandler);
    const oldReady = watcher.waitUntilReady().then(() => "ready", (error: Error) => error.name);
    // A deliberately ignored direct wait must not produce an unhandled rejection on stop.
    void watcher.waitUntilReady();
    const auxiliary = add.mock.contexts[0] as FSWatcher;
    const close = gateAuxiliaryClose(auxiliary);
    let stop: Promise<void> | undefined;
    try {
      const oldNative = nativeWatcherStates[0];
      oldNative.onError?.(new Error("injected native startup failure"));
      await close.entered;
      let stopped = false;
      stop = watcher.stop().then(() => { stopped = true; });
      await nextTurn();
      expect(stopped).toBe(false);
      expect(await Promise.race([oldReady, nextTurn("pending")])).toBe("AbortError");

      watcher.start(newHandler);
      let newReady = false;
      const ready = watcher.waitUntilReady().then(() => { newReady = true; });
      auxiliary.emit("add", path.join(projectRoot, "stale-auxiliary.ts"));
      oldNative.onChange(path.join(projectRoot, "stale-native.ts"));
      close.release();
      await close.closed;
      await nextTurn();
      expect(stopped).toBe(false);
      oldInitialization.release();
      await stop;
      await nextTurn();
      // A stale fallback that publishes after close can still be scanning here.
      expect(add.mock.calls.some(([targets]) => [targets].flat().includes(projectRoot))).toBe(false);
      expect(newReady).toBe(false);
      expect(oldHandler).not.toHaveBeenCalled();
      expect(newHandler).not.toHaveBeenCalled();

      newInitialization.release();
      await ready;
      const added = path.join(projectRoot, "active.ts");
      fs.writeFileSync(added, "export const active = true;");
      nativeWatcherStates[1].onChange(added);
      await vi.waitFor(() => expect(newHandler.mock.calls).toEqual([[[{ type: "add", path: added }]]]), { timeout: 4000 });
      expect(oldHandler).not.toHaveBeenCalled();
    } finally {
      oldInitialization.release();
      newInitialization.release();
      close.release();
      await close.closed;
      await stop;
    }
  });

  it.each(["startup reconciliation", "runtime"] as const)(
    "waits for actual replacement coverage after native %s fails",
    async (phase) => {
      const add = vi.spyOn(FSWatcher.prototype, "add");
      const initialized = gate();
      const reconcileEntered = gate();
      const failReconcile = gate();
      if (phase === "startup reconciliation") {
        const initialize = FileSnapshotReconciler.prototype.initialize;
        vi.spyOn(FileSnapshotReconciler.prototype, "initialize").mockImplementationOnce(
          async function (this: FileSnapshotReconciler) {
            await initialized.promise;
            await initialize.call(this);
          },
        );
        vi.spyOn(FileSnapshotReconciler.prototype, "reconcile").mockImplementationOnce(async () => {
          reconcileEntered.release();
          await failReconcile.promise;
          throw new Error("injected startup reconciliation failure");
        });
      }

      const handler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
      watcher.start(handler);
      const auxiliary = add.mock.contexts[0] as FSWatcher;
      const close = gateAuxiliaryClose(auxiliary);
      const releaseReady = gate();
      const replacementReady = gate();
      const emit = FSWatcher.prototype.emit;
      vi.spyOn(FSWatcher.prototype, "emit").mockImplementation(function (this: FSWatcher, event, ...args) {
        if (event !== "ready" || this === auxiliary) return emit.call(this, event, ...args);
        replacementReady.release();
        void releaseReady.promise.then(() => { emit.call(this, event, ...args); });
        return true;
      });

      try {
        const native = nativeWatcherStates[0];
        if (phase === "startup reconciliation") {
          native.onChange(path.join(projectRoot, "startup.ts"));
          initialized.release();
          await reconcileEntered.promise;
          failReconcile.release();
        } else {
          await watcher.waitUntilReady();
          native.onError?.(new Error("injected native runtime failure"));
        }
        await close.entered;
        let ready = false;
        const wait = watcher.waitUntilReady().then(() => { ready = true; });
        await nextTurn();
        expect(ready).toBe(false);

        close.release();
        await replacementReady.promise;
        await nextTurn();
        expect(ready).toBe(false);
        releaseReady.release();
        await wait;

        const added = path.join(projectRoot, "replacement.ts");
        fs.writeFileSync(added, "export const replacement = true;");
        await vi.waitFor(() => expect(handler.mock.calls).toEqual([[[{ type: "add", path: added }]]]), { timeout: 4000 });
      } finally {
        initialized.release();
        failReconcile.release();
        close.release();
        releaseReady.release();
        await close.closed;
      }
    },
  );
});
