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
  mcpServers: string;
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

function prepareMetadata(outputDir: string, repositoryUrl?: string): void {
  const args = ["--output-dir", outputDir];
  if (repositoryUrl) {
    args.push("--repository-url", repositoryUrl);
  }

  execFileSync(process.execPath, [path.join(process.cwd(), "scripts", "prepare-package-metadata.mjs"), ...args]);
}

describe("Canonical package and host identity", () => {
  it("uses the canonical repository in public metadata while retaining migration history", () => {
    const canonicalRepository = IDENTITY_CATALOG.product.repository;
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

  it("uses the canonical package in source and host metadata without changing public aliases", () => {
    const product = IDENTITY_CATALOG.product;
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

    const expectedBin = {
      "open-codebase-index-mcp": "dist/cli.js", "opencode-codebase-index-mcp": "dist/cli.js",
      ocbi: "dist/cbi.js", cbi: "dist/cbi.js",
    };
    expect(packageJson.name).toBe("open-codebase-index");
    expect(packageJson.bin).toEqual(expectedBin);
    expect(packageJson.repository.url).toBe(product.repository);
    expect(packageLock.name).toBe(packageJson.name);
    expect(packageJson.engines.node).toBe(">=22.22.0");
    expect(packageLock.packages[""]?.engines?.node).toBe(">=22.22.0");
    expect(packageLock.packages[""]?.name).toBe(packageJson.name);
    expect(packageLock.packages[""]?.bin).toEqual(expectedBin);
    expect(packageJson.napi.binaryName).toBe(IDENTITY_CATALOG.native.binaryName);

    const codexMcpManifest = readJson<{
      mcpServers: Record<string, { command: string; args: string[] }>;
    }>(codexManifest.mcpServers);
    const expectedCodexArgs = ["-y", "--package", packageJson.name, "open-codebase-index-mcp", "--host", "codex"];
    const expectedClaudeArgs = ["-y", "--package", packageJson.name, "open-codebase-index-mcp", "--host", "claude"];

    expect(mcpManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedCodexArgs });
    expect(codexMcpManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedCodexArgs });
    expect(claudeManifest.mcpServers["codebase-index"]).toEqual({ command: "npx", args: expectedClaudeArgs });
    expect(claudeManifest.homepage).toBe(product.repository);
    expect(claudeManifest.repository).toBe(product.repository);
    expect(claudeManifest.author?.url).toBe(product.repository);
    expect(claudeManifest.author).not.toHaveProperty("email");
    expect(claudeMarketplace.owner.url).toBe(product.repository);
    expect(claudeMarketplace.owner).not.toHaveProperty("email");
    expect(codexManifest.homepage).toBe(product.repository);
    expect(codexManifest.repository).toBe(product.repository);
    expect(codexManifest.interface.websiteURL).toBe(product.repository);
    expect(codexManifest.author?.url).toBe(product.repository);
    expectCodexContactAndPolicy(codexManifest, product.repository);
  });

  it("stages canonical published inputs without copying private checkout state", () => {
    const transientDir = mkdtempSync(path.join(process.cwd(), "tmp-stage-race-"));
    const root = mkdtempSync(path.join(os.tmpdir(), "codebase-index-stage-"));
    const output = path.join(root, "stage");
    try {
      writeFileSync(path.join(transientDir, "fixture.txt"), "temporary fixture");
      prepareMetadata(output, `${IDENTITY_CATALOG.product.repository}/`);
      for (const filename of ["package.json", "package-lock.json", ".mcp.json",
        ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json", ".codex-plugin/plugin.json"]) {
        expect(readText(path.join(output, filename)), filename).toBe(readText(filename));
      }
      for (const relative of [path.basename(transientDir), ".git", ".opencode", ".claude", ".codebase-index", "node_modules"]) {
        expect(existsSync(path.join(output, relative)), relative).toBe(false);
      }
    } finally {
      rmSync(transientDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["missing-primary", "missing-alias", "mismatched-alias", "missing-MCP-alias", "legacy-npm-name"])(
    "rejects %s package metadata before staging", (scenario) => {
      const tempDir = mkdtempSync(path.join(os.tmpdir(), "codebase-index-invalid-bin-"));
      try {
        const packageJson = readJson<PackageMetadata>("package.json");
        if (scenario === "missing-primary") delete packageJson.bin.ocbi;
        else if (scenario === "missing-alias") delete packageJson.bin.cbi;
        else if (scenario === "mismatched-alias") packageJson.bin.cbi = "dist/wrong.js";
        else if (scenario === "missing-MCP-alias") delete packageJson.bin["opencode-codebase-index-mcp"];
        else packageJson.name = "opencode-codebase-index";
        writeFileSync(path.join(tempDir, "package.json"), JSON.stringify(packageJson));
        writeFileSync(path.join(tempDir, "package-lock.json"), readText("package-lock.json"));
        const outputDir = path.join(tempDir, "staged");
        const result = spawnSync(process.execPath, [
          path.join(process.cwd(), "scripts", "prepare-package-metadata.mjs"),
          "--project-root", tempDir,
          "--output-dir", outputDir,
        ], { encoding: "utf8" });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(scenario === "legacy-npm-name"
          ? "open-codebase-index"
          : "Missing or incorrect packaged CLI entries");
        expect(existsSync(outputDir)).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["https://invalid.example.com/open-codebase-index", "not-a-url"])(
    "rejects unsupported packaging repository %s before staging", (repositoryUrl) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "codebase-index-invalid-repo-"));
      const output = path.join(root, "stage");
      try {
        expect(() => prepareMetadata(output, repositoryUrl)).toThrow();
        expect(existsSync(output)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps native artifact names stable and independent of the package directory name", () => {
    expect(getNativeBindingFilename("darwin", "arm64")).toBe("codebase-index-native.darwin-arm64.node");
    expect(getNativeBindingFilename("darwin", "x64")).toBe("codebase-index-native.darwin-x64.node");
    expect(getNativeBindingFilename("linux", "x64")).toBe("codebase-index-native.linux-x64-gnu.node");
    expect(getNativeBindingFilename("linux", "arm64")).toBe("codebase-index-native.linux-arm64-gnu.node");
    expect(getNativeBindingFilename("win32", "x64")).toBe("codebase-index-native.win32-x64-msvc.node");
    expect(getNativeBindingFilename("win32", "arm64")).toBe("codebase-index-native.win32-arm64-msvc.node");

    for (const packageName of ["open-codebase-index", "opencode-codebase-index"]) {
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
