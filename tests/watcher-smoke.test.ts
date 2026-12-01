import type { FileChange, FileChangeType } from "../src/watcher/file-watcher.js";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { FileWatcher } from "../src/watcher/file-watcher.js";

const WAIT_MS = 5_000;

async function withDeadline<T>(promise: Promise<T>, action: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(WAIT_MS, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Timed out after ${WAIT_MS} ms waiting for ${action}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

it("reports add, change and unlink for a real file after readiness", async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "watcher-smoke-"));
  const target = path.join(root, "src", "observed.ts");
  let watcher: FileWatcher | undefined;
  let observeTarget: ((event: FileChange) => void) | undefined;
  // Observe the existing fallback diagnostic without changing backend selection or suppressing warnings.
  const warnings = vi.spyOn(console, "warn");
  vi.stubEnv("CHOKIDAR_USEPOLLING", undefined);
  vi.stubEnv("CHOKIDAR_INTERVAL", undefined);

  async function mutate(expected: FileChangeType, operation: () => void): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<FileChange>();
    observeTarget = resolve;
    try {
      operation();
      const observed = await withDeadline(promise, `${expected} at ${target} (no callback for target)`);
      if (observed.type !== expected) {
        throw new Error(`Expected ${expected} at ${target}, observed ${observed.type}`);
      }
    } finally {
      observeTarget = undefined;
    }
  }

  try {
    fs.mkdirSync(path.dirname(target));
    watcher = new FileWatcher(root, parseConfig({ include: ["**/*.ts"] }), "codex");
    watcher.start(async (batch) => {
      const change = batch.find((event) => event.path === target);
      if (change) observeTarget?.(change);
    });
    await withDeadline(watcher.waitUntilReady(), `watcher readiness at ${root}`);

    await mutate("add", () => fs.writeFileSync(target, "export const value = 1;\n"));
    await mutate("change", () => fs.appendFileSync(target, "export const updated = true;\n"));
    await mutate("unlink", () => fs.unlinkSync(target));
  } finally {
    try {
      if (watcher) await withDeadline(watcher.stop(), `watcher stop at ${root}`);
    } finally {
      const fellBack = warnings.mock.calls.some(([message]) =>
        String(message).includes("using Chokidar fallback"));
      const retriedWithPolling = warnings.mock.calls.some(([message]) =>
        String(message).includes("retrying with polling"));
      warnings.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
      console.log(`[watcher-smoke] ${process.platform}/${process.arch} ${process.version}; `
        + `source=${fellBack ? "Chokidar fallback" : "recursive native (auto; no fallback warning)"}; `
        + `polling retry warning=${retriedWithPolling}; CHOKIDAR_USEPOLLING and CHOKIDAR_INTERVAL unset`);
    }
  }
});
