import { FSWatcher } from "chokidar";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { parseConfig } from "../src/config/schema.js";
import { FileWatcher } from "../src/watcher/file-watcher.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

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
      vi.useFakeTimers();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-emfile-"));
      const ignorePath = path.join(root, ".gitignore");
      fs.writeFileSync(ignorePath, "ignored/\n");
      const watcher = new FileWatcher(root, parseConfig({ include: ["**/*.ts"] }), "opencode", { backend: "chokidar" });
      const originalClose = Promise.withResolvers<void>();
      const replacementClose = Promise.withResolvers<void>();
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
      let originalCloseFinished = false;
      let replacementCloseFinished = false;
      const closeSpy = vi.spyOn(FSWatcher.prototype, "close").mockImplementation(function (this: FSWatcher) {
        if (this === addSpy.mock.instances[0]) {
          faultArmed = true;
          return originalClose.promise.then(() => { originalCloseFinished = true; });
        }
        if (this === addSpy.mock.instances[1] && this.options.usePolling) {
          return replacementClose.promise.then(() => { replacementCloseFinished = true; });
        }
        return Promise.resolve();
      });
      const readFileSync = fs.readFileSync;
      const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
        if (faultArmed && fault === "ignore read" && file === ignorePath) failSetup();
        return readFileSync(file, options);
      });
      syncBuiltinESMExports();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let stop: Promise<void> | null = null;

      try {
        const failedHandler = vi.fn();
        watcher.start(failedHandler);
        const original = addSpy.mock.instances[0] as FSWatcher;
        expect(original.options.usePolling).toBe(false);
        original.emit("ready");
        await watcher.waitUntilReady();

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
          await expect(Promise.race([ready, nextTurn()])).rejects.toBe(setupError);
        }
        expect(watcher.isRunning()).toBe(false);

        let stopSettled = false;
        stop = watcher.stop().then(() => { stopSettled = true; });
        await nextTurn();
        expect(stopSettled).toBe(false);
        if (replacement && closeOrder === "original first") {
          originalClose.resolve();
          await originalClose.promise;
          await nextTurn();
          expect(originalCloseFinished).toBe(true);
          expect(stopSettled).toBe(false);
        } else if (replacement) {
          replacementClose.resolve();
          await replacementClose.promise;
          await nextTurn();
          expect(replacementCloseFinished).toBe(true);
          expect(stopSettled).toBe(false);
        }

        faultArmed = false;
        const handler = vi.fn();
        watcher.start(handler);
        const restarted = addSpy.mock.instances.at(-1) as FSWatcher;
        let restartReady = false;
        const ready = watcher.waitUntilReady().then(() => { restartReady = true; });
        for (const stale of replacement ? [original, replacement] : [original]) {
          stale.emit("ready");
          stale.emit("add", path.join(root, "stale.ts"));
        }

        restarted.emit("ready");
        await ready;
        const changePath = path.join(root, "restarted.ts");
        fs.writeFileSync(changePath, "export const restarted = true;\n");
        restarted.emit("add", changePath);
        // The real snapshot reconciles the leaf before scheduling the delivery debounce.
        await vi.waitFor(() => {
          expect(handler).toHaveBeenCalledExactlyOnceWith([{ type: "add", path: changePath }]);
        }, { timeout: 4000, interval: 100 });
        expect(restartReady).toBe(true);
        expect(stopSettled).toBe(false);

        await vi.advanceTimersByTimeAsync(1000);
        expect(handler).toHaveBeenCalledExactlyOnceWith([{ type: "add", path: changePath }]);
        expect(failedHandler).not.toHaveBeenCalled();

        if (replacement && closeOrder === "original first") replacementClose.resolve();
        else originalClose.resolve();
        if (replacement && closeOrder === "replacement first") originalClose.resolve();
        await vi.waitFor(() => { expect(stopSettled).toBe(true); }, { timeout: 4000, interval: 100 });
        if (stop) await stop;
        expect(originalCloseFinished).toBe(true);
        if (replacement) expect(replacementCloseFinished).toBe(true);

        for (const stale of replacement ? [original, replacement] : [original]) {
          stale.emit("ready");
          stale.emit("add", path.join(root, "stale-after-cleanup.ts"));
        }
        await vi.advanceTimersByTimeAsync(1000);
        expect(handler).toHaveBeenCalledExactlyOnceWith([{ type: "add", path: changePath }]);
      } finally {
        originalClose.resolve();
        replacementClose.resolve();
        readSpy.mockRestore();
        syncBuiltinESMExports();
        try {
          if (stop) await stop;
          await watcher.stop();
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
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
