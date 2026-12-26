import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";

import { describe, expect, it } from "vitest";

import { IDENTITY_CATALOG } from "../src/identity-catalog.js";
import { getNativeBindingFilename, resolveNativeBindingPath } from "../src/native/binding.js";

interface PackageMetadata {
  name: string;
  bin: Record<string, string>;
  repository: { url: string };
  napi: { binaryName: string };
  engines: { node: string };
}

interface CodexManifestMetadata {
  author?: { url?: string };
  homepage: string;
  repository: string;
  license: string;
  interface: {
    websiteURL: string;
    privacyPolicyURL: string;
  };
}

interface ClaudeManifestMetadata {
  homepage: string;
  repository: string;
  author?: { url?: string };
}

interface ClaudeMarketplaceMetadata {
  owner: {
    url: string;
  };
}

interface PackageLockMetadata {
  name: string;
  packages: Record<string, { name?: string; bin?: Record<string, string>; engines?: { node: string } }>;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf-8")) as T;
}

function readText(filePath: string): string {
  return readFileSync(filePath, "utf-8");
}

function expectCodexContactAndPolicy(manifest: CodexManifestMetadata, repositoryUrl: string): void {
  expect(manifest.author).not.toHaveProperty("email");
  expect(manifest.license).toBe("MIT");
  expect(manifest.interface.privacyPolicyURL).toBe(`${repositoryUrl}/blob/main/SECURITY.md#data-privacy`);
  expect(manifest.interface).not.toHaveProperty("termsOfServiceURL");
}

function prepareMetadata(packageName: string, outputDir: string, repositoryUrl?: string): void {
  const args = [
    "--package-name",
    packageName,
    "--project-root",
    process.cwd(),
    "--output-dir",
    outputDir,
  ];
  if (repositoryUrl) {
    args.push("--repository-url", repositoryUrl);
  }

  execFileSync(process.execPath, [path.join(process.cwd(), "scripts", "prepare-package-metadata.mjs"), ...args]);
}

