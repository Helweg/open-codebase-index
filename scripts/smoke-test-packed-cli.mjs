import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { checkPackedTypes } from "./check-packed-types.mjs";
import { archiveDirectory, product, readValidatedPackage, verifyPackageArchive } from "./package-archive.mjs";
import { sdkAlias, stagePackedDependencies, verifyPackedConsumerGraph, verifyPackedRuntime } from "./packed-dependencies.mjs";
import { packedSdkFixtures } from "./packed-sdk-fixtures.mjs";
import { telemetryFixture } from "../tests/fixtures/embedding-telemetry.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    "output-dir": { type: "string" },
    "from-manifest": { type: "string" },
    "consumer-only": { type: "boolean", default: false },
  },
});
const outputDir = values["output-dir"];
const consumerOnly = values["consumer-only"];
const outputRoot = outputDir === undefined
  ? mkdtempSync(path.join(os.tmpdir(), "packed-cli-smoke-"))
  : path.resolve(outputDir);
if (outputDir !== undefined) mkdirSync(outputRoot, { mode: 0o700 });
// Every path in the publication receipt must use the same physical root.
const scratchRoot = realpathSync(outputRoot);
const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(path.join(repositoryRoot, "package-lock.json"), "utf8"));
let commandNumber = 0;
console.log(`Packed smoke evidence: ${scratchRoot}`);

