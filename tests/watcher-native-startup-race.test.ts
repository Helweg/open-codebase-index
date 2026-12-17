import { FSWatcher } from "chokidar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";

import { parseConfig } from "../src/config/schema.js";
import { FileSnapshotReconciler, type SnapshotInvalidation } from "../src/watcher/snapshot-reconciler.js";
import { FileWatcher, type FileChange } from "../src/watcher/file-watcher.js";
import { createWatcherWithIndexer } from "../src/watcher/index.js";

interface FakeNativeWatcherState {
  onChange: (filePath: string | null) => void;
  onError?: (error: Error) => void;
  stop: () => Promise<void>;
}

interface AuxiliaryCloseGate {
  entered: Promise<void>;
  closed: Promise<void>;
  release: () => void;
}

const nativeWatcherStates: FakeNativeWatcherState[] = [];

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, release: resolve };
}

async function waitForMilestone<T>(promise: Promise<T>, milestone: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(4000, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Timed out waiting for ${milestone}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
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
    resolveInitialize?.();
    try {
      if (watcher) await waitForMilestone(watcher.stop(), "startup buffering fixture shutdown");
    } finally {
      watcher = undefined;
      nativeWatcherStates.length = 0;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("can retry a start after an unreadable .gitignore aborts dependency refresh", async () => {
    const ignorePath = path.join(projectRoot, ".gitignore");
    // On supported platforms a directory exists but cannot be read as an ignore file.
    fs.mkdirSync(ignorePath);
    watcher = new FileWatcher(projectRoot, parseConfig({ include: ["**/*.ts"] }), "codex");
    const failedHandler = vi.fn();
    expect(() => watcher?.start(failedHandler)).toThrow();
    expect(watcher.isRunning()).toBe(false);

    fs.rmdirSync(ignorePath);
    const handler = vi.fn();
    watcher.start(handler);
    resolveInitialize?.();
    await waitForMilestone(watcher.waitUntilReady(), "retried watcher readiness");
    expect(watcher.isRunning()).toBe(true);
    expect(failedHandler).not.toHaveBeenCalled();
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
    await waitForMilestone(watcher.waitUntilReady(), "buffered native readiness");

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
    await waitForMilestone(watcher.waitUntilReady(), "native readiness without buffered changes");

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
    const readyPromise = watcher.waitUntilReady();
    void readyPromise.then(() => { readySettled = true; }, () => undefined);
    await Promise.resolve();
    expect(readySettled).toBe(false);

    resolveInitialize?.();
    await waitForMilestone(readyPromise, "native readiness after external config recovery");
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
    await waitForMilestone(watcher.waitUntilReady(), "native readiness with .gitignore invalidation");

    expect(reconciliationCalls).toHaveLength(1);
    expect(reconciliationCalls[0]).toEqual([{ path: null, forceChange: false }]);
  });
});

describe("native FileWatcher fallback ownership", () => {
  // Keep the two-poll gate independent of the caller's polling interval.
  const auxiliaryPollingInterval = "100";
  let fixtureRoot: string;
  let projectRoot: string;
  let configPath: string;
  let watcher: FileWatcher;

  beforeEach(() => {
    nativeWatcherStates.length = 0;
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "native-fallback-race-"));
    projectRoot = path.join(fixtureRoot, "project");
    fs.mkdirSync(projectRoot);
    configPath = path.join(fixtureRoot, "external-config.json");
    fs.writeFileSync(configPath, "{}");
    watcher = new FileWatcher(projectRoot, parseConfig({ include: ["**/*.ts"] }), "codex", { configPath });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    try {
      await waitForMilestone(watcher.stop(), "fixture shutdown");
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  function gateAuxiliaryClose(auxiliary: FSWatcher): AuxiliaryCloseGate {
    // This watcher was registered by the real add(), not a stubbed polling backend.
    const override = process.env.CHOKIDAR_USEPOLLING?.toLowerCase();
    expect(auxiliary.options.usePolling).toBe(!!override && override !== "false" && override !== "0");
    const entered = gate();
    const closing = gate();
    const closed = Promise.withResolvers<void>();
    void closed.promise.catch(() => undefined);
    const originalClose = auxiliary.close.bind(auxiliary);
    vi.spyOn(auxiliary, "close").mockImplementation(async () => {
      entered.release();
      try {
        await closing.promise;
        await originalClose();
        closed.resolve();
      } catch (error) {
        closed.reject(error);
        throw error;
      }
    });
    return { entered: entered.promise, closed: closed.promise, release: closing.release };
  }

  async function waitForAuxiliaryPolling(auxiliary: FSWatcher, nativeReady?: Promise<void>): Promise<void> {
    const polling = auxiliary.options.usePolling;
    if (polling) {
      const auxiliaryReady = gate();
      auxiliary.once("ready", auxiliaryReady.release);
      await waitForMilestone(auxiliaryReady.promise, "real auxiliary readiness");
    }
    if (nativeReady) await waitForMilestone(nativeReady, "native runtime coverage");
    if (!polling) return;

    // Initial registration is finished, and native initialization is either gated or finished.
    // Wait for repeated real filesystem observations of the unchanged external config.
    const polled = gate();
    const originalStat = fsPromises.stat;
    let observations = 0;
    const stat = vi.spyOn(fsPromises, "stat").mockImplementation(async (...args) => {
      const result = await originalStat(...args);
      if (args[0] === configPath && result.isFile() && ++observations === 2) polled.release();
      return result;
    });
    try {
      syncBuiltinESMExports();
      await waitForMilestone(polled.promise, "auxiliary polling to observe the external config twice");
    } finally {
      stat.mockRestore();
      syncBuiltinESMExports();
    }
  }

  async function drainFixture(...tasks: (Promise<void> | undefined)[]): Promise<void> {
    const results = await waitForMilestone(Promise.allSettled([watcher.stop(), ...tasks]), "gated fixture cleanup");
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  it("joins synchronous startup rollback without blocking a retry", async () => {
    const add = FSWatcher.prototype.add;
    const setupError = new Error("injected auxiliary setup failure");
    let failedClose: AuxiliaryCloseGate | undefined;
    let stop: Promise<void> | undefined;
    vi.spyOn(FSWatcher.prototype, "add").mockImplementationOnce(function (this: FSWatcher, targets) {
      add.call(this, targets);
      failedClose = gateAuxiliaryClose(this);
      throw setupError;
    });
    try {
      expect(() => watcher.start(vi.fn())).toThrow(setupError);
      expect(watcher.isRunning()).toBe(false);
      const close: AuxiliaryCloseGate | undefined = failedClose;
      if (!close) throw new Error("Startup did not register the auxiliary watcher");
      await waitForMilestone(close.entered, "failed auxiliary startup rollback");
      stop = watcher.stop();
      const stopSettled = stop.then(() => "stopped", () => "rejected");
      expect.soft(await Promise.race([stopSettled, nextTurn("pending")])).toBe("pending");
      watcher.start(vi.fn());
      await waitForMilestone(watcher.waitUntilReady(), "retry during startup rollback");
      close.release();
      await waitForMilestone(stop, "explicit stop joining startup rollback");
      expect(watcher.isRunning()).toBe(true);
    } finally {
      failedClose?.release();
      await drainFixture(failedClose?.closed, stop);
    }
  });

  it("cancels old readiness and drains the detached close without publishing into a restart", async () => {
    const add = vi.spyOn(FSWatcher.prototype, "add");
    const oldInitialization = gate();
    const oldInitializationFinished = gate();
    const newInitialization = gate();
    const nativeStopEntered = gate();
    const nativeStop = gate();
    const initialize = FileSnapshotReconciler.prototype.initialize;
    vi.spyOn(FileSnapshotReconciler.prototype, "initialize")
      .mockImplementationOnce(async () => {
        await oldInitialization.promise;
        oldInitializationFinished.release();
      })
      .mockImplementationOnce(async function (this: FileSnapshotReconciler) {
        await newInitialization.promise;
        await initialize.call(this);
      });

    const oldHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    const newHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    let close: AuxiliaryCloseGate | undefined;
    let stop: Promise<void> | undefined;
    try {
      vi.stubEnv("CHOKIDAR_INTERVAL", auxiliaryPollingInterval);
      watcher.start(oldHandler);
      const oldReady = watcher.waitUntilReady().then(() => "ready", (error: Error) => error.name);
      // A deliberately ignored direct wait must not produce an unhandled rejection on stop.
      void watcher.waitUntilReady();
      const auxiliary = add.mock.contexts[0] as FSWatcher;
      close = gateAuxiliaryClose(auxiliary);
      const oldNative = nativeWatcherStates[0];
      vi.spyOn(oldNative, "stop").mockImplementationOnce(async () => {
        nativeStopEntered.release();
        await nativeStop.promise;
      });
      await waitForAuxiliaryPolling(auxiliary);
      oldNative.onError?.(new Error("injected native startup failure"));
      await waitForMilestone(nativeStopEntered.promise, "fallback to reach native teardown");
      expect(await Promise.race([close.entered.then(() => "entered"), nextTurn("pending")])).toBe("pending");
      nativeStop.release();
      await waitForMilestone(close.entered, "fallback to reach the auxiliary close");
      oldInitialization.release();
      await waitForMilestone(oldInitializationFinished.promise, "old native initialization to finish");
      // Drain its continuation before invoking stop; only the detached close is still gated.
      await nextTurn();
      let stopped = false;
      stop = watcher.stop();
      const markStopped = (): void => { stopped = true; };
      void stop.then(markStopped, markStopped);
      await nextTurn();
      expect(stopped).toBe(false);
      expect(await Promise.race([oldReady, nextTurn("pending")])).toBe("AbortError");

      watcher.start(newHandler);
      let newReady = false;
      const ready = watcher.waitUntilReady();
      void ready.then(() => { newReady = true; }, () => undefined);
      auxiliary.emit("add", path.join(projectRoot, "stale-auxiliary.ts"));
      oldNative.onChange(path.join(projectRoot, "stale-native.ts"));
      close.release();
      await waitForMilestone(close.closed, "detached auxiliary close to finish");
      await waitForMilestone(stop, "old start to stop");
      await nextTurn();
      // A stale fallback that publishes after close can still be scanning here.
      expect(add.mock.calls.some(([targets]) => [targets].flat().includes(projectRoot))).toBe(false);
      expect(newReady).toBe(false);
      expect(oldHandler).not.toHaveBeenCalled();
      expect(newHandler).not.toHaveBeenCalled();

      newInitialization.release();
      await waitForMilestone(ready, "restarted native watcher to be ready");
      const added = path.join(projectRoot, "active.ts");
      fs.writeFileSync(added, "export const active = true;");
      nativeWatcherStates[1].onChange(added);
      await vi.waitFor(() => expect(newHandler.mock.calls).toEqual([[[{ type: "add", path: added }]]]), { timeout: 4000 });
      expect(oldHandler).not.toHaveBeenCalled();
    } finally {
      oldInitialization.release();
      newInitialization.release();
      nativeStop.release();
      close?.release();
      await drainFixture(close?.closed, stop);
    }
  });

  it("retires a pending native invalidation before restarting", async () => {
    const oldHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    const newHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    watcher.start(oldHandler);
    await waitForMilestone(watcher.waitUntilReady(), "initial native readiness");
    expect(watcher.isBusy()).toBe(false);

    const retired = path.join(projectRoot, "retired.ts");
    fs.writeFileSync(retired, "export const retired = true;");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stop: Promise<void> | undefined;
    try {
      nativeWatcherStates[0].onChange(retired);
      expect(watcher.isBusy()).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      stop = watcher.stop();
      expect(watcher.isBusy()).toBe(false);
      // The clock has not advanced: dropping the timer handle without cancelling it leaves a job.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      if (stop) await waitForMilestone(stop, "native stop with a pending invalidation");
    }

    watcher.start(newHandler);
    await waitForMilestone(watcher.waitUntilReady(), "replacement native readiness");
    expect(watcher.isBusy()).toBe(false);
    expect(newHandler).not.toHaveBeenCalled();

    const added = path.join(projectRoot, "replacement.ts");
    fs.writeFileSync(added, "export const replacement = true;");
    nativeWatcherStates[1].onChange(added);
    expect(watcher.isBusy()).toBe(true);
    await vi.waitFor(() => {
      expect(newHandler).toHaveBeenCalledExactlyOnceWith([{ path: added, type: "add" }]);
      expect(watcher.isBusy()).toBe(false);
    }, { timeout: 4000 });
    expect(oldHandler).not.toHaveBeenCalled();
  });

  it("reports replacement setup failure, closes the failed watcher and allows a restart", async () => {
    const add = FSWatcher.prototype.add;
    const setupError = new Error("injected replacement setup failure");
    let auxiliaryClose: AuxiliaryCloseGate | undefined;
    let failedClose: AuxiliaryCloseGate | undefined;
    let stop: Promise<void> | undefined;
    vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher, targets) {
      if ([targets].flat().includes(projectRoot)) {
        failedClose = gateAuxiliaryClose(this);
        throw setupError;
      }
      return add.call(this, targets);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const oldHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    const newHandler = vi.fn<(_: FileChange[]) => Promise<void>>().mockResolvedValue(undefined);
    try {
      watcher.start(oldHandler);
      const auxiliary = vi.mocked(FSWatcher.prototype.add).mock.contexts[0] as FSWatcher;
      auxiliaryClose = gateAuxiliaryClose(auxiliary);
      await waitForMilestone(watcher.waitUntilReady(), "initial native readiness");
      nativeWatcherStates[0].onError?.(new Error("injected native failure"));
      await waitForMilestone(auxiliaryClose.entered, "fallback to reach the auxiliary close");
      const readiness = watcher.waitUntilReady();
      auxiliaryClose.release();
      await expect(waitForMilestone(readiness, "failed replacement readiness")).rejects.toBe(setupError);
      expect(watcher.isRunning()).toBe(false);
      const replacementClose: AuxiliaryCloseGate | undefined = failedClose;
      if (!replacementClose) throw new Error("Fallback did not attempt replacement setup");
      await waitForMilestone(replacementClose.entered, "failed replacement shutdown");
      const lateReadiness = watcher.waitUntilReady().then(
        () => "ready",
        (error: unknown) => error,
      );
      expect.soft(await waitForMilestone(lateReadiness, "late readiness after retirement")).toBe(setupError);

      stop = watcher.stop();
      const stopSettled = stop.then(() => "stopped", () => "rejected");
      expect.soft(await Promise.race([stopSettled, nextTurn("pending")])).toBe("pending");
      await expect(watcher.waitUntilReady()).resolves.toBeUndefined();

      watcher.start(newHandler);
      await waitForMilestone(watcher.waitUntilReady(), "native readiness after failed fallback");
      replacementClose.release();
      await waitForMilestone(replacementClose.closed, "failed replacement close to finish");
      await waitForMilestone(stop, "explicit stop joining failed replacement cleanup");
      const added = path.join(projectRoot, "retried.ts");
      fs.writeFileSync(added, "export const retried = true;");
      nativeWatcherStates[1].onChange(added);
      await vi.waitFor(() => expect(newHandler.mock.calls).toEqual([[[{ type: "add", path: added }]]]), { timeout: 4000 });
      expect(oldHandler).not.toHaveBeenCalled();
    } finally {
      auxiliaryClose?.release();
      failedClose?.release();
      // On a regression, stop() still closes the partially published replacement.
      await drainFixture(auxiliaryClose?.closed, failedClose?.closed, stop);
    }
  });

  it.each(["startup", "runtime"] as const)("reports a terminal %s fallback error to late combined readiness callers", async (phase) => {
    const add = FSWatcher.prototype.add;
    const setupError = new Error("injected replacement setup failure");
    const failedClose = gate();
    vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher, targets) {
      if ([targets].flat().includes(projectRoot)) {
        const close = this.close.bind(this);
        vi.spyOn(this, "close").mockImplementation(async () => {
          await close();
          failedClose.release();
        });
        throw setupError;
      }
      return add.call(this, targets);
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const combined = createWatcherWithIndexer(
      () => { throw new Error("Auto-index is disabled in this fixture"); },
      projectRoot,
      parseConfig({ include: ["**/*.ts"], indexing: { autoIndex: false } }),
      "codex",
      { configPath: path.join(fixtureRoot, "external-config.json") },
    );
    try {
      if (phase === "runtime") await waitForMilestone(combined.whenReady(), "combined native readiness");
      nativeWatcherStates[0].onError?.(new Error("injected native failure"));
      await expect(waitForMilestone(combined.whenReady(), "combined replacement readiness")).rejects.toBe(setupError);
      await waitForMilestone(failedClose.promise, "combined failed replacement close");
      await expect(waitForMilestone(combined.whenReady(), "late combined readiness")).rejects.toBe(setupError);
    } finally {
      await waitForMilestone(combined.stop(), "combined fixture shutdown");
    }
    await expect(combined.whenReady()).resolves.toBeUndefined();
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
      let close: AuxiliaryCloseGate | undefined;
      const releaseReady = gate();
      const replacementReady = gate();
      const emit = FSWatcher.prototype.emit;
      try {
        vi.stubEnv("CHOKIDAR_INTERVAL", auxiliaryPollingInterval);
        watcher.start(handler);
        const auxiliary = add.mock.contexts[0] as FSWatcher;
        close = gateAuxiliaryClose(auxiliary);
        vi.spyOn(FSWatcher.prototype, "emit").mockImplementation(function (this: FSWatcher, event, ...args) {
          if (event !== "ready" || this === auxiliary) return emit.call(this, event, ...args);
          replacementReady.release();
          void releaseReady.promise.then(() => { emit.call(this, event, ...args); });
          return true;
        });

        await waitForAuxiliaryPolling(auxiliary, phase === "runtime" ? watcher.waitUntilReady() : undefined);
        const native = nativeWatcherStates[0];
        if (phase === "startup reconciliation") {
          native.onChange(path.join(projectRoot, "startup.ts"));
          initialized.release();
          await waitForMilestone(reconcileEntered.promise, "startup reconciliation to reach its fault gate");
          failReconcile.release();
        } else {
          native.onError?.(new Error("injected native runtime failure"));
        }
        await waitForMilestone(close.entered, "fallback to reach the auxiliary close");
        let ready = false;
        const wait = watcher.waitUntilReady();
        void wait.then(() => { ready = true; }, () => undefined);
        await nextTurn();
        expect(ready).toBe(false);

        close.release();
        await waitForMilestone(close.closed, "auxiliary close before replacement");
        await waitForMilestone(replacementReady.promise, "replacement to report coverage");
        await nextTurn();
        expect(ready).toBe(false);
        releaseReady.release();
        await waitForMilestone(wait, "public replacement readiness");

        const added = path.join(projectRoot, "replacement.ts");
        fs.writeFileSync(added, "export const replacement = true;");
        await vi.waitFor(() => expect(handler.mock.calls).toEqual([[[{ type: "add", path: added }]]]), { timeout: 4000 });
      } finally {
        initialized.release();
        failReconcile.release();
        close?.release();
        releaseReady.release();
        await drainFixture(close?.closed);
      }
    },
  );
});