describe("Phase 1 product identity compatibility", () => {
  it("uses the canonical repository in public metadata while retaining migration history", () => {
    const canonicalRepository = IDENTITY_CATALOG.product.future.repository;
    const legacyRepository = "https://github.com/Helweg/opencode-codebase-index";
    const publicUrlFiles = [
      "package.json",
      "README.md",
      "SECURITY.md",
      "TROUBLESHOOTING.md",
      "CHANGELOG.md",
      ".claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json",
      ".codex-plugin/plugin.json",
    ];

    expect(IDENTITY_CATALOG.product.current.repository).toBe(canonicalRepository);
    for (const filePath of publicUrlFiles) {
      const contents = readText(filePath);
      expect(contents, filePath).toContain(canonicalRepository);
      expect(contents, filePath).not.toContain(legacyRepository);
    }

    const installation = readText("docs/installation.md");
    expect(installation).toContain("Helweg/open-codebase-index");
    expect(installation).not.toContain("Helweg/opencode-codebase-index");

    expect(readText("docs/rename-to-open-codebase-index.md")).toContain("Helweg/opencode-codebase-index");
  });

  it("uses canonical user-facing defaults for docs, tool banners, and benchmark scaffolding", () => {
    const docsAndArtifacts = {
      agentGuidance: readText("AGENTS.md"),
      architecture: readText("ARCHITECTURE.md"),
      contributing: readText("CONTRIBUTING.md"),
      troubleshooting: readText("TROUBLESHOOTING.md"),
      benchmarkRun: readText("benchmarks/run.ts"),
      benchmarkShell: readText("scripts/benchmark.sh"),
      nativeManifest: readText("native/Cargo.toml"),
      tsupConfig: readText("tsup.config.ts"),
    };

    expect(docsAndArtifacts.agentGuidance).toContain("AI Agent Guidelines for open-codebase-index");
    expect(docsAndArtifacts.agentGuidance).toContain("opencode-codebase-index@0.22.3");
    expect(docsAndArtifacts.agentGuidance).not.toContain("AI Agent Guidelines for opencode-codebase-index");

    expect(docsAndArtifacts.architecture).toContain("open-codebase-index");
    expect(docsAndArtifacts.architecture).not.toContain("opencode-codebase-index");

    expect(docsAndArtifacts.contributing).toContain("Contributing to open-codebase-index");
    expect(docsAndArtifacts.contributing).not.toContain("Contributing to opencode-codebase-index");
    expect(docsAndArtifacts.contributing).toContain("github.com/YOUR_USERNAME/open-codebase-index.git");

    expect(docsAndArtifacts.troubleshooting).toContain("open-codebase-index");
    expect(docsAndArtifacts.troubleshooting).not.toContain("opencode-codebase-index");

    expect(docsAndArtifacts.benchmarkRun).toContain("Synthetic benchmark for open-codebase-index");
    expect(docsAndArtifacts.benchmarkRun).not.toContain("Synthetic benchmark for opencode-codebase-index");

    expect(docsAndArtifacts.benchmarkShell).toContain("Token Usage Benchmark Script for open-codebase-index");
    expect(docsAndArtifacts.benchmarkShell).toContain('"plugin": ["open-codebase-index"]');
    expect(docsAndArtifacts.benchmarkShell).toContain("opencode-codebase-index remains a legacy alias");

    expect(docsAndArtifacts.nativeManifest).toContain("Native Rust core for open-codebase-index");
    expect(docsAndArtifacts.nativeManifest).not.toContain("Native Rust core for opencode-codebase-index");

    expect(docsAndArtifacts.tsupConfig).toContain("// open-codebase-index - Semantic codebase indexing and search");
    expect(docsAndArtifacts.tsupConfig).not.toContain("// opencode-codebase-index - Semantic codebase search for OpenCode");
  });

  it("keeps the checked-in legacy package and host manifests unchanged", () => {
    const current = IDENTITY_CATALOG.product.current;
    const packageJson = readJson<PackageMetadata>("package.json");
    const packageLock = readJson<PackageLockMetadata>("package-lock.json");
    const mcpManifest = readJson<{
      mcpServers: Record<string, { command: string; args: string[] }>;
    }>(".mcp.json");
    const claudeManifest = readJson<ClaudeManifestMetadata & {
      mcpServers: Record<string, { command: string; args: string[] }>;
    }>(".claude-plugin/plugin.json");
    const claudeMarketplace = readJson<{ owner: { url: string } }>(".claude-plugin/marketplace.json");
    const codexManifest = readJson<CodexManifestMetadata>(".codex-plugin/plugin.json");

    const expectedBin = { [current.mcpBinary]: "dist/cli.js", ocbi: "dist/cbi.js", cbi: "dist/cbi.js" };
    expect(packageJson.name).toBe(current.packageName);
    expect(packageJson.bin).toEqual(expectedBin);
    expect(packageJson.repository.url).toBe(current.repository);
    expect(packageLock.name).toBe(current.packageName);
    expect(packageJson.engines.node).toBe(">=22.22.0");
    expect(packageLock.packages[""]?.engines?.node).toBe(">=22.22.0");
    expect(packageLock.packages[""]?.name).toBe(current.packageName);
    expect(packageLock.packages[""]?.bin).toEqual(expectedBin);
    expect(packageJson.napi.binaryName).toBe(IDENTITY_CATALOG.native.binaryName);

    const codexMcpManifest = readJson<{
      mcpServers: Record<string, { command: string; args: string[] }>;
    }>(codexManifest.mcpServers);
    const expectedCodexArgs = ["-y", "--package", current.packageName, current.mcpBinary, "--host", "codex"];
    const expectedClaudeArgs = ["-y", "--package", current.packageName, current.mcpBinary, "--host", "claude"];

    expect(mcpManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedCodexArgs });
    expect(codexMcpManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedCodexArgs });
    expect(claudeManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedClaudeArgs });
    expect(claudeManifest.homepage).toBe(current.repository);
    expect(claudeManifest.repository).toBe(current.repository);
    expect(claudeManifest.author?.url).toBe(current.repository);
    expect(claudeManifest.author).not.toHaveProperty("email");
    expect(claudeMarketplace.owner.url).toBe(current.repository);
    expect(claudeMarketplace.owner).not.toHaveProperty("email");
    expect(codexManifest.homepage).toBe(current.repository);
    expect(codexManifest.repository).toBe(current.repository);
    expect(codexManifest.interface.websiteURL).toBe(current.repository);
    expect(codexManifest.author?.url).toBe(current.repository);
    expectCodexContactAndPolicy(codexManifest, current.repository);
  });

  it("stages current metadata with the legacy MCP binary and both human CLI aliases", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "codebase-index-current-metadata-"));
    try {
      prepareMetadata(IDENTITY_CATALOG.product.current.packageName, tempDir);
      const packageJson = readJson<PackageMetadata>(path.join(tempDir, "package.json"));
      const packageLock = readJson<PackageLockMetadata>(path.join(tempDir, "package-lock.json"));
      const checkedInPackageJson = readJson<PackageMetadata>("package.json");
      const checkedInPackageLock = readJson<PackageLockMetadata>("package-lock.json");
      const expectedBin = { [IDENTITY_CATALOG.product.current.mcpBinary]: "dist/cli.js", ocbi: "dist/cbi.js", cbi: "dist/cbi.js" };

      expect(packageJson.name).toBe(IDENTITY_CATALOG.product.current.packageName);
      expect(packageJson.engines.node).toBe(">=22.22.0");
      expect(packageLock.packages[""]?.engines?.node).toBe(">=22.22.0");
      expect(packageJson.bin).toEqual(expectedBin);
      expect(packageLock.name).toBe(IDENTITY_CATALOG.product.current.packageName);
      expect(packageLock.packages[""]?.bin).toEqual(expectedBin);

      expect(readText(path.join(tempDir, "package.json"))).toBe(readText("package.json"));
      expect(readText(path.join(tempDir, "package-lock.json"))).toBe(readText("package-lock.json"));
      expect(readText(path.join(tempDir, ".mcp.json"))).toBe(readText(".mcp.json"));
      for (const manifestPath of [".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".codex-plugin/plugin.json"]) {
        expect(readText(path.join(tempDir, manifestPath))).toBe(readText(manifestPath));
      }
      expect(packageJson).toEqual(checkedInPackageJson);
      expect(packageLock).toEqual(checkedInPackageLock);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("stages future metadata with both MCP binary aliases", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "codebase-index-future-metadata-"));
    try {
      prepareMetadata(IDENTITY_CATALOG.product.future.packageName, tempDir);
      const packageJson = readJson<PackageMetadata>(path.join(tempDir, "package.json"));
      const packageLock = readJson<PackageLockMetadata>(path.join(tempDir, "package-lock.json"));
      const stagedMcpManifest = readJson<{
        mcpServers: Record<string, { command: string; args: string[] }>;
      }>(path.join(tempDir, ".mcp.json"));
      const stagedClaudeManifest = readJson<ClaudeManifestMetadata & {
        mcpServers: Record<string, { command: string; args: string[] }>;
      }>(path.join(tempDir, ".claude-plugin", "plugin.json"));
      const stagedCodexManifest = readJson<CodexManifestMetadata>(
        path.join(tempDir, ".codex-plugin", "plugin.json"),
      );
      const stagedClaudeMarketplace = readJson<ClaudeMarketplaceMetadata>(
        path.join(tempDir, ".claude-plugin", "marketplace.json"),
      );
      const expectedBin = {
        [IDENTITY_CATALOG.product.future.mcpBinary]: "dist/cli.js",
        [IDENTITY_CATALOG.product.current.mcpBinary]: "dist/cli.js",
        ocbi: "dist/cbi.js",
        cbi: "dist/cbi.js",
      };
      expect(packageJson.engines.node).toBe(">=22.22.0");
      expect(packageLock.packages[""]?.engines?.node).toBe(">=22.22.0");
      const expectedMcpArgs = [
        "-y",
        "--package",
        IDENTITY_CATALOG.product.future.packageName,
        IDENTITY_CATALOG.product.future.mcpBinary,
        "--host",
        "codex",
      ];
      const expectedClaudeArgs = [
        "-y",
        "--package",
        IDENTITY_CATALOG.product.future.packageName,
        IDENTITY_CATALOG.product.future.mcpBinary,
        "--host",
        "claude",
      ];

      expect(packageJson.name).toBe(IDENTITY_CATALOG.product.future.packageName);
      expect(packageJson.bin).toEqual(expectedBin);
      expect(packageJson.repository.url).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(packageLock.name).toBe(IDENTITY_CATALOG.product.future.packageName);
      expect(packageLock.packages[""]?.name).toBe(IDENTITY_CATALOG.product.future.packageName);
      expect(packageLock.packages[""]?.bin).toEqual(expectedBin);
      expect(stagedMcpManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedMcpArgs });
      expect(stagedClaudeManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedClaudeArgs });
      expect(stagedClaudeManifest.homepage).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(stagedClaudeManifest.repository).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(stagedClaudeManifest.author?.url).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(stagedClaudeManifest.author).not.toHaveProperty("email");
      expect(stagedCodexManifest.homepage).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(stagedCodexManifest.repository).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(stagedCodexManifest.author?.url).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(stagedCodexManifest.interface.websiteURL).toBe(IDENTITY_CATALOG.product.current.repository);
      expectCodexContactAndPolicy(stagedCodexManifest, IDENTITY_CATALOG.product.current.repository);
      expect(stagedClaudeMarketplace.owner.url).toBe(IDENTITY_CATALOG.product.current.repository);
      expect(stagedClaudeMarketplace.owner).not.toHaveProperty("email");
      expect(existsSync(path.join(tempDir, ".opencode"))).toBe(false);
      expect(existsSync(path.join(tempDir, ".claude"))).toBe(false);
      expect(existsSync(path.join(tempDir, ".codebase-index"))).toBe(false);
      expect(existsSync(path.join(tempDir, "benchmarks", "results"))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not copy transient test directories from the repository root", () => {
    const transientDir = mkdtempSync(path.join(process.cwd(), "tmp-stage-race-"));
    const outputDir = mkdtempSync(path.join(os.tmpdir(), "codebase-index-stage-race-"));
    try {
      writeFileSync(path.join(transientDir, "fixture.txt"), "temporary fixture");
      prepareMetadata(IDENTITY_CATALOG.product.future.packageName, outputDir);
      expect(existsSync(path.join(outputDir, path.basename(transientDir)))).toBe(false);
    } finally {
      rmSync(transientDir, { recursive: true, force: true });
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("stages metadata with an explicit repository override", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "codebase-index-repo-override-metadata-"));
    const repositoryUrl = IDENTITY_CATALOG.product.current.repository;
    try {
      prepareMetadata(IDENTITY_CATALOG.product.future.packageName, tempDir, `${repositoryUrl}/`);
      const packageJson = readJson<PackageMetadata>(path.join(tempDir, "package.json"));
      const packageLock = readJson<PackageLockMetadata>(path.join(tempDir, "package-lock.json"));
      const stagedMcpManifest = readJson<{
        mcpServers: Record<string, { command: string; args: string[] }>;
      }>(path.join(tempDir, ".mcp.json"));
      const stagedClaudeManifest = readJson<ClaudeManifestMetadata & {
        mcpServers: Record<string, { command: string; args: string[] }>;
      }>(path.join(tempDir, ".claude-plugin", "plugin.json"));
      const stagedCodexManifest = readJson<CodexManifestMetadata>(
        path.join(tempDir, ".codex-plugin", "plugin.json"),
      );
      const stagedClaudeMarketplace = readJson<ClaudeMarketplaceMetadata>(
        path.join(tempDir, ".claude-plugin", "marketplace.json"),
      );

      expect(packageJson.name).toBe(IDENTITY_CATALOG.product.future.packageName);
      expect(packageJson.repository.url).toBe(repositoryUrl);
      expect(packageLock.name).toBe(IDENTITY_CATALOG.product.future.packageName);
      expect(packageJson.bin[IDENTITY_CATALOG.product.future.mcpBinary]).toBe("dist/cli.js");
      expect(packageJson.bin[IDENTITY_CATALOG.product.current.mcpBinary]).toBe("dist/cli.js");
      expect(stagedClaudeManifest.homepage).toBe(repositoryUrl);
      expect(stagedClaudeManifest.repository).toBe(repositoryUrl);
      expect(stagedClaudeManifest.author?.url).toBe(repositoryUrl);
      expect(stagedClaudeManifest.author).not.toHaveProperty("email");
      expect(stagedCodexManifest.homepage).toBe(repositoryUrl);
      expect(stagedCodexManifest.repository).toBe(repositoryUrl);
      expect(stagedCodexManifest.author?.url).toBe(repositoryUrl);
      expect(stagedCodexManifest.interface.websiteURL).toBe(repositoryUrl);
      expectCodexContactAndPolicy(stagedCodexManifest, repositoryUrl);
      expect(stagedClaudeMarketplace.owner.url).toBe(repositoryUrl);
      expect(stagedClaudeMarketplace.owner).not.toHaveProperty("email");
      expect(stagedMcpManifest.mcpServers["codebase-index"].args[2]).toBe(IDENTITY_CATALOG.product.future.packageName);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["missing-primary", "missing-alias", "mismatched-alias"])("rejects %s human CLI metadata before staging", (scenario) => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "codebase-index-invalid-bin-"));
    try {
      const packageJson = readJson<PackageMetadata>("package.json");
      if (scenario === "missing-primary") delete packageJson.bin.ocbi;
      else if (scenario === "missing-alias") delete packageJson.bin.cbi;
      else packageJson.bin.cbi = "dist/wrong.js";
      writeFileSync(path.join(tempDir, "package.json"), JSON.stringify(packageJson));
      writeFileSync(path.join(tempDir, "package-lock.json"), readText("package-lock.json"));
      const outputDir = path.join(tempDir, "staged");
      const result = spawnSync(process.execPath, [
        path.join(process.cwd(), "scripts", "prepare-package-metadata.mjs"),
        "--package-name", IDENTITY_CATALOG.product.current.packageName,
        "--project-root", tempDir,
        "--output-dir", outputDir,
      ], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(scenario === "missing-primary"
        ? "Missing ocbi binary entry"
        : "cbi binary alias must match ocbi");
      expect(existsSync(outputDir)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects package identities outside the catalog", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "codebase-index-invalid-metadata-"));
    try {
      expect(() => prepareMetadata("unknown-codebase-index", tempDir)).toThrow();
      expect(() =>
        prepareMetadata(
          IDENTITY_CATALOG.product.current.packageName,
          tempDir,
          "https://invalid.example.com/opencode-codebase-index",
        ),
      ).toThrow();
      expect(() => prepareMetadata(IDENTITY_CATALOG.product.current.packageName, tempDir, "not-a-url")).toThrow();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps native artifact names stable and independent of the package directory name", () => {
    expect(getNativeBindingFilename("darwin", "arm64")).toBe("codebase-index-native.darwin-arm64.node");
    expect(getNativeBindingFilename("darwin", "x64")).toBe("codebase-index-native.darwin-x64.node");
    expect(getNativeBindingFilename("linux", "x64")).toBe("codebase-index-native.linux-x64-gnu.node");
    expect(getNativeBindingFilename("linux", "arm64")).toBe("codebase-index-native.linux-arm64-gnu.node");
    expect(getNativeBindingFilename("win32", "x64")).toBe("codebase-index-native.win32-x64-msvc.node");
    expect(getNativeBindingFilename("win32", "arm64")).toBe("codebase-index-native.win32-arm64-msvc.node");

    for (const packageName of [
      IDENTITY_CATALOG.product.current.packageName,
      IDENTITY_CATALOG.product.future.packageName,
    ]) {
      const packageRoot = path.join("/packages", packageName);
      expect(resolveNativeBindingPath(packageRoot, "linux", "x64")).toBe(
        path.join(packageRoot, "native", "codebase-index-native.linux-x64-gnu.node"),
      );
    }
  });

  it("keeps every declared napi target buildable and resolvable", () => {
    // Maps each published Rust target to the platform/architecture pair that
    // `getNativeBindingFilename` resolves at runtime. Adding a target to the
    // manifests without extending this table fails the test below on purpose.
    const targetPlatforms: Record<string, [NodeJS.Platform, NodeJS.Architecture]> = {
      "aarch64-apple-darwin": ["darwin", "arm64"],
      "x86_64-apple-darwin": ["darwin", "x64"],
      "x86_64-unknown-linux-gnu": ["linux", "x64"],
      "aarch64-unknown-linux-gnu": ["linux", "arm64"],
      "x86_64-pc-windows-msvc": ["win32", "x64"],
      "aarch64-pc-windows-msvc": ["win32", "arm64"],
    };

    const rootManifest = JSON.parse(readFileSync("package.json", "utf-8")) as {
      scripts?: Record<string, string>;
      napi?: { targets?: string[] };
    };
    const nativeManifest = JSON.parse(readFileSync("native/package.json", "utf-8")) as {
      napi?: { targets?: string[] };
    };

    const declared = rootManifest.napi?.targets ?? [];
    expect(declared.length).toBeGreaterThan(0);

    // Both manifests and both build entry points must stay in step, otherwise a
    // target can be declared but never built, or built but never resolvable.
    expect(nativeManifest.napi?.targets).toEqual(declared);

    const buildAll = rootManifest.scripts?.["build:native:all"] ?? "";
    const workflow = readText(".github/workflows/build.yml");
    function buildJob(id: string): string {
      return workflow.split(new RegExp(`^  ${id}:\\r?$`, "m"))[1]?.split(/^  \S/m, 1)[0] ?? "";
    }

    const matrixBuild = buildJob("build");
    expect(matrixBuild).toMatch(/^\s*run: npx napi build [^\r\n]*--target \$\{\{ matrix\.target \}\}/m);
    const matrixTargets = [...matrixBuild.matchAll(/^\s*- target: (\S+)\r?$/gm)].map(([, target]) => target);

    // The dedicated job takes its Rust target from the Docker build, not the
    // NAPI matrix. Follow the workflow's build input to its Cargo invocation.
    const jammyBuild = buildJob("build-linux-x64");
    expect(jammyBuild).toMatch(/^\s*docker build --platform linux\/amd64\b/m);
    const dockerfilePath = "scripts/linux-x64-native.Dockerfile";
    expect(jammyBuild).toContain(`--file ${dockerfilePath} \\`);
    const dockerfile = readText(dockerfilePath);
    const jammyTarget = dockerfile.match(/^\s*cargo build [^\r\n]*--target (\S+) &&/m)?.[1];
    expect(jammyTarget).toBe("x86_64-unknown-linux-gnu");
    expect([...matrixTargets, jammyTarget].sort()).toEqual([...declared].sort());

    const resolvedNames = new Set<string>();

    for (const target of declared) {
      const platformArch = targetPlatforms[target];
      expect(platformArch, `napi target ${target} has no platform/arch mapping`).toBeDefined();
      if (!platformArch) continue;

      expect(buildAll).toContain(`--target ${target}`);

      const filename = getNativeBindingFilename(platformArch[0], platformArch[1]);
      if (target === jammyTarget) {
        expect(dockerfile).toContain(`/out/${filename}`);
        expect(jammyBuild).toContain(`name: bindings-${target}`);
        expect(jammyBuild).toContain(`path: \${{ runner.temp }}/linux-x64-binding/${filename}`);
      }
      expect(resolvedNames.has(filename), `duplicate binding filename ${filename}`).toBe(false);
      resolvedNames.add(filename);
    }

    expect(resolvedNames.size).toBe(declared.length);
    expect(resolvedNames).toContain("codebase-index-native.win32-arm64-msvc.node");

    // Every native file name the release workflow references must correspond to
    // a declared, resolvable target, so the publish-time verification list
    // cannot drift from the build matrix.
    const workflowFilenames = [...workflow.matchAll(/codebase-index-native\.[a-z0-9.-]+\.node/g)].map(
      (match) => match[0],
    );
    expect(workflowFilenames.length).toBeGreaterThan(0);
    for (const filename of workflowFilenames) {
      expect(resolvedNames.has(filename), `workflow references unroutable native binary ${filename}`).toBe(true);
    }
  });

});