function run(command, args, cwd) {
  const started = new Date().toISOString();
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" },
  });
  writeFileSync(path.join(scratchRoot, `command-${++commandNumber}.json`), JSON.stringify({
    command, args, cwd, started, finished: new Date().toISOString(),
    pid: result.pid, status: result.status, signal: result.signal,
    error: result.error?.message, stdout: result.stdout, stderr: result.stderr,
  }, null, 2), { flag: "wx", mode: 0o600 });
  assert.equal(result.status, 0, `Packed command failed: ${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

async function smokeMcpBinary(executable, projectRoot, configPath) {
  for (const flag of ["--help", "-h"]) {
    for (const options of [
      [],
      ["--config", path.join(projectRoot, "missing.json"), "--host", "invalid-host", "--mcp-idle-timeout", "invalid"],
      ["--config", path.join(projectRoot, "invalid.json"), "--host", "codex", "--mcp-idle-timeout", "1"],
    ]) {
      const args = [...options, flag];
      const started = Date.now();
      const result = await new Promise((resolve, reject) => {
        const child = spawn(executable, args, {
          cwd: projectRoot, stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        // Deliberately leave stdin open: help must not wait for an MCP client.
        child.once("close", (status, signal) => {
          clearTimeout(timer);
          resolve({ status, signal, stdout, stderr, pid: child.pid });
        });
      });
      writeFileSync(path.join(scratchRoot, `command-${++commandNumber}.json`), JSON.stringify({
        command: executable, args, cwd: projectRoot, elapsedMs: Date.now() - started, stdinHeldOpen: true, ...result,
      }, null, 2), { flag: "wx", mode: 0o600 });
      assert.equal(result.status, 0, JSON.stringify(result));
      assert.equal(result.signal, null);
      assert.equal(result.stderr, "");
      for (const text of ["Usage:", "open-codebase-index-mcp", "opencode-codebase-index-mcp",
        "--project", "--config", "--host", "--mcp-idle-timeout", "index", "eval", "visualize"]) {
        assert.ok(result.stdout.includes(text), `Missing ${text} in ${executable} ${flag}`);
      }
    }
  }

  const transport = new StdioClientTransport({
    command: executable, args: ["--project", projectRoot, "--config", configPath, "--host", "jcode"],
    cwd: projectRoot, stderr: "pipe",
  });
  const client = new Client({ name: "packed-cli-smoke", version: "1.0.0" });
  const timer = setTimeout(() => { void transport.close(); }, 10_000);
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, product.mcpServerName);
    const listed = await client.listTools();
    for (const name of ["index_status", "codebase_context"]) {
      assert.ok(listed.tools.some((tool) => tool.name === name), `Missing MCP tool ${name}`);
    }
    const status = await client.callTool({ name: "index_status", arguments: {} });
    assert.notEqual(status.isError, true, JSON.stringify(status));
    writeFileSync(path.join(scratchRoot, `command-${++commandNumber}.json`), JSON.stringify({
      command: executable, initialize: client.getServerVersion(), tools: listed.tools.map((tool) => tool.name), status,
    }, null, 2), { flag: "wx", mode: 0o600 });
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

function binaryPath(installRoot, binaryName) {
  const suffix = process.platform === "win32" ? ".cmd" : "";
  return path.join(installRoot, "node_modules", ".bin", `${binaryName}${suffix}`);
}

async function smokePackedTelemetry(installRoot, expectedBinaries) {
  const fixture = await telemetryFixture();
  const target = new URL(fixture.gateway);
  target.hostname = "localhost";
  const receipts = [];
  function record(binary, args, pid, mode, size) {
    const attempt = fixture.requests[receipts.length];
    const sample = fixture.pushes[receipts.length];
    assert.equal(attempt.method, "POST");
    assert.equal(JSON.parse(attempt.body).input.length, size);
    assert.equal(sample.method, "PUT");
    assert.equal(sample.path, `/metrics/job/ocbi_${mode}`);
    assert.equal(sample.headers.host, target.host);
    for (const [metric, value] of [["items_count", 1], ["items_sum", size], ["items_max", size]]) {
      assert.ok(sample.body.includes(`ocbi_embedding_request_${metric}{provider="custom"} ${value}\n`));
    }
    assert.ok(sample.body.includes('ocbi_embedding_request_duration_seconds_count{provider="custom",outcome="success"} 1\n'));
    receipts.push({ executable: binary, realpath: realpathSync(binary), args, pid, requestItems: size, pushPath: sample.path });
  }
  try {
    for (const binary of expectedBinaries) {
      const project = await fixture.project(2);
      const executable = binaryPath(installRoot, binary);
      const args = ["index", "--host", "jcode", ...project.sourceArgs];
      const child = fixture.launch(executable, args, project.path, target.origin);
      const result = await child.result;
      assert.equal(result.code, 0, JSON.stringify(result));
      assert.ok(result.stdout.includes("2 new chunks embedded"));
      record(executable, args, child.child.pid, "index", 2);
    }
    const project = await fixture.project(1);
    const executable = binaryPath(installRoot, product.mcpBinary);
    const args = ["--host", "jcode", ...project.sourceArgs];
    const server = fixture.launch(executable, args, project.path, target.origin);
    const client = await fixture.mcp(server);
    const indexed = await client.index();
    assert.notEqual(indexed.isError, true, JSON.stringify(indexed));
    server.child.stdin.end();
    assert.equal((await server.result).code, 0);
    assert.deepEqual(client.invalid, []);
    record(executable, args, server.child.pid, "mcp", 1);
    assert.equal(fixture.requests.length, receipts.length);
    assert.equal(fixture.pushes.length, receipts.length);
    return receipts;
  } finally {
    await fixture.close();
  }
}

function packPackage() {
  const stageRoot = path.join(scratchRoot, "stage");
  const archives = path.join(scratchRoot, archiveDirectory);
  mkdirSync(archives);
  run(process.execPath, [
    path.join(repositoryRoot, "scripts", "prepare-package-metadata.mjs"),
    "--project-root",
    repositoryRoot,
    "--output-dir",
    stageRoot,
    ...(process.env.GITHUB_REPOSITORY
      ? ["--repository-url", `https://github.com/${process.env.GITHUB_REPOSITORY}`]
      : []),
  ], repositoryRoot);
  stagePackedDependencies(repositoryRoot, stageRoot);

  const packOutput = JSON.parse(run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", archives], stageRoot));
  assert.equal(packOutput.length, 1, "Expected one npm pack result");
  const [packed] = packOutput;
  assert.equal(packed.version, manifest.version);
  const archive = {
    name: packed.name, version: packed.version, tarball: path.join(archives, packed.filename), integrity: packed.integrity,
  };
  verifyPackageArchive(scratchRoot, archive);
  writeFileSync(path.join(scratchRoot, `pack-${archive.name}.json`), JSON.stringify(packOutput, null, 2),
    { flag: "wx", mode: 0o600 });
  return { archive, packed, root: scratchRoot };
}

function reusePackage(filename) {
  const { archive, root } = readValidatedPackage(filename);
  assert.equal(archive.version, manifest.version, "Expected the source package version");
  const [packed] = JSON.parse(readFileSync(path.join(root, `pack-${archive.name}.json`), "utf8"));
  assert.equal(packed.integrity, archive.integrity);
  return { archive, packed, root };
}

