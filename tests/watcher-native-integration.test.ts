import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { parseConfig } from "../src/config/schema.js";
import { FileWatcher, type FileChange, type FileChangeType } from "../src/watcher/file-watcher.js";

const EVENT_TIMEOUT_MS = 10_000;

async function waitForChange(
  changes: FileChange[],
  filePath: string,
  type: FileChangeType,
): Promise<void> {
  await vi.waitFor(() => {
    expect(changes).toContainEqual({ path: filePath, type });
  }, { timeout: EVENT_TIMEOUT_MS, interval: 25 });
}

async function writeUntilChangeObserved(
  write: (attempt: number) => void,
  assertion: () => void,
): Promise<void> {
  const startedAt = Date.now();
  let attempt = 0;
  let lastError: unknown;

  while (Date.now() - startedAt < EVENT_TIMEOUT_MS) {
    write(attempt++);
    try {
      await vi.waitFor(assertion, { timeout: 2_500, interval: 25 });
      return;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
}

describe("native FileWatcher", () => {
  let projectRoot: string;
  let watcher: FileWatcher | undefined;

  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "native-file-watcher-"));
  });

  afterEach(async () => {
    await watcher?.stop();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("reconciles native notifications into add, change, and unlink events", async () => {
    const changes: FileChange[] = [];
    const filePath = path.join(projectRoot, "observed.ts");
    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );

    watcher.start(async (batch) => {
      changes.push(...batch);
    });
    await watcher.waitUntilReady();

    fs.writeFileSync(filePath, "export const version = 1;\n");
    await waitForChange(changes, filePath, "add");

    changes.length = 0;
    fs.writeFileSync(filePath, "export const version = 200;\n");
    await waitForChange(changes, filePath, "change");

    changes.length = 0;
    fs.rmSync(filePath);
    await waitForChange(changes, filePath, "unlink");
  });

  it("stays idle for protected and newly ignored paths but reconciles a selected descendant", async () => {
    const indexPath = path.join(projectRoot, "runtime-cache");
    const heartbeat = path.join(indexPath, "worker-lease", "heartbeat.test.json");
    const sibling = path.join(projectRoot, "generated", "other", "sibling.ts");
    const selected = path.join(projectRoot, "generated", "selected", "index.ts");
    for (const filePath of [heartbeat, sibling, selected]) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    }

    const watchHandle: fs.FSWatcher = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      ref: () => watchHandle,
      unref: () => watchHandle,
    });
    const actualWatch = fs.watch;
    const watchSpy = vi.spyOn(fs, "watch").mockImplementation((...args: [
      root: fs.PathLike,
      options?: fs.WatchOptions | BufferEncoding | fs.WatchListener<string> | null,
      listener?: fs.WatchListener<string>,
    ]) => {
      const [root, options, listener] = args;
      if (root === projectRoot && typeof options === "object" && options?.recursive && listener) {
        watchHandle.on("change", listener);
        return watchHandle;
      }
      return Reflect.apply(actualWatch, fs, args);
    });
    syncBuiltinESMExports();

    try {
      const handler = vi.fn(async (_changes: FileChange[]) => {});
      const config = parseConfig({ include: ["**/*.ts"] });
      config.indexing.includeIgnored = ["generated/selected/**"];
      watcher = new FileWatcher(projectRoot, config, "codex", { backend: "native", indexPath });
      watcher.start(handler);
      await watcher.waitUntilReady();
      expect(watcher.isBusy()).toBe(false);

      // Change the ignore input after startup, without delivering a .gitignore notification.
      fs.writeFileSync(path.join(projectRoot, ".gitignore"), "generated\n");
      for (const filePath of [heartbeat, sibling]) {
        fs.writeFileSync(filePath, "new content\n");
        watchHandle.emit("change", "rename", path.relative(projectRoot, filePath));
        expect(watcher.isBusy()).toBe(false);
        await delay(150);
        expect(watcher.isBusy()).toBe(false);
        expect(handler).not.toHaveBeenCalled();
      }

      fs.writeFileSync(selected, "export const selected = true;\n");
      watchHandle.emit("change", "rename", path.relative(projectRoot, selected));
      expect(watcher.isBusy()).toBe(true);
      await vi.waitFor(() => {
        expect(handler).toHaveBeenCalledExactlyOnceWith([{ path: selected, type: "add" }]);
        expect(watcher?.isBusy()).toBe(false);
      }, { timeout: EVENT_TIMEOUT_MS, interval: 25 });
    } finally {
      watchSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("tracks hidden project configuration files outside source include patterns", async () => {
    const changes: FileChange[] = [];
    const configPath = path.join(projectRoot, ".codebase-index", "config.json");
    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );

    watcher.start(async (batch) => {
      changes.push(...batch);
    });
    await watcher.waitUntilReady();

    await writeUntilChangeObserved(
      (attempt) => {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({ include: ["src/**/*.ts"], attempt }));
      },
      () => expect(changes).toContainEqual({ path: configPath, type: "add" }),
    );
  });

  it("tracks nested tsconfig changes outside source include patterns", async () => {
    const changes: FileChange[] = [];
    const configPath = path.join(projectRoot, "packages", "app", "tsconfig.json");
    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );

    watcher.start(async (batch) => {
      changes.push(...batch);
    });
    await watcher.waitUntilReady();

    await writeUntilChangeObserved(
      (attempt) => {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({ compilerOptions: { baseUrl: `./src-${attempt}` } }));
      },
      () => expect(changes).toContainEqual({ path: configPath, type: "add" }),
    );
  });

  it("tracks the lifecycle of a missing arbitrary local extends target", async () => {
    const changes: FileChange[] = [];
    const appConfig = path.join(projectRoot, "packages", "app", "tsconfig.json");
    const baseConfig = path.join(projectRoot, "packages", "config", "base.json");
    fs.mkdirSync(path.dirname(appConfig), { recursive: true });
    fs.writeFileSync(appConfig, JSON.stringify({ extends: "../config/base" }));
    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );

    watcher.start(async (batch) => {
      changes.push(...batch);
    });
    await watcher.waitUntilReady();

    await writeUntilChangeObserved(
      (attempt) => {
        fs.mkdirSync(path.dirname(baseConfig), { recursive: true });
        fs.writeFileSync(baseConfig, JSON.stringify({ compilerOptions: { baseUrl: `./src-${attempt}` } }));
      },
      () => expect(changes).toContainEqual({ path: baseConfig, type: "add" }),
    );

    changes.length = 0;
    fs.rmSync(baseConfig);
    await waitForChange(changes, baseConfig, "unlink");
  });

  it("tracks nested package manifest changes outside source include patterns", async () => {
    const changes: FileChange[] = [];
    const rootManifest = path.join(projectRoot, "package.json");
    const packageManifest = path.join(projectRoot, "packages", "shared", "package.json");
    fs.mkdirSync(path.join(path.dirname(packageManifest), "src"), { recursive: true });
    fs.writeFileSync(rootManifest, JSON.stringify({ workspaces: { packages: ["packages/*"] } }));
    fs.writeFileSync(packageManifest, JSON.stringify({ name: "@scope/shared", main: "./src/index.ts" }));
    fs.writeFileSync(path.join(path.dirname(packageManifest), "src", "index.ts"), "export const value = 1;");
    watcher = new FileWatcher(
      projectRoot,
      parseConfig({ include: ["**/*.ts"] }),
      "codex",
      { backend: "native" },
    );

    watcher.start(async (batch) => {
      changes.push(...batch);
    });
    await watcher.waitUntilReady();

    await writeUntilChangeObserved(
      (attempt) => fs.writeFileSync(
        packageManifest,
        JSON.stringify({ name: "@scope/shared", main: `./src-${attempt}/index.ts` }),
      ),
      () => expect(changes).toContainEqual({ path: packageManifest, type: "change" }),
    );
  });
});
