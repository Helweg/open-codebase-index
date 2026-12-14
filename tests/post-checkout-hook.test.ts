import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveProjectIndexPath } from "../src/config/paths.js";
import { resetRepositoryRoutesForTests } from "../src/config/repository-route.js";
import {
  inspectVectorPublication,
  recordVectorIntegrityFailure,
  resetKnownVectorIntegrityFailuresForTests,
} from "../src/indexer/vector-publication.js";
import {
  getCheckoutStatePaths,
  getPostCheckoutSkipReason,
  isRefreshLockHeld,
  readRefreshLockOwner,
  releaseRefreshLock,
  resolvePostCheckoutTarget,
  runPostCheckoutHook,
  runRefreshWorker,
  scrubGitRepositoryEnv,
  tryAcquireRefreshLock,
  type CheckoutStatePaths,
  type BrokenVectorIndex,
  type CompatibilityVerdict,
  type NotifyAction,
  type RefreshPassResult,
  type RefreshWorkerDeps,
  type RefreshWorkerOptions,
} from "../src/git/post-checkout-hook.js";
import { runHookCli } from "../src/adapters/hooks-cli.js";

const GIT_ENV = {
  ...scrubGitRepositoryEnv(process.env),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
} as NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf-8" });
}

function writeRepositoryConfig(commonDir: string, config: Record<string, unknown> = {}): void {
  fs.mkdirSync(path.join(commonDir, "codebase-index"), { recursive: true });
  fs.writeFileSync(path.join(commonDir, "codebase-index", "config.json"), JSON.stringify(config));
}

function createRepository(root: string): string {
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  return fs.realpathSync(root);
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf-8" });
  return Number(child.stdout);
}