async function smokePackage(archive, packed) {
  const { name, tarball: tarballPath, integrity } = archive;
  const expectedBinaries = Object.keys(manifest.bin);
  const installRoot = path.join(scratchRoot, `install-${name}`);
  const projectRoot = path.join(scratchRoot, `project-${name}`);
  mkdirSync(installRoot);
  mkdirSync(projectRoot);
  writeFileSync(path.join(installRoot, "package.json"), "{\"private\":true}\n", { flag: "wx", mode: 0o600 });
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", tarballPath,
    `typescript@${lock.packages["node_modules/typescript"].version}`,
    `@types/node@${lock.packages["node_modules/@types/node"].version}`], installRoot);
  const consumerManifest = JSON.parse(readFileSync(path.join(installRoot, "package.json"), "utf8"));
  assert.equal(consumerManifest.overrides, undefined, "Standalone consumer must not rely on root overrides");
  const consumerLock = JSON.parse(readFileSync(path.join(installRoot, "package-lock.json"), "utf8"));
  assert.ok(!Object.keys(consumerLock.packages).some((key) => key.endsWith("node_modules/@opencode-ai/plugin")),
    "Standalone consumer must not install the build-only OpenCode plugin");
  assert.ok(!Object.keys(consumerLock.packages).some((key) => key.endsWith("node_modules/effect")),
    "Standalone consumer must not install the build-only plugin's Effect dependency");
  const installedRoot = path.join(installRoot, "node_modules", name);
  const installed = JSON.parse(readFileSync(path.join(installedRoot, "package.json"), "utf8"));
  assert.equal(installed.name, name);
  assert.equal(installed.version, archive.version);
  assert.deepEqual(installed.bin, manifest.bin);
  const standaloneExternal = verifyPackedConsumerGraph(installRoot, name);
  assert.equal(consumerLock.packages[`node_modules/${name}`].integrity, integrity);
  verifyPackedRuntime(repositoryRoot, installedRoot, packed.files);
  run(process.execPath, ["--input-type", "module", "-e", `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    const require = createRequire(import.meta.url);
    for (const specifier of [${JSON.stringify(sdkAlias)}, ${JSON.stringify(`${sdkAlias}/v2`)}]) {
      assert.throws(() => require.resolve(specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      await assert.rejects(import(specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    }
  `], path.join(installedRoot, "dist"));
  assert.ok(!Object.entries(consumerLock.packages).some(([key, value]) =>
    key.endsWith("node_modules/zod") && value.version === "4.1.8"),
  "Standalone consumer must not install the legacy Zod runtime");
  for (const mode of ["import", "require"]) {
    for (const target of Object.values(installed.exports["."][mode])) {
      assert.ok(typeof target === "string" && target.startsWith("./"));
      const relative = target.slice(2);
      assert.ok(packed.files.some((file) => file.path === relative), `Export not packed: ${target}`);
      const actual = path.join(installedRoot, relative);
      assert.ok(lstatSync(actual).isFile(), `Export is not a regular file: ${target}`);
      assert.ok(realpathSync(actual).startsWith(`${realpathSync(installedRoot)}${path.sep}`));
    }
  }
  const types = checkPackedTypes(installRoot, name);
  for (const [mode, expression] of [
    ["module", `import plugin from ${JSON.stringify(name)};`],
    ["commonjs", `const plugin = require(${JSON.stringify(name)}).default;`],
  ]) {
    run(process.execPath, ["--input-type", mode, "-e", `${expression}
      if (plugin.id !== "codebase-index" || typeof plugin.setup !== "function" || typeof plugin.server !== "function") {
        throw new Error("Packed root runtime contract failed");
      }`], installRoot);
  }

  // Run the contract probe inside the installed consumer, including its TypeBox
  // peer. This exercises the packed omp entrypoint, not the workspace bundle.
  const ompHelper = path.join(installRoot, "smoke-test-packed-omp.mjs");
  writeFileSync(ompHelper, readFileSync(path.join(repositoryRoot, "scripts", "smoke-test-packed-omp.mjs")),
    { flag: "wx", mode: 0o600 });
  for (const entrypoint of installed.omp?.extensions ?? []) {
    assert.ok(typeof entrypoint === "string" && entrypoint.startsWith("./"));
    assert.ok(packed.files.some((file) => file.path === entrypoint.slice(2)),
      `omp extension not packed: ${entrypoint}`);
  }
  const omp = JSON.parse(run(process.execPath, [ompHelper, installedRoot], installRoot));

  // Keep upstream assignability separate so an installed SDK cannot conceal a standalone declaration leak.
  // The upstream host SDK is a development dependency with a higher Node floor than standalone consumers.
  const sdkInteropTypes = [];
  const hostPlugin = lock.packages["node_modules/@opencode-ai/plugin"];
  const hostSdkVersion = hostPlugin.dependencies["@opencode-ai/sdk"];
  const sdkFixtures = consumerOnly ? [] : packedSdkFixtures(scratchRoot, name, hostSdkVersion);
  for (const { sdkVersion, expectedLayout, installRoot: sdkInteropRoot } of sdkFixtures) {
    mkdirSync(sdkInteropRoot);
    writeFileSync(path.join(sdkInteropRoot, "package.json"), "{\"private\":true}\n", { flag: "wx", mode: 0o600 });
    const installArgs = ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact"];
    const hostDependencies = [
      `typescript@${lock.packages["node_modules/typescript"].version}`,
      `@types/node@${lock.packages["node_modules/@types/node"].version}`,
      `@opencode-ai/plugin@${hostPlugin.version}`, `@opencode-ai/sdk@${sdkVersion}`,
    ];
    const preexisting = expectedLayout === "nested";
    if (preexisting) {
      run("npm", [...installArgs, ...hostDependencies], sdkInteropRoot);
      writeFileSync(path.join(sdkInteropRoot, "host-only-lock.json"),
        readFileSync(path.join(sdkInteropRoot, "package-lock.json")), { flag: "wx" });
    }
    run("npm", [...installArgs, tarballPath, ...(preexisting ? [] : hostDependencies)], sdkInteropRoot);
    const hostExternal = verifyPackedConsumerGraph(sdkInteropRoot, name, { host: true });
    if (preexisting) {
      const before = JSON.parse(readFileSync(path.join(sdkInteropRoot, "host-only-lock.json"), "utf8"));
      for (const [entry, version] of Object.entries(hostExternal)) assert.equal(before.packages[entry]?.version, version);
    }
    const nestedSdk = path.join(sdkInteropRoot, "node_modules", "@opencode-ai", "plugin", "node_modules", "@opencode-ai", "sdk", "package.json");
    const hostSdkLayout = existsSync(nestedSdk) ? "nested" : "deduplicated";
    assert.equal(hostSdkLayout, expectedLayout, `${name}: unexpected host SDK layout for SDK ${sdkVersion}`);
    const rootSdk = path.join(sdkInteropRoot, "node_modules", "@opencode-ai", "sdk", "package.json");
    assert.equal(JSON.parse(readFileSync(rootSdk, "utf8")).version, sdkVersion, "Unexpected consumer root SDK version");
    if (hostSdkLayout === "nested") {
      assert.equal(JSON.parse(readFileSync(nestedSdk, "utf8")).version, hostSdkVersion, "Unexpected nested host SDK version");
    }
    sdkInteropTypes.push({
      pluginVersion: hostPlugin.version, sdkVersion, hostSdkLayout, preexisting, hostExternal,
      ...checkPackedTypes(sdkInteropRoot, name, { sdkInterop: true }),
    });
  }

  writeFileSync(path.join(projectRoot, "notes.txt"), "packed CLI smoke test\n", { flag: "wx" });
  const configPath = path.join(projectRoot, "config.json");
  writeFileSync(configPath, JSON.stringify({
    embeddingProvider: "custom",
    include: ["**/*.txt"],
    customProvider: {
      baseUrl: "http://127.0.0.1/v1",
      model: "smoke-test-embed",
      dimensions: 1024,
    },
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
  }));
  writeFileSync(path.join(projectRoot, "invalid.json"), JSON.stringify({ embeddingProvider: "invalid-help-provider" }));

  for (const binaryName of expectedBinaries) {
    const executable = binaryPath(installRoot, binaryName);
    if (!existsSync(executable)) {
      throw new Error(`Packed package ${name} is missing binary ${binaryName}`);
    }

    if (binaryName === "ocbi" || binaryName === "cbi") {
      const help = run(executable, ["--help"], projectRoot);
      assert.ok(help.includes("Usage: ocbi"), `Missing CLI help for ${binaryName}`);
    } else {
      await smokeMcpBinary(executable, projectRoot, configPath);
    }

    const result = run(executable, [
      "index",
      "--project",
      projectRoot,
      "--host",
      "jcode",
      "--config",
      configPath,
      "--estimate-only",
    ], projectRoot);
    assert.ok(result.includes("Indexing Estimate"), `Missing indexing estimate for ${binaryName}`);
  }
  const embeddingTelemetry = await smokePackedTelemetry(installRoot, expectedBinaries);
  return {
    ...archive,
    validation: { types, sdkInteropTypes, runtime: true, dependencyIsolation: { standaloneExternal }, cliAliases: expectedBinaries, omp, embeddingTelemetry },
  };
}

const input = values["from-manifest"];
const { archive, packed, root } = input ? reusePackage(input) : packPackage();
const validated = await smokePackage(archive, packed);
verifyPackageArchive(root, archive);
const receiptPath = path.join(scratchRoot, input ? "consumer-validation.json" : "validated-packages.json");
writeFileSync(receiptPath, JSON.stringify({
  schemaVersion: 2, version: manifest.version, package: validated,
}, null, 2), { flag: "wx", mode: 0o600 });
console.log(`Validated ${archive.name}: ${receiptPath}`);
