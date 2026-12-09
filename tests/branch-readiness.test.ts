import type { Database } from "../src/native/index.js";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { hashContent } from "../src/native/index.js";
import { formatStatus } from "../src/tools/utils.js";

describe("branch readiness diagnostics", () => {
  let root: string;
  let indexer: Indexer;
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const config = (scope: "project" | "global" = "project", mode: "hybrid" | "structural" = "hybrid") => parseConfig({
    scope,
    embeddingProvider: "custom",
    customProvider: { baseUrl: "http://127.0.0.1:1/v1", model: "readiness-test", dimensions: 8 },
    include: ["**/*.ts"],
    indexing: { mode, autoIndex: false, watchFiles: false, autoGc: false },
    search: { minScore: 0 },
  });
  const db = (): Database => (indexer as unknown as { database: Database }).database;
  const marker = (branch: string): string => `index.callGraphResolutionVersion.${hashContent(branch).slice(0, 24)}`;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "branch-readiness-"));
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "entry.ts"), "export function readinessTarget() {\n  const seed = 40;\n  const adjusted = seed + 2;\n  return adjusted;\n}\n");
    git("add", "src/entry.ts");
    git("commit", "-q", "-m", "fixture");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const input = (JSON.parse(String(init?.body)) as { input: string[] }).input;
      return new Response(JSON.stringify({
        data: input.map(() => ({ embedding: [1, 0, 0, 0, 0, 0, 0, 0] })),
        usage: { total_tokens: input.length },
      }));
    });
    indexer = new Indexer(root, config(), "opencode", { indexPath: path.join(root, "isolated-index") });
    const stats = await indexer.index();
    expect(stats.indexedChunks, JSON.stringify(stats)).toBeGreaterThan(0);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await indexer?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports actual branch coverage separately from globally stored chunks", async () => {
    const status = await indexer.getStatus();
    expect(status.indexed).toBe(true);
    expect(status.vectorCount).toBeGreaterThan(0);
    expect(status.branchReadiness).toMatchObject({ state: "ready", registeredCatalog: true });
    expect(status.branchReadiness?.activeCatalogChunkCount).toBeGreaterThan(0);
  });

  it("reports a missing branch without leaking other-branch evidence and recovers by normal indexing", async () => {
    const originalIds = db().getBranchChunkIds("main").sort();
    git("checkout", "-q", "-b", "missing");
    indexer.refreshBranchInfo();
    const status = await indexer.getStatus();
    expect(status.indexed).toBe(false);
    expect(status.vectorCount).toBeGreaterThan(0);
    expect(status.branchReadiness).toMatchObject({ state: "missing", activeCatalogChunkCount: 0 });
    const text = formatStatus(status);
    expect(text).toContain("Current branch: missing");
    expect(text).toContain("Indexed chunks (all branches):");
    expect(text).toContain("ocbi index");
    expect(await indexer.search("readinessTarget", 10, { definitionIntent: true })).toEqual([]);
    await indexer.index();
    expect((await indexer.getStatus()).branchReadiness?.state).toBe("ready");
    expect((await indexer.search("readinessTarget", 10, { definitionIntent: true })).length).toBeGreaterThan(0);
    expect(db().getBranchChunkIds("main").sort()).toEqual(originalIds);
  });

  it("identifies a completed empty catalog by metadata without manufacturing membership rows", async () => {
    db().clearBranch("main");
    db().clearBranchSymbols("main");
    expect(db().getMetadata(marker("main"))).not.toBeNull();
    const status = await indexer.getStatus();
    expect(status.branchReadiness).toMatchObject({ state: "empty", registeredCatalog: true, activeCatalogChunkCount: 0 });
    expect(status.indexed).toBe(false);
    expect(await indexer.search("readinessTarget", 10, { definitionIntent: true })).toEqual([]);
  });

  it("retains project legacy behavior when no branch catalogs or completion marker exist", async () => {
    db().clearBranch("main");
    db().clearBranchSymbols("main");
    db().deleteMetadata(marker("main"));
    const status = await indexer.getStatus();
    expect(status.branchReadiness?.state).toBe("legacy");
    expect(status.indexed).toBe(true);
  });

  describe("branch lifecycle", () => {
    let reader: Indexer;

    afterEach(async () => {
      await reader?.close();
    });

    it.each(["hybrid", "structural"] as const)("reselects the checkout during direct %s initialization", async (mode) => {
      reader = new Indexer(root, config("project", mode), "opencode", { indexPath: path.join(root, "lifecycle-index") });
      expect(reader.getCurrentBranch()).toBe("main");
      expect(reader.getBaseBranch()).toBe("main");

      git("checkout", "-q", "-b", "changed-checkout");
      await reader.initialize();
      expect(reader.getCurrentBranch()).toBe("changed-checkout");
      expect(reader.getBaseBranch()).toBe("main");
    });

    it("keeps the display override while refreshing a base-only ref change in the materialized checkout", async () => {
      const materialized = path.join(root, "materialized");
      git("clone", "-q", root, materialized);
      git("-C", materialized, "checkout", "-q", "-b", "materialized-checkout");
      reader = new Indexer(root, config(), "opencode", {
        materializedProjectRoot: materialized,
        branchName: "display-branch",
        indexPath: path.join(root, "lifecycle-index"),
      });
      expect(reader.getCurrentBranch()).toBe("display-branch");
      expect(reader.getBaseBranch()).toBe("main");

      git("-C", materialized, "branch", "-m", "main", "develop");
      await reader.initialize();
      expect(reader.getCurrentBranch()).toBe("display-branch");
      expect(reader.getBaseBranch()).toBe("develop");

      git("-C", materialized, "branch", "main");
      reader.refreshBranchInfo();
      expect(reader.getCurrentBranch()).toBe("display-branch");
      expect(reader.getBaseBranch()).toBe("main");
    });

    it.each(["hybrid", "structural"] as const)("keeps approved Git state despite ambient GIT_DIR in %s mode", async (mode) => {
      const unrelated = path.join(root, "unrelated");
      git("init", "-q", "-b", "master", unrelated);
      git("-C", unrelated, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "unrelated");
      git("-C", unrelated, "checkout", "-q", "-b", "unrelated-checkout");
      const commit = git("rev-parse", "HEAD");
      vi.stubEnv("GIT_DIR", path.join(unrelated, ".git"));
      try {
        const parsed = config("project", mode);
        const indexPath = path.join(root, "lifecycle-index");
        const standalone = new Indexer(root, parsed, "opencode", { indexPath });
        try {
          expect(standalone.getCurrentBranch()).toBe("main");
          expect(standalone.getBaseBranch()).toBe("main");
          await standalone.initialize();
          expect(standalone.getCurrentBranch()).toBe("main");
          expect(standalone.getBaseBranch()).toBe("main");
          standalone.refreshBranchInfo();
          expect(standalone.getCurrentBranch()).toBe("main");
          expect(standalone.getBaseBranch()).toBe("main");
        } finally {
          await standalone.close();
        }

        reader = new Indexer(root, parsed, "opencode", {
          indexPath,
          isolatedGit: { branch: "approved-checkout", baseBranch: "approved-base", commit },
        });
        const expectApprovedBranch = () => {
          expect(reader.getCurrentBranch()).toBe("approved-checkout");
          expect(reader.getBaseBranch()).toBe("approved-base");
        };
        expectApprovedBranch();
        await reader.initialize();
        expectApprovedBranch();
        reader.refreshBranchInfo();
        expectApprovedBranch();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("uses default/default outside a Git checkout even with a display override", async () => {
      reader = new Indexer(path.join(root, "src"), config(), "opencode", {
        indexPath: path.join(root, "lifecycle-index"),
        branchName: "display-branch",
      });
      expect(reader.getCurrentBranch()).toBe("default");
      expect(reader.getBaseBranch()).toBe("default");
      await reader.initialize();
      expect(reader.getCurrentBranch()).toBe("default");
      expect(reader.getBaseBranch()).toBe("default");
      reader.refreshBranchInfo();
      expect(reader.getCurrentBranch()).toBe("default");
      expect(reader.getBaseBranch()).toBe("default");
    });
  });

  it("refreshes a long-lived reader to the current checkout without claiming missing coverage", async () => {
    await indexer.getStatus();
    git("checkout", "-q", "-b", "changed-checkout");
    const status = await indexer.getStatus();
    expect(status.currentBranch).toBe("changed-checkout");
    expect(status.checkoutBranch).toBe("changed-checkout");
    expect(status.indexed).toBe(false);
    expect(status.branchReadiness?.state).toBe("missing");
    expect(formatStatus(status)).toContain("Current branch: changed-checkout");
  });

  it("degrades safely when branch catalog reads fail", async () => {
    vi.spyOn(db(), "getAllBranches").mockImplementation(() => { throw new Error("catalog unavailable"); });
    const status = await indexer.getStatus();
    expect(status.indexed).toBe(false);
    expect(status.branchReadiness).toBeUndefined();
    expect(status.warning).toBeTruthy();
  });

  it("does not interpret another project's global catalog as active coverage", async () => {
    await indexer.close();
    indexer = new Indexer(root, config("global"), "opencode", { indexPath: path.join(root, "global-isolated-index") });
    await indexer.index();
    git("checkout", "-q", "-b", "global-missing");
    indexer.refreshBranchInfo();
    const status = await indexer.getStatus();
    expect(status.branchReadiness?.state).toBe("missing");
    expect(status.indexed).toBe(false);
    expect(await indexer.search("readinessTarget", 10, { definitionIntent: true })).toEqual([]);
  });
});