describe("post-checkout hook", () => {
  let tempDir: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "post-checkout-hook-")));
    previousHome = process.env.HOME;
    process.env.HOME = path.join(tempDir, "home");
    resetRepositoryRoutesForTests();
  });

  afterEach(() => {
    process.env.HOME = previousHome;
    resetRepositoryRoutesForTests();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("skip rules", () => {
    it("runs only for branch checkouts", () => {
      expect(getPostCheckoutSkipReason(["a", "b", "1"], {}, "linux")).toBeNull();
      expect(getPostCheckoutSkipReason(["a", "b", "0"], {}, "linux")).toBe("file checkout");
      expect(getPostCheckoutSkipReason([], {}, "linux")).toBe("file checkout");
    });

    it("honours OCBI_PREWARM=0 and skips rebases", () => {
      expect(getPostCheckoutSkipReason(["a", "b", "1"], { OCBI_PREWARM: "0" }, "darwin")).toBe("disabled by OCBI_PREWARM=0");
      expect(getPostCheckoutSkipReason(["a", "b", "1"], { OCBI_PREWARM: "1" }, "darwin")).toBeNull();
      expect(getPostCheckoutSkipReason(["a", "b", "1"], { GIT_REFLOG_ACTION: "rebase (pick)" }, "darwin")).toBe("rebase");
      expect(getPostCheckoutSkipReason(["a", "b", "1"], { GIT_REFLOG_ACTION: "checkout" }, "darwin")).toBeNull();
    });

    it("reports Windows as unsupported and still exits 0", async () => {
      const errors: string[] = [];
      const code = await runHookCli(["post-checkout", "a", "b", "1"], tempDir, { platform: "win32", printStderr: (text) => errors.push(text) });
      expect(code).toBe(0);
      expect(errors.join("\n")).toContain("Windows is not supported");
    });
  });

  it("scrubs the variables that pin git to one repository view", () => {
    const scrubbed = scrubGitRepositoryEnv({
      GIT_DIR: "/x/.git",
      GIT_WORK_TREE: "/x",
      GIT_INDEX_FILE: "/x/.git/index",
      GIT_COMMON_DIR: "/x/.git",
      GIT_PREFIX: "sub/",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.bare",
      GIT_CONFIG_VALUE_0: "true",
      GIT_AUTHOR_NAME: "kept",
      GIT_CONFIG_GLOBAL: "/kept/gitconfig",
      PATH: "/bin",
    });
    expect(scrubbed).toEqual({ GIT_AUTHOR_NAME: "kept", GIT_CONFIG_GLOBAL: "/kept/gitconfig", PATH: "/bin" });
  });

  it("keys state by the checkout's full path, so equal directory names do not collide", () => {
    const first = getCheckoutStatePaths("/repo/.git", "/one/feature");
    const second = getCheckoutStatePaths("/repo/.git", "/two/feature");
    expect(first.key).toMatch(/^feature-[0-9a-f]{12}$/);
    expect(first.lock).not.toBe(second.lock);
    expect(first.log).not.toBe(second.log);
    expect(path.dirname(first.lock)).toBe(path.join("/repo/.git", "codebase-index", "logs", "post-checkout"));
  });

  it("does nothing and writes nothing without a repository config", () => {
    const repo = createRepository(path.join(tempDir, "plain"));
    const outcome = runPostCheckoutHook(["a", "b", "1"], repo, "codex", {}, {
      env: {},
      spawnWorker: () => { throw new Error("must not spawn"); },
    });
    expect(outcome).toEqual({ kind: "skipped", reason: "no repository config" });
    expect(fs.existsSync(path.join(repo, ".git", "codebase-index"))).toBe(false);
  });

  it("does nothing when the merged config uses the global scope", () => {
    const repo = createRepository(path.join(tempDir, "global-scope"));
    writeRepositoryConfig(path.join(repo, ".git"), { scope: "global" });
    const outcome = runPostCheckoutHook(["a", "b", "1"], repo, "codex", {}, {
      env: {},
      spawnWorker: () => { throw new Error("must not spawn"); },
    });
    expect(outcome.kind).toBe("skipped");
    const { log } = getCheckoutStatePaths(path.join(repo, ".git"), repo);
    expect(fs.readFileSync(log, "utf-8")).toContain("skipped: scope global does not use the repository store");
  });

  it("resolves the checkout it runs in, whatever GIT_DIR the hook inherited", () => {
    const repo = createRepository(path.join(tempDir, "main"));
    writeRepositoryConfig(path.join(repo, ".git"));
    const worktree = path.join(tempDir, "wt", "feature");
    git(repo, "worktree", "add", "-q", "-b", "feature", worktree);
    const other = createRepository(path.join(tempDir, "other"));

    const previous = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = path.join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try {
      const resolution = resolvePostCheckoutTarget(worktree, "codex");
      expect(resolution.kind).toBe("target");
      if (resolution.kind !== "target") return;
      expect(resolution.target.checkoutRoot).toBe(fs.realpathSync(worktree));
      expect(resolution.target.commonDir).toBe(path.join(repo, ".git"));
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  describe("refresh lock", () => {
    const owner = (pid: number, released = false) =>
      JSON.stringify({ pid, hostname: os.hostname(), startedAt: "2020-01-01T00:00:00Z", released });
    let lock: string;
    const generations = () => fs.readdirSync(path.dirname(lock)).filter((name) => /^x\.lock\.\d+$/.test(name)).sort();

    beforeEach(() => {
      lock = path.join(tempDir, "state", "x.lock");
      fs.mkdirSync(path.dirname(lock), { recursive: true });
    });

    it("recovers a lock whose owner is gone and keeps one whose owner runs", () => {
      fs.writeFileSync(`${lock}.1`, owner(deadPid()));
      expect(isRefreshLockHeld(lock)).toBe(false);
      expect(tryAcquireRefreshLock(lock, process.pid)).toBe(true);
      expect(readRefreshLockOwner(lock)?.pid).toBe(process.pid);
      expect(generations()).toEqual(["x.lock.2"]);
      expect(tryAcquireRefreshLock(lock, process.ppid)).toBe(false);
      releaseRefreshLock(lock, process.ppid);
      expect(isRefreshLockHeld(lock)).toBe(true);
      releaseRefreshLock(lock, process.pid);
      expect(isRefreshLockHeld(lock)).toBe(false);
      expect(tryAcquireRefreshLock(lock, process.ppid)).toBe(true);
      expect(generations()).toEqual(["x.lock.3"]);
    });

    it("lets only one of three contenders that saw the same dead holder take the lock", () => {
      fs.writeFileSync(`${lock}.1`, owner(deadPid()));
      const winners: number[] = [];
      const [first, second, third] = [process.pid, process.ppid, 1];
      const acquired = tryAcquireRefreshLock(lock, first, {
        beforeLink: () => {
          // Two more contenders run while the first sits between reading the dead holder and linking.
          for (const pid of [second, third]) {
            if (tryAcquireRefreshLock(lock, pid)) winners.push(pid);
          }
        },
      });
      if (acquired) winners.push(first);
      expect(winners).toEqual([second]);
      expect(readRefreshLockOwner(lock)?.pid).toBe(second);
    });

    it("gives up a generation recreated after later holders deleted it", () => {
      fs.writeFileSync(`${lock}.1`, owner(deadPid()));
      let delayed = true;
      const acquired = tryAcquireRefreshLock(lock, process.pid, {
        beforeLink: (generation) => {
          if (!delayed) return;
          delayed = false;
          expect(generation).toBe(2);
          // While the first contender stalls, one holder takes and releases generation 2 and the
          // next takes 3, deleting 1 and 2. The stalled contender then recreates 2.
          expect(tryAcquireRefreshLock(lock, process.ppid)).toBe(true);
          releaseRefreshLock(lock, process.ppid);
          expect(tryAcquireRefreshLock(lock, 1)).toBe(true);
          expect(generations()).toEqual(["x.lock.3"]);
        },
      });
      expect(acquired).toBe(false);
      expect(generations()).toEqual(["x.lock.3"]);
      expect(readRefreshLockOwner(lock)?.pid).toBe(1);
    });

    it.skipIf(process.getuid?.() === 0)("never displaces a live holder whose generation cannot be read", () => {
      fs.writeFileSync(`${lock}.1`, owner(process.ppid));
      fs.chmodSync(`${lock}.1`, 0o000);
      try {
        expect(isRefreshLockHeld(lock)).toBe(true);
        expect(tryAcquireRefreshLock(lock, process.pid)).toBe(false);
        expect(generations()).toEqual(["x.lock.1"]);
      } finally {
        fs.chmodSync(`${lock}.1`, 0o644);
      }
    });

    it("treats a generation whose content does not parse as free", () => {
      fs.writeFileSync(`${lock}.4`, "");
      expect(tryAcquireRefreshLock(lock, process.pid)).toBe(true);
      expect(generations()).toEqual(["x.lock.5"]);
    });
  });

  describe("queueing", () => {
    function setUpRepository(): { repo: string; commonDir: string } {
      const repo = createRepository(path.join(tempDir, "queue"));
      const commonDir = path.join(repo, ".git");
      writeRepositoryConfig(commonDir);
      return { repo, commonDir };
    }

    it("runs one refresh per checkout and queues exactly one more pass", async () => {
      const { repo, commonDir } = setUpRepository();
      const releases: Array<() => void> = [];
      let passes = 0;
      let worker: Promise<number> | null = null;
      const runPass = (): Promise<RefreshPassResult> => {
        passes += 1;
        return new Promise((resolve) => releases.push(() => resolve({ exitCode: 0, busy: false })));
      };
      const spawnWorker = (options: RefreshWorkerOptions): number => {
        worker = runRefreshWorker(options, { env: { OCBI_STALE_CHECK: "0", OCBI_COMPAT_CHECK: "0", OCBI_INTEGRITY_CHECK: "0" }, runPass });
        return process.pid;
      };
      const hook = () => runPostCheckoutHook(["a", "b", "1"], repo, "codex", {}, { env: {}, spawnWorker });

      expect(hook().kind).toBe("started");
      await vi.waitFor(() => expect(passes).toBe(1));
      expect(hook().kind).toBe("queued");
      expect(hook().kind).toBe("queued");
      releases.shift()?.();
      await vi.waitFor(() => expect(passes).toBe(2));
      releases.shift()?.();
      expect(await worker).toBe(2);

      const paths = getCheckoutStatePaths(commonDir, repo);
      expect(isRefreshLockHeld(paths.lock)).toBe(false);
      expect(fs.existsSync(paths.again)).toBe(false);
      expect(fs.readFileSync(paths.log, "utf-8").match(/^== exit 0 /gm)).toHaveLength(2);
    });

    it("lets two checkouts with the same directory name refresh at once", () => {
      const repo = createRepository(path.join(tempDir, "main"));
      writeRepositoryConfig(path.join(repo, ".git"));
      const first = path.join(tempDir, "a", "feature");
      const second = path.join(tempDir, "b", "feature");
      git(repo, "worktree", "add", "-q", "-b", "one", first);
      git(repo, "worktree", "add", "-q", "-b", "two", second);
      const spawned: string[] = [];
      const spawnWorker = (options: RefreshWorkerOptions): number => { spawned.push(options.checkoutRoot); return process.pid; };
      expect(runPostCheckoutHook(["a", "b", "1"], first, "codex", {}, { env: {}, spawnWorker }).kind).toBe("started");
      expect(runPostCheckoutHook(["a", "b", "1"], second, "codex", {}, { env: {}, spawnWorker }).kind).toBe("started");
      expect(spawned).toEqual([fs.realpathSync(first), fs.realpathSync(second)]);
    });

    it("releases the lock when the worker fails to start", () => {
      const { repo, commonDir } = setUpRepository();
      const outcome = runPostCheckoutHook(["a", "b", "1"], repo, "codex", {}, {
        env: {},
        spawnWorker: () => { throw new Error("spawn EACCES"); },
      });
      expect(outcome).toEqual({ kind: "skipped", reason: "worker failed to start: spawn EACCES" });
      expect(isRefreshLockHeld(getCheckoutStatePaths(commonDir, repo).lock)).toBe(false);
    });

    it("does no pass when nothing is queued, and leaves a live worker's lock alone", async () => {
      const { repo, commonDir } = setUpRepository();
      const paths = getCheckoutStatePaths(commonDir, repo);
      const runPass = (): RefreshPassResult => { throw new Error("must not run"); };
      expect(await runRefreshWorker({ checkoutRoot: repo, commonDir, host: "codex" }, { env: {}, runPass })).toBe(0);
      expect(isRefreshLockHeld(paths.lock)).toBe(false);

      expect(tryAcquireRefreshLock(paths.lock, process.pid)).toBe(true);
      fs.writeFileSync(paths.again, "");
      expect(await runRefreshWorker({ checkoutRoot: repo, commonDir, host: "codex" }, { env: {}, runPass, pid: deadPid() })).toBe(0);
      expect(fs.existsSync(paths.again)).toBe(true);
      expect(readRefreshLockOwner(paths.lock)?.pid).toBe(process.pid);
    });

    it("queues before checking the lock, so a finishing worker picks the request up", async () => {
      const { repo, commonDir } = setUpRepository();
      const paths = getCheckoutStatePaths(commonDir, repo);
      let passes = 0;
      let queued: ReturnType<typeof runPostCheckoutHook> | null = null;
      fs.mkdirSync(paths.stateDir, { recursive: true });
      fs.writeFileSync(paths.again, "");
      expect(await runRefreshWorker({ checkoutRoot: repo, commonDir, host: "codex" }, {
        env: { OCBI_STALE_CHECK: "0", OCBI_COMPAT_CHECK: "0", OCBI_INTEGRITY_CHECK: "0" },
        runPass: () => {
          passes += 1;
          if (passes === 1) queued = runPostCheckoutHook(["a", "b", "1"], repo, "codex", {}, { env: {}, spawnWorker: () => { throw new Error("must not spawn"); } });
          return { exitCode: 0, busy: false };
        },
      })).toBe(2);
      expect(queued).toMatchObject({ kind: "queued" });
      expect(isRefreshLockHeld(paths.lock)).toBe(false);
    });

    it("logs a busy store and does not retry", async () => {
      const { repo, commonDir } = setUpRepository();
      const paths = getCheckoutStatePaths(commonDir, repo);
      fs.mkdirSync(paths.stateDir, { recursive: true });
      fs.writeFileSync(paths.again, "");
      const passes = await runRefreshWorker({ checkoutRoot: repo, commonDir, host: "codex" }, {
        env: { OCBI_STALE_CHECK: "0", OCBI_COMPAT_CHECK: "0", OCBI_INTEGRITY_CHECK: "0" },
        runPass: () => ({ exitCode: 1, busy: true }),
      });
      expect(passes).toBe(1);
      expect(fs.readFileSync(paths.log, "utf-8")).toMatch(/^== busy: another index operation holds the store/m);
      expect(isRefreshLockHeld(paths.lock)).toBe(false);
    });
  });

  describe("stale check", () => {
    it("quotes the cleanup command so a shell gets the exact arguments", async () => {
      const repo = createRepository(path.join(tempDir, "it's quoted"));
      const commonDir = path.join(repo, ".git");
      writeRepositoryConfig(commonDir);
      const paths = getCheckoutStatePaths(commonDir, repo);
      fs.mkdirSync(paths.stateDir, { recursive: true });
      fs.writeFileSync(paths.again, "");
      const entryScript = path.join(tempDir, "pkg dir", "it's", "cbi.js");
      const actions: NotifyAction[] = [];
      await runRefreshWorker({ checkoutRoot: repo, commonDir, host: "codex", staleNotify: "notifier" }, {
        env: {},
        entryScript,
        runPass: () => ({ exitCode: 0, busy: false }),
        countPrunable: () => 15,
        checkCompatibility: () => ({ compatible: true }),
        checkIntegrity: () => ({ broken: null }),
        notify: (_command, _title, _message, action) => { if (action) actions.push(action); },
      });
      expect(actions[0]?.label).toBe("Prune");
      const command = actions[0]?.command ?? "";
      const words = execFileSync("sh", ["-c", `set -- ${command}; printf '%s\\n' "$@"`], { encoding: "utf-8" }).split("\n").slice(0, -1);
      expect(words).toEqual([process.execPath, entryScript, "prune", "--apply", "--host", "codex", "--project", repo]);
    });

    it("counts prunable catalogs once a day and notifies from the threshold", async () => {
      const repo = createRepository(path.join(tempDir, "stale"));
      const commonDir = path.join(repo, ".git");
      writeRepositoryConfig(commonDir);
      const notifications: string[][] = [];
      let counts = 0;
      const { again, stateDir } = getCheckoutStatePaths(commonDir, repo);
      fs.mkdirSync(stateDir, { recursive: true });
      const run = (env: Record<string, string>, now: number) => (fs.writeFileSync(again, ""), runRefreshWorker(
        { checkoutRoot: repo, commonDir, host: "codex", staleNotify: "notifier" },
        {
          env,
          runPass: () => ({ exitCode: 0, busy: false }),
          countPrunable: () => { counts += 1; return 20; },
          checkCompatibility: () => ({ compatible: true }),
          checkIntegrity: () => ({ broken: null }),
          notify: (command, title, message, action) => { notifications.push([command, title, message, action?.label ?? "", action?.command ?? ""]); },
          now: () => now,
        },
      ));

      await run({ OCBI_STALE_CHECK: "0", OCBI_COMPAT_CHECK: "0", OCBI_INTEGRITY_CHECK: "0" }, Date.now());
      expect(counts).toBe(0);
      await run({}, Date.now());
      expect(counts).toBe(1);
      expect(notifications).toHaveLength(1);
      expect(notifications[0][0]).toBe("notifier");
      expect(notifications[0][1]).toBe("Worth a cleanup: stale");
      expect(notifications[0][2]).toBe("20 catalogs of deleted branches or worktrees.");
      expect(notifications[0][3]).toBe("Prune");
      expect(notifications[0][4]).toContain(`${process.execPath} `);
      expect(notifications[0][4]).toContain(" prune --apply --host codex --project");
      await run({}, Date.now());
      expect(counts).toBe(1);
      await run({ OCBI_STALE_THRESHOLD: "50" }, Date.now() + 25 * 60 * 60 * 1000);
      expect(counts).toBe(2);
      expect(notifications).toHaveLength(1);
      const log = fs.readFileSync(getCheckoutStatePaths(commonDir, repo).log, "utf-8");
      expect(log).toMatch(/^== stale check: 20 catalogs of deleted branches or worktrees; remove them with: \S+ \S+ prune --apply/m);
    });
  });

  describe("compatibility check", () => {
    interface Notification { command: string; title: string; message: string; action?: NotifyAction }

    function setup(name: string): { repo: string; commonDir: string; paths: CheckoutStatePaths } {
      const repo = createRepository(path.join(tempDir, name));
      const commonDir = path.join(repo, ".git");
      writeRepositoryConfig(commonDir);
      const paths = getCheckoutStatePaths(commonDir, repo);
      fs.mkdirSync(paths.stateDir, { recursive: true });
      return { repo, commonDir, paths };
    }

    function runWorker(
      repo: string,
      commonDir: string,
      deps: Partial<RefreshWorkerDeps> & { staleNotify?: string } = {},
    ): { notifications: Notification[]; passes: Promise<number>; calls: { index: number; force: number } } {
      const { again } = getCheckoutStatePaths(commonDir, repo);
      fs.writeFileSync(again, "");
      const notifications: Notification[] = [];
      const calls = { index: 0, force: 0 };
      const { staleNotify = "notifier", ...rest } = deps;
      const passes = runRefreshWorker({ checkoutRoot: repo, commonDir, host: "codex", staleNotify: staleNotify || undefined }, {
        env: {},
        entryScript: path.join(tempDir, "pkg", "cbi.js"),
        runPass: () => { calls.index += 1; return { exitCode: 0, busy: false }; },
        countPrunable: () => 0,
        checkIntegrity: () => ({ broken: null }),
        findExecutable: () => null,
        notify: (command, title, message, action) => { notifications.push({ command, title, message, action }); },
        ...rest,
      });
      return { notifications, passes, calls };
    }

    const MISMATCH = 'Model mismatch: index was built with "model-a", but current model is "model-b". Embeddings are incompatible. Run index_codebase with force=true to rebuild.';

    it("logs a compatible verdict and does not notify", async () => {
      const { repo, commonDir, paths } = setup("compatible");
      const { notifications, passes, calls } = runWorker(repo, commonDir, { checkCompatibility: () => ({ compatible: true }) });
      expect(await passes).toBe(1);
      expect(calls.index).toBe(1);
      expect(notifications).toEqual([]);
      expect(fs.readFileSync(paths.log, "utf-8")).toMatch(/^== compatibility check: compatible$/m);
      expect(fs.readFileSync(path.join(paths.stateDir, "compat-check.stamp"), "utf-8")).toMatch(/ compatible\n$/);
      expect(fs.readFileSync(path.join(paths.stateDir, "stale-check.stamp"), "utf-8")).toMatch(/ 0\n$/);
      expect(isRefreshLockHeld(path.join(paths.stateDir, "daily-check.lock"))).toBe(false);
    });

    it("offers ocbi-rebuild for an incompatible store, skips the stale count and never rebuilds", async () => {
      const { repo, commonDir, paths } = setup("incompat");
      const rebuild = path.join(tempDir, "bin dir", "ocbi-rebuild");
      let counted = 0;
      const { notifications, passes, calls } = runWorker(repo, commonDir, {
        checkCompatibility: () => ({ compatible: false, reason: MISMATCH }),
        findExecutable: (name) => (name === "ocbi-rebuild" ? rebuild : null),
        countPrunable: () => { counted += 1; return 99; },
      });
      expect(await passes).toBe(1);
      expect(calls.index).toBe(1);
      expect(counted).toBe(0);
      expect(notifications).toHaveLength(1);
      const [notification] = notifications;
      expect(notification.command).toBe("notifier");
      expect(notification.title).toBe("Rebuild needed: incompat");
      expect(notification.message).toBe('Model mismatch: index was built with "model-a", but current model is "model-b". Embeddings are incompatible. A full rebuild re-embeds every file with the configured model.');
      expect(notification.action?.label).toBe("Rebuild");
      const words = execFileSync("sh", ["-c", `set -- ${notification.action?.command ?? ""}; printf '%s\\n' "$@"`], { encoding: "utf-8" }).split("\n").slice(0, -1);
      expect(words).toEqual([rebuild, repo]);
      const log = fs.readFileSync(paths.log, "utf-8");
      expect(log).toMatch(/^== compatibility check: incompatible: Model mismatch: .*; rebuild with: /m);
      expect(log).not.toMatch(/stale check/);
    });

    it("prints the manual rebuild command when ocbi-rebuild is not on PATH", async () => {
      const { repo, commonDir } = setup("manual");
      const { notifications, passes } = runWorker(repo, commonDir, {
        checkCompatibility: () => ({ compatible: false, reason: "Dimension mismatch: 384D versus 768D." }),
      });
      await passes;
      expect(notifications).toHaveLength(1);
      expect(notifications[0].action).toBeUndefined();
      const [, command] = notifications[0].message.split(" Rebuild with: ");
      const words = execFileSync("sh", ["-c", `set -- ${command}; printf '%s\\n' "$@"`], { encoding: "utf-8" }).split("\n").slice(0, -1);
      expect(words).toEqual([process.execPath, path.join(tempDir, "pkg", "cbi.js"), "index", "--force", "--host", "codex", "--project", repo]);
    });

    it("only logs without a notifier, and logs a notifier that fails", async () => {
      const first = setup("no-notifier");
      const withoutNotifier = runWorker(first.repo, first.commonDir, {
        staleNotify: "",
        checkCompatibility: () => ({ compatible: false, reason: MISMATCH }),
      });
      await withoutNotifier.passes;
      expect(withoutNotifier.notifications).toEqual([]);
      expect(fs.readFileSync(first.paths.log, "utf-8")).toMatch(/^== compatibility check: incompatible: /m);

      const second = setup("missing-notifier");
      await runWorker(second.repo, second.commonDir, {
        staleNotify: path.join(tempDir, "no-such-notifier"),
        checkCompatibility: () => ({ compatible: false, reason: MISMATCH }),
        notify: undefined,
      }).passes;
      expect(fs.readFileSync(second.paths.log, "utf-8")).toMatch(/^== daily check: notifier failed: .*ENOENT/m);
    });

    it("retries after the next checkout when the verdict cannot be read, and skips a busy store", async () => {
      const { repo, commonDir, paths } = setup("retry");
      const stamp = path.join(paths.stateDir, "compat-check.stamp");
      let checks = 0;
      await runWorker(repo, commonDir, { checkCompatibility: () => { checks += 1; throw new Error("store unreadable"); } }).passes;
      expect(fs.existsSync(stamp)).toBe(false);
      expect(fs.readFileSync(paths.log, "utf-8")).toMatch(/^== compatibility check: could not read the store's status: store unreadable$/m);

      await runWorker(repo, commonDir, {
        runPass: () => ({ exitCode: 1, busy: true }),
        checkCompatibility: () => { checks += 1; return { compatible: true }; },
      }).passes;
      expect(checks).toBe(1);
      expect(fs.existsSync(stamp)).toBe(false);

      await runWorker(repo, commonDir, { checkCompatibility: () => { checks += 1; return { compatible: true }; } }).passes;
      expect(checks).toBe(2);
      expect(fs.existsSync(stamp)).toBe(true);
      await runWorker(repo, commonDir, { checkCompatibility: () => { checks += 1; return { compatible: true }; } }).passes;
      expect(checks).toBe(2);
    });
    it("keeps each check's day when the other fails, so a stale notice is not repeated", async () => {
      const { repo, commonDir } = setup("partial");
      let checks = 0;
      const prunes: string[] = [];
      for (let run = 0; run < 2; run += 1) {
        const { notifications, passes } = runWorker(repo, commonDir, {
          checkCompatibility: () => { checks += 1; throw new Error("store unreadable"); },
          countPrunable: () => 20,
        });
        await passes;
        prunes.push(...notifications.filter((n) => n.action?.label === "Prune").map((n) => n.title));
      }
      expect(checks).toBe(2);
      expect(prunes).toEqual(["Worth a cleanup: partial"]);
    });

    it("lets one worker of a repository check while another holds the daily claim", async () => {
      const { repo, commonDir, paths } = setup("claim");
      const linked = path.join(tempDir, "claim-linked");
      git(repo, "worktree", "add", "-q", "-b", "other", linked);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let checks = 0;
      const checkCompatibility = async (): Promise<CompatibilityVerdict> => {
        checks += 1;
        await gate;
        return { compatible: false, reason: MISMATCH };
      };
      const first = runWorker(repo, commonDir, { checkCompatibility });
      await vi.waitFor(() => expect(checks).toBe(1));
      const second = runWorker(linked, commonDir, { checkCompatibility });
      expect(await second.passes).toBe(1);
      release();
      expect(await first.passes).toBe(1);
      expect(checks).toBe(1);
      expect([...first.notifications, ...second.notifications].map((n) => n.title)).toEqual(["Rebuild needed: claim"]);
      expect(isRefreshLockHeld(path.join(paths.stateDir, "daily-check.lock"))).toBe(false);
    });

    it("hands a dead holder's daily claim to exactly one of two workers", async () => {
      const { repo, commonDir, paths } = setup("dead-claim");
      const linked = path.join(tempDir, "dead-claim-linked");
      git(repo, "worktree", "add", "-q", "-b", "other", linked);
      expect(tryAcquireRefreshLock(path.join(paths.stateDir, "daily-check.lock"), deadPid())).toBe(true);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let checks = 0;
      const checkCompatibility = async (): Promise<CompatibilityVerdict> => {
        checks += 1;
        await gate;
        return { compatible: false, reason: MISMATCH };
      };
      const first = runWorker(repo, commonDir, { checkCompatibility });
      const second = runWorker(linked, commonDir, { checkCompatibility });
      await vi.waitFor(() => expect(checks).toBe(1));
      release();
      await Promise.all([first.passes, second.passes]);
      expect(checks).toBe(1);
      expect([...first.notifications, ...second.notifications].map((n) => n.title)).toEqual(["Rebuild needed: dead-claim"]);
      // The worker took the claim through the generation lock: one generation past the dead one.
      expect(fs.existsSync(path.join(paths.stateDir, "daily-check.lock.2"))).toBe(true);
      expect(fs.existsSync(path.join(paths.stateDir, "daily-check.lock.1"))).toBe(false);
    });

    it("keeps a live daily claim whatever the clocks say, and recovers a dead or reused one under another hostname", async () => {
      const { repo, commonDir, paths } = setup("foreign-claim");
      const claim = path.join(paths.stateDir, "daily-check.lock");
      const generation = `${claim}.1`;
      let checks = 0;
      const checkCompatibility = (): CompatibilityVerdict => { checks += 1; return { compatible: true }; };
      const run = (now: number) => runWorker(repo, commonDir, { checkCompatibility, now: () => now }).passes;

      // A live holder, recorded under another hostname with a startedAt far in the future (a clock
      // that stepped back since), with the checking worker's clock days ahead: still held.
      expect(tryAcquireRefreshLock(claim, process.pid, { localOwners: true })).toBe(true);
      const owner = JSON.parse(fs.readFileSync(generation, "utf-8")) as Record<string, unknown>;
      expect(typeof owner.process).toBe("string");
      fs.writeFileSync(generation, `${JSON.stringify({ ...owner, hostname: "previous-hostname", startedAt: "2999-01-01T00:00:00.000Z" })}\n`);
      await run(Date.now() + 3 * 24 * 60 * 60 * 1000);
      expect(checks).toBe(0);

      // The same pid with another process start recorded: the pid was reused.
      fs.writeFileSync(generation, `${JSON.stringify({ ...owner, hostname: "previous-hostname", process: "lstart:some other process" })}\n`);
      await run(Date.now());
      expect(checks).toBe(1);

      fs.rmSync(path.join(paths.stateDir, "compat-check.stamp"));
      for (const name of fs.readdirSync(paths.stateDir)) {
        if (name.startsWith("daily-check.lock.")) fs.rmSync(path.join(paths.stateDir, name));
      }
      fs.writeFileSync(generation, `${JSON.stringify({ pid: deadPid(), hostname: "previous-hostname", startedAt: new Date().toISOString() })}\n`);
      await run(Date.now());
      expect(checks).toBe(2);
      expect(isRefreshLockHeld(claim)).toBe(false);
    });

    it("reads the same holder identity whatever TZ each worker runs with", async () => {
      const { repo, commonDir, paths } = setup("tz-claim");
      const claim = path.join(paths.stateDir, "daily-check.lock");
      vi.stubEnv("TZ", "America/Los_Angeles");
      expect(tryAcquireRefreshLock(claim, process.pid, { localOwners: true })).toBe(true);
      vi.stubEnv("TZ", "Asia/Tokyo");
      let checks = 0;
      const { notifications, passes } = runWorker(repo, commonDir, {
        checkCompatibility: () => { checks += 1; return { compatible: false, reason: MISMATCH }; },
      });
      await passes;
      vi.unstubAllEnvs();
      expect(checks).toBe(0);
      expect(notifications).toEqual([]);
      expect(isRefreshLockHeld(claim)).toBe(true);
      releaseRefreshLock(claim, process.pid);
    });

    it("does not offer a prune later that day while the store still needs a rebuild", async () => {
      const { repo, commonDir } = setup("still-incompat");
      const linked = path.join(tempDir, "still-incompat-linked");
      git(repo, "worktree", "add", "-q", "-b", "other", linked);
      let counted = 0;
      const deps = {
        checkCompatibility: (): CompatibilityVerdict => ({ compatible: false, reason: MISMATCH }),
        countPrunable: () => { counted += 1; return 99; },
      };
      const first = runWorker(repo, commonDir, deps);
      await first.passes;
      const second = runWorker(linked, commonDir, deps);
      await second.passes;
      expect(counted).toBe(0);
      expect([...first.notifications, ...second.notifications].map((n) => n.title)).toEqual(["Rebuild needed: still-incompat"]);
    });

    it("finds ocbi-rebuild through a relative PATH entry, resolved against the checkout", async () => {
      const { repo, commonDir } = setup("relative");
      const rebuild = path.join(repo, "bin", "ocbi-rebuild");
      fs.mkdirSync(path.dirname(rebuild));
      fs.writeFileSync(rebuild, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const { notifications, passes } = runWorker(repo, commonDir, {
        env: { PATH: `bin${path.delimiter}/nonexistent` },
        findExecutable: undefined,
        checkCompatibility: () => ({ compatible: false, reason: MISMATCH }),
      });
      await passes;
      expect(notifications[0]?.action).toEqual({ label: "Rebuild", command: `${rebuild} ${repo}` });
    });
  });

  describe("integrity check", () => {
    interface Notification { command: string; title: string; message: string; action?: NotifyAction }

    function setup(name: string): { repo: string; commonDir: string; paths: CheckoutStatePaths; entryScript: string } {
      const repo = createRepository(path.join(tempDir, name));
      const commonDir = path.join(repo, ".git");
      writeRepositoryConfig(commonDir);
      const paths = getCheckoutStatePaths(commonDir, repo);
      fs.mkdirSync(paths.stateDir, { recursive: true });
      return { repo, commonDir, paths, entryScript: path.join(tempDir, "pkg", "cbi.js") };
    }

    function runWorker(
      repo: string,
      commonDir: string,
      deps: Partial<RefreshWorkerDeps> = {},
    ): { notifications: Notification[]; passes: Promise<number>; calls: { index: number } } {
      fs.writeFileSync(getCheckoutStatePaths(commonDir, repo).again, "");
      const notifications: Notification[] = [];
      const calls = { index: 0 };
      const passes = runRefreshWorker({ checkoutRoot: repo, commonDir, host: "codex", staleNotify: "notifier" }, {
        env: {},
        entryScript: path.join(tempDir, "pkg", "cbi.js"),
        runPass: () => { calls.index += 1; return { exitCode: 0, busy: false }; },
        countPrunable: () => 0,
        checkCompatibility: () => ({ compatible: true }),
        checkIntegrity: () => ({ broken: null }),
        findExecutable: () => null,
        notify: (command, title, message, action) => { notifications.push({ command, title, message, action }); },
        ...deps,
      });
      return { notifications, passes, calls };
    }

    function brokenIndex(storePath: string, identity = "generation:g1:abc"): BrokenVectorIndex {
      return { storePath, artifact: "vectors", artifactPath: path.join(storePath, "vectors"), reason: "trailer-missing", identity };
    }

    it("logs a sound store and does not notify", async () => {
      const { repo, commonDir, paths } = setup("sound");
      const { notifications, passes } = runWorker(repo, commonDir);
      await passes;
      expect(notifications).toEqual([]);
      expect(fs.readFileSync(paths.log, "utf-8")).toMatch(/^== integrity check: sound$/m);
      expect(fs.readFileSync(path.join(paths.stateDir, "integrity-check.stamp"), "utf-8")).toMatch(/ sound\n$/);
    });

    it("offers the repair for a broken store once a day and never repairs", async () => {
      const { repo, commonDir, paths, entryScript } = setup("broken");
      const storePath = path.join(tempDir, "store");
      let checks = 0;
      const deps: Partial<RefreshWorkerDeps> = { checkIntegrity: () => { checks += 1; return { broken: brokenIndex(storePath) }; } };
      const first = runWorker(repo, commonDir, deps);
      await first.passes;
      expect(checks).toBe(1);
      expect(first.calls.index).toBe(1);
      expect(first.notifications).toHaveLength(1);
      const [notification] = first.notifications;
      expect(notification.title).toBe("Repair needed: broken");
      expect(notification.message).toContain(storePath);
      expect(notification.message).toContain("vectors: trailer-missing");
      expect(notification.action?.label).toBe("Repair");
      const words = execFileSync("sh", ["-c", `set -- ${notification.action?.command ?? ""}; printf '%s\\n' "$@"`], { encoding: "utf-8" }).split("\n").slice(0, -1);
      expect(words).toEqual([process.execPath, entryScript, "repair", "--host", "codex", "--project", repo]);
      const log = fs.readFileSync(paths.log, "utf-8");
      expect(log).toMatch(/^== integrity check: broken: vectors \S+ \(trailer-missing\) in \S+; repair with: \S+ \S+ repair --host codex --project /m);
      expect(log).not.toMatch(/repair --allow-partial|--force/);

      const sameDay = runWorker(repo, commonDir, deps);
      await sameDay.passes;
      expect(checks).toBe(1);
      expect(sameDay.notifications).toEqual([]);

      const nextDay = runWorker(repo, commonDir, { ...deps, now: () => Date.now() + 25 * 60 * 60 * 1000 });
      await nextDay.passes;
      expect(checks).toBe(2);
      expect(nextDay.notifications.map((entry) => entry.title)).toEqual(["Repair needed: broken"]);
    });

    it("retries after the next checkout when the vector index could not be checked", async () => {
      const { repo, commonDir, paths } = setup("unknown");
      let checks = 0;
      await runWorker(repo, commonDir, { checkIntegrity: () => { checks += 1; return null; } }).passes;
      await runWorker(repo, commonDir, { checkIntegrity: () => { checks += 1; throw new Error("no status"); } }).passes;
      expect(checks).toBe(2);
      expect(fs.existsSync(path.join(paths.stateDir, "integrity-check.stamp"))).toBe(false);
      const log = fs.readFileSync(paths.log, "utf-8");
      expect(log).toMatch(/^== integrity check: unknown/m);
      expect(log).toMatch(/^== integrity check: could not read the store's status: no status$/m);
      await runWorker(repo, commonDir, { checkIntegrity: () => { checks += 1; return { broken: null }; } }).passes;
      await runWorker(repo, commonDir, { checkIntegrity: () => { checks += 1; return { broken: null }; } }).passes;
      expect(checks).toBe(3);
    });

    it("skips the check with OCBI_INTEGRITY_CHECK=0 and for a store that needs a rebuild", async () => {
      const disabled = setup("disabled");
      const incompatible = setup("incompatible");
      let checks = 0;
      const checkIntegrity = (): null => { checks += 1; return null; };
      await runWorker(disabled.repo, disabled.commonDir, { checkIntegrity, env: { OCBI_INTEGRITY_CHECK: "0" } }).passes;
      await runWorker(incompatible.repo, incompatible.commonDir, {
        checkIntegrity,
        checkCompatibility: () => ({ compatible: false, reason: "Model mismatch." }),
      }).passes;
      expect(checks).toBe(0);
      expect(fs.readFileSync(incompatible.paths.log, "utf-8")).not.toMatch(/integrity check/);
    });

    it("does not refresh while the store's publication is known broken, and still runs the daily check", async () => {
      const { repo, commonDir, paths } = setup("hammer");
      const storePath = path.join(tempDir, "store");
      let known: BrokenVectorIndex | null = brokenIndex(storePath);
      let checks = 0;
      const deps: Partial<RefreshWorkerDeps> = {
        readKnownBroken: () => known,
        checkIntegrity: () => { checks += 1; return { broken: known }; },
      };
      const first = runWorker(repo, commonDir, deps);
      expect(await first.passes).toBe(0);
      expect(first.calls.index).toBe(0);
      expect(checks).toBe(1);
      expect(first.notifications.map((entry) => entry.action?.label)).toEqual(["Repair"]);
      expect(isRefreshLockHeld(paths.lock)).toBe(false);

      const second = runWorker(repo, commonDir, deps);
      expect(await second.passes).toBe(0);
      expect(second.calls.index).toBe(0);
      expect(second.notifications).toEqual([]);
      const skipped = fs.readFileSync(paths.log, "utf-8").split("\n").filter((line) => line.startsWith("== skipped "));
      expect(skipped).toHaveLength(2);
      expect(skipped[0]).toContain("publication generation:g1:abc");
      expect(skipped[0]).toMatch(/repair with: \S+ \S+ repair --host codex --project /);

      known = null;
      const repaired = runWorker(repo, commonDir, deps);
      expect(await repaired.passes).toBe(1);
      expect(repaired.calls.index).toBe(1);
    });

    it("reads the broken publication from the record next to the store until the publication changes", async () => {
      const { repo, commonDir, paths } = setup("recorded");
      const indexPath = resolveProjectIndexPath(repo, "project", "codex");
      const storePath = path.join(indexPath, "vectors");
      fs.mkdirSync(indexPath, { recursive: true });
      fs.writeFileSync(storePath, "interrupted save");
      fs.writeFileSync(`${storePath}.meta.json`, "{}");
      recordVectorIntegrityFailure(storePath, inspectVectorPublication(storePath), {
        artifact: "vectors",
        reason: "trailer-missing",
        path: storePath,
        detail: "no trailer",
      });
      // Another process found the failure: this one knows it only from the record.
      resetKnownVectorIntegrityFailuresForTests();
      const env = { OCBI_STALE_CHECK: "0", OCBI_COMPAT_CHECK: "0", OCBI_INTEGRITY_CHECK: "0" };

      const broken = runWorker(repo, commonDir, { env });
      expect(await broken.passes).toBe(0);
      expect(broken.calls.index).toBe(0);
      expect(fs.readFileSync(paths.log, "utf-8")).toContain(`vectors ${storePath} (trailer-missing)`);

      fs.writeFileSync(storePath, "a different, longer publication");
      const replaced = runWorker(repo, commonDir, { env });
      expect(await replaced.passes).toBe(1);
      expect(replaced.calls.index).toBe(1);
    });

    it("does not hold a structural index back for a vector record left from hybrid mode", async () => {
      const { repo, commonDir, paths } = setup("structural");
      // The store and record of the test above, in a repository now configured for a structural index.
      writeRepositoryConfig(commonDir, { indexing: { mode: "structural" } });
      const indexPath = resolveProjectIndexPath(repo, "project", "codex");
      const storePath = path.join(indexPath, "vectors");
      fs.mkdirSync(indexPath, { recursive: true });
      fs.writeFileSync(storePath, "interrupted save");
      fs.writeFileSync(`${storePath}.meta.json`, "{}");
      recordVectorIntegrityFailure(storePath, inspectVectorPublication(storePath), {
        artifact: "vectors",
        reason: "trailer-missing",
        path: storePath,
        detail: "no trailer",
      });
      resetKnownVectorIntegrityFailuresForTests();
      const env = { OCBI_STALE_CHECK: "0", OCBI_COMPAT_CHECK: "0", OCBI_INTEGRITY_CHECK: "0" };

      // A structural refresh neither reads nor writes the vector index.
      const structural = runWorker(repo, commonDir, { env });
      expect(await structural.passes).toBe(1);
      expect(structural.calls.index).toBe(1);
      expect(fs.readFileSync(paths.log, "utf-8")).not.toContain("== skipped ");
    });

    it("keeps a busy store's pass and does not record it as broken", async () => {
      const { repo, commonDir, paths } = setup("busy");
      const { passes, notifications } = runWorker(repo, commonDir, { runPass: () => ({ exitCode: 1, busy: true }) });
      expect(await passes).toBe(1);
      expect(notifications).toEqual([]);
      const log = fs.readFileSync(paths.log, "utf-8");
      expect(log).toMatch(/^== busy: another index operation holds the store/m);
      expect(log).not.toMatch(/^== skipped /m);
    });
  });
});
