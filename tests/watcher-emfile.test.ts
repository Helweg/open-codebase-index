import { FSWatcher } from "chokidar";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";

import { parseConfig } from "../src/config/schema.js";
import { FileWatcher } from "../src/watcher/file-watcher.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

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

describe("FileWatcher EMFILE recovery", () => {
  it("falls back to polling without breaking readiness or asynchronous stop", async () => {
    vi.stubEnv("CHOKIDAR_USEPOLLING", "false");
    let resolveNativeClose: (() => void) | null = null;
    const nativeClose = new Promise<void>((resolve) => {
      resolveNativeClose = resolve;
    });
    let resolvePollingClose: (() => void) | null = null;
    const pollingClose = new Promise<void>((resolve) => {
      resolvePollingClose = resolve;
    });
    let addCount = 0;
    const addSpy = vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher) {
      addCount += 1;
      if (addCount === 1) {
        this.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }));
      }
      return this;
    });
    const closeSpy = vi.spyOn(FSWatcher.prototype, "close").mockImplementation(function (this: FSWatcher) {
      return this === addSpy.mock.instances[0] ? nativeClose : pollingClose;
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const watcher = new FileWatcher("/tmp/project", parseConfig({ include: ["**/*.ts"] }), "opencode", { backend: "chokidar" });

    watcher.start(vi.fn());

    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy.mock.instances[0]).toBe(addSpy.mock.instances[0]);
    expect((addSpy.mock.instances[1] as FSWatcher).options.usePolling).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      "[codebase-index] File watcher exhausted open file handles; retrying with polling.",
    );
    expect(watcher.isRunning()).toBe(true);

    const readyPromise = watcher.waitUntilReady();
    let readySettled = false;
    void readyPromise.then(() => {
      readySettled = true;
    });
    (addSpy.mock.instances[0] as FSWatcher).emit("ready");
    await Promise.resolve();
    expect(readySettled).toBe(false);
    (addSpy.mock.instances[1] as FSWatcher).emit("ready");
    await expect(readyPromise).resolves.toBeUndefined();

    let stopSettled = false;
    const stopPromise = watcher.stop().then(() => {
      stopSettled = true;
    });
    expect(watcher.isRunning()).toBe(false);
    resolveNativeClose?.();
    await Promise.resolve();
    expect(stopSettled).toBe(false);
    resolvePollingClose?.();
    await stopPromise;
    expect(stopSettled).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy.mock.instances[1]).toBe(addSpy.mock.instances[1]);
  });

  it("waits for a polling replacement that starts after native readiness", async () => {
    vi.stubEnv("CHOKIDAR_USEPOLLING", "false");
    const addSpy = vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher) {
      return this;
    });
    vi.spyOn(FSWatcher.prototype, "close").mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const watcher = new FileWatcher("/tmp/project", parseConfig({ include: ["**/*.ts"] }), "opencode", { backend: "chokidar" });

    watcher.start(vi.fn());
    const nativeWatcher = addSpy.mock.instances[0] as FSWatcher;
    nativeWatcher.emit("ready");
    await watcher.waitUntilReady();
    nativeWatcher.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }));

    expect(addSpy).toHaveBeenCalledTimes(2);
    const pollingWatcher = addSpy.mock.instances[1] as FSWatcher;
    let replacementReady = false;
    const replacementReadyPromise = watcher.waitUntilReady().then(() => {
      replacementReady = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(replacementReady).toBe(false);

    pollingWatcher.emit("ready");
    await replacementReadyPromise;
    expect(replacementReady).toBe(true);
    await watcher.stop();
  });

  it.each([
    { fault: "ignore read", closeOrder: "original first" },
    { fault: "path registration", closeOrder: "original first" },
    { fault: "path registration", closeOrder: "replacement first" },
  ] as const)(
    "retires a failed polling replacement after a $fault fault with $closeOrder cleanup",
    async ({ fault, closeOrder }) => {
      const originalClose = Promise.withResolvers<void>();
      const replacementClose = Promise.withResolvers<void>();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-emfile-"));
      let failedStop: Promise<void> | undefined;
      let stopWatcher: (() => Promise<void>) | undefined;
      const errors: unknown[] = [];

      try {
        vi.useFakeTimers();
        const ignorePath = path.join(root, ".gitignore");
        fs.writeFileSync(ignorePath, "ignored/\n");
        const watcher = new FileWatcher(root, parseConfig({ include: ["**/*.ts"] }), "opencode", { backend: "chokidar" });
        stopWatcher = () => watcher.stop();
        const setupError = new Error(`Polling replacement ${fault} failed`);
        let faultArmed = false;
        const observePendingReady = vi.fn(() => watcher.waitUntilReady());
        const failSetup = (): never => {
          observePendingReady();
          throw setupError;
        };
        const addSpy = vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher) {
          if (faultArmed && fault === "path registration" && this.options.usePolling) failSetup();
          return this;
        });
        const close = FSWatcher.prototype.close;
        let originalCloseFinished = false;
        let replacementCloseFinished = false;
        const closeSpy = vi.spyOn(FSWatcher.prototype, "close").mockImplementation(function (this: FSWatcher) {
          // Keep the failed watchers' listeners so the fixture can deliver stale callbacks.
          if (this === addSpy.mock.instances[0]) {
            faultArmed = true;
            return originalClose.promise.then(() => { originalCloseFinished = true; });
          }
          if (this === addSpy.mock.instances[1] && this.options.usePolling) {
            return replacementClose.promise.then(() => { replacementCloseFinished = true; });
          }
          // A stray close on the restart must really detach its listeners.
          return close.call(this);
        });
        const readFileSync = fs.readFileSync;
        vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
          if (faultArmed && fault === "ignore read" && file === ignorePath) failSetup();
          return readFileSync(file, options);
        });
        syncBuiltinESMExports();
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);

        const failedHandler = vi.fn();
        watcher.start(failedHandler);
        const original = addSpy.mock.instances[0] as FSWatcher;
        expect(original.options.usePolling).toBe(false);
        original.emit("ready");
        await waitForMilestone(watcher.waitUntilReady(), "original readiness");

        expect(() => original.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" })))
          .not.toThrow();
        expect(closeSpy.mock.instances[0]).toBe(original);
        expect(observePendingReady).toHaveBeenCalledTimes(1);
        const replacement = addSpy.mock.instances[1] as FSWatcher | undefined;
        if (fault === "path registration") {
          expect(replacement?.options.usePolling).toBe(true);
          expect(closeSpy.mock.instances).toEqual([original, replacement]);
        } else {
          expect(replacement).toBeUndefined();
          expect(closeSpy.mock.instances).toEqual([original]);
        }
        for (const ready of [observePendingReady.mock.results[0].value, watcher.waitUntilReady()]) {
          await expect(waitForMilestone(ready, "replacement readiness rejection")).rejects.toBe(setupError);
        }
        expect(watcher.isRunning()).toBe(false);

        let stopSettled = false;
        failedStop = watcher.stop();
        const markStopSettled = () => { stopSettled = true; };
        void failedStop.then(markStopSettled, markStopSettled);
        await nextTurn();
        expect(stopSettled).toBe(false);

        faultArmed = false;
        const handler = vi.fn();
        watcher.start(handler);
        const restarted = addSpy.mock.instances.at(-1) as FSWatcher;
        const ready = watcher.waitUntilReady();
        let readySettled = false;
        const markReadySettled = () => { readySettled = true; };
        void ready.then(markReadySettled, markReadySettled);
        const staleWatchers = replacement ? [original, replacement] : [original];
        for (const stale of staleWatchers) {
          stale.emit("ready");
          stale.emit("add", path.join(root, "stale.ts"));
        }
        await nextTurn();
        expect(readySettled).toBe(false);
        restarted.emit("ready");
        await waitForMilestone(ready, "restart readiness");

        const firstPath = path.join(root, "restarted.ts");
        fs.writeFileSync(firstPath, "export const restarted = true;\n");
        restarted.emit("add", firstPath);
        const firstDelivery = [{ type: "add", path: firstPath }];
        await vi.waitFor(() => {
          expect(handler.mock.calls).toEqual([[firstDelivery]]);
        }, { timeout: 4000, interval: 100 });
        expect(stopSettled).toBe(false);
        expect(originalCloseFinished).toBe(false);
        expect(replacementCloseFinished).toBe(false);

        if (replacement && closeOrder === "original first") {
          originalClose.resolve();
          await nextTurn();
          expect(originalCloseFinished).toBe(true);
          expect(stopSettled).toBe(false);
        } else if (replacement) {
          replacementClose.resolve();
          await nextTurn();
          expect(replacementCloseFinished).toBe(true);
          expect(stopSettled).toBe(false);
        }
        originalClose.resolve();
        replacementClose.resolve();
        await waitForMilestone(failedStop, "failed-start stop");
        failedStop = undefined;
        expect(originalCloseFinished).toBe(true);
        if (replacement) expect(replacementCloseFinished).toBe(true);
        expect(watcher.isRunning()).toBe(true);

        for (const stale of staleWatchers) {
          stale.emit("ready");
          stale.emit("add", path.join(root, "stale-after-cleanup.ts"));
        }
        await vi.advanceTimersByTimeAsync(1000);
        expect(handler.mock.calls).toEqual([[firstDelivery]]);

        const secondPath = path.join(root, "after-cleanup.ts");
        fs.writeFileSync(secondPath, "export const afterCleanup = true;\n");
        restarted.emit("add", secondPath);
        await vi.waitFor(() => {
          expect(handler.mock.calls).toEqual([[firstDelivery], [[{ type: "add", path: secondPath }]]]);
        }, { timeout: 4000, interval: 100 });
        expect(failedHandler).not.toHaveBeenCalled();
      } catch (error) {
        errors.push(error);
      } finally {
        originalClose.resolve();
        replacementClose.resolve();
        for (const cleanup of [
          () => failedStop && waitForMilestone(failedStop, "fixture failed-start stop"),
          () => stopWatcher && waitForMilestone(stopWatcher(), "fixture watcher stop"),
          () => vi.restoreAllMocks(),
          () => syncBuiltinESMExports(),
          () => fs.rmSync(root, { recursive: true, force: true }),
        ]) {
          try {
            await cleanup();
          } catch (error) {
            if (!errors.includes(error)) errors.push(error);
          }
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Watcher regression and fixture cleanup failed");
    },
  );

  it("preserves a new start while an older stop is still closing", async () => {
    vi.useFakeTimers();
    let resolveFirstClose: (() => void) | null = null;
    const firstClose = new Promise<void>((resolve) => {
      resolveFirstClose = resolve;
    });
    const addSpy = vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher) {
      return this;
    });
    vi.spyOn(FSWatcher.prototype, "close").mockImplementation(function (this: FSWatcher) {
      return this === addSpy.mock.instances[0] ? firstClose : Promise.resolve();
    });
    const firstHandler = vi.fn();
    const secondHandler = vi.fn();
    const watcher = new FileWatcher("/tmp/project", parseConfig({ include: ["**/*.ts"] }), "opencode", { backend: "chokidar" });

    watcher.start(firstHandler);
    (addSpy.mock.instances[0] as FSWatcher).emit("ready");
    await watcher.waitUntilReady();
    const firstStop = watcher.stop();
    watcher.start(secondHandler);

    const firstWatcher = addSpy.mock.instances[0] as FSWatcher;
    const secondWatcher = addSpy.mock.instances[1] as FSWatcher;
    firstWatcher.emit("add", "/tmp/project/src/stale.ts");
    await vi.advanceTimersByTimeAsync(1000);
    expect(secondHandler).not.toHaveBeenCalled();

    let secondReady = false;
    const secondReadyPromise = watcher.waitUntilReady().then(() => {
      secondReady = true;
    });
    resolveFirstClose?.();
    await firstStop;
    await Promise.resolve();
    expect(secondReady).toBe(false);

    secondWatcher.emit("ready");
    await secondReadyPromise;
    secondWatcher.emit("add", "/tmp/project/src/restarted.ts");
    await vi.advanceTimersByTimeAsync(1000);
    expect(firstHandler).not.toHaveBeenCalled();
    expect(secondHandler).toHaveBeenCalledWith([
      { type: "add", path: "/tmp/project/src/restarted.ts" },
    ]);
    await watcher.stop();
  });

  it("forces polling for recovery when the environment disables it", async () => {
    vi.stubEnv("CHOKIDAR_USEPOLLING", "false");
    let addCount = 0;
    const addSpy = vi.spyOn(FSWatcher.prototype, "add").mockImplementation(function (this: FSWatcher) {
      addCount += 1;
      if (addCount === 1) {
        this.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }));
      }
      return this;
    });
    vi.spyOn(FSWatcher.prototype, "close").mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const watcher = new FileWatcher("/tmp/project", parseConfig({ include: ["**/*.ts"] }), "opencode", { backend: "chokidar" });

    watcher.start(vi.fn());

    expect(addSpy).toHaveBeenCalledTimes(2);
    expect((addSpy.mock.instances[1] as FSWatcher).options.usePolling).toBe(true);
    expect(process.env.CHOKIDAR_USEPOLLING).toBe("false");
    await watcher.stop();
  });
});
