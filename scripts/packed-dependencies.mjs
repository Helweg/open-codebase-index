import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import ts from "typescript";

const sdk = JSON.parse(readFileSync(path.join(import.meta.dirname, "opencode-sdk-v1-declarations.json"), "utf8"));
export const sdkAlias = "@opencode-ai/sdk-v1";
export const sdkDeclarationManifest = sdk.manifest;
const sdkSpec = `npm:${sdk.manifest.name}@${sdk.manifest.version}`;
const mcpSdk = "@modelcontextprotocol/sdk";
const isolatedPackages = [mcpSdk, sdk.manifest.name, "cross-spawn"];
const mcpBundlePackages = [mcpSdk, "ajv", "ajv-formats", "fast-deep-equal", "fast-uri", "json-schema-traverse", "zod-to-json-schema"];
// Runtime code already bundled before MCP isolation, outside this license inventory.
const otherBundlePackages = new Set(["@opencode-ai/plugin", "chokidar", "ignore", "is-network-error", "p-queue", "p-retry", "readdirp", "unicode-case-folding"]);
const noticeDir = "dist/mcp-licenses";

function readJson(filename) {
  return JSON.parse(readFileSync(filename, "utf8"));
}

function writeNewFile(root, relative, bytes) {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes, { flag: "wx", mode: 0o644 });
}

function checkHash(bytes, expected, relative) {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expected, `Upstream SDK asset changed: ${relative}`);
}

function mcpNotices(repositoryRoot) {
  const { packages } = readJson(path.join(repositoryRoot, "package-lock.json"));
  return mcpBundlePackages.map((name) => {
    const relative = `node_modules/${name}`;
    const root = path.join(repositoryRoot, relative);
    const { version } = readJson(path.join(root, "package.json"));
    assert.equal(version, packages[relative].version, `Bundled license source differs from lock: ${name}`);
    return {
      relative: `${noticeDir}/${name.replace("/", "-")}@${version}.LICENSE`,
      bytes: readFileSync(path.join(root, "LICENSE")),
    };
  });
}

export function stagePackedDependencies(repositoryRoot, stageRoot) {
  const { packages } = readJson(path.join(repositoryRoot, "package-lock.json"));
  const upstreamPath = `node_modules/${sdk.manifest.name}`;
  assert.equal(packages[upstreamPath].integrity, sdk.integrity, "Review the declaration inventory when changing the SDK archive");
  assert.equal(packages[upstreamPath].resolved, sdk.source);
  const upstream = path.join(repositoryRoot, upstreamPath);
  const { name, version, type, license, exports } = readJson(path.join(upstream, "package.json"));
  assert.deepEqual({ name, version, type, license, exports: Object.fromEntries(
    Object.entries(exports).map(([key, { types }]) => [key, { types }]),
  ) }, sdk.manifest);

  const aliasRoot = path.join(stageRoot, "node_modules", sdkAlias);
  for (const [relative, expected] of Object.entries(sdk.files)) {
    const bytes = readFileSync(path.join(upstream, relative));
    checkHash(bytes, expected, relative);
    writeNewFile(aliasRoot, relative, bytes);
  }
  checkHash(sdk.licenseText, sdk.licenseSha256, "LICENSE");
  writeNewFile(aliasRoot, "LICENSE", sdk.licenseText);
  writeNewFile(aliasRoot, "package.json", `${JSON.stringify(sdk.manifest, null, 2)}\n`);
  for (const { relative, bytes } of mcpNotices(repositoryRoot)) writeNewFile(stageRoot, relative, bytes);

  const filename = path.join(stageRoot, "package.json");
  const manifest = readJson(filename);
  manifest.dependencies[sdkAlias] = sdkSpec;
  manifest.bundleDependencies = [sdkAlias];
  writeFileSync(filename, `${JSON.stringify(manifest, null, 2)}\n`);
  // The staged install graph is intentionally different from the source build lock.
  unlinkSync(path.join(stageRoot, "package-lock.json"));
}

function isIsolated(specifier) {
  return [...isolatedPackages, sdkAlias].some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

export function verifyPackedConsumerGraph(installRoot, packageName, { host = false } = {}) {
  const installedPath = `node_modules/${packageName}`;
  const aliasPath = `${installedPath}/node_modules/${sdkAlias}`;
  const installedRoot = path.join(installRoot, installedPath);
  const installed = readJson(path.join(installedRoot, "package.json"));
  assert.deepEqual(installed.bundleDependencies, [sdkAlias]);
  assert.equal(installed.dependencies[sdkAlias], sdkSpec);
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const name of isolatedPackages) assert.ok(!installed[field]?.[name], `Unexpected packed ${field} edge: ${name}`);
  }
  const lock = readJson(path.join(installRoot, "package-lock.json"));
  const physical = (name) => path.join(installRoot, name);
  assert.deepEqual(Object.keys(lock.packages).filter((entry) => entry.endsWith(`/node_modules/${sdkAlias}`) || entry === `node_modules/${sdkAlias}`), [aliasPath]);
  assert.equal(lock.packages[aliasPath].inBundle, true);
  const aliasRoot = physical(aliasPath);
  assert.deepEqual(readJson(path.join(aliasRoot, "package.json")), sdk.manifest);
  const aliasFiles = readdirSync(aliasRoot, { recursive: true, withFileTypes: true });
  assert.ok(aliasFiles.every((entry) => entry.isFile() || entry.isDirectory()), "SDK alias contains a non-regular entry");
  assert.deepEqual(aliasFiles.filter((entry) => entry.isFile())
    .map((entry) => path.relative(aliasRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).sort(),
  [...Object.keys(sdk.files), "LICENSE", "package.json"].sort());
  for (const [relative, expected] of Object.entries({ ...sdk.files, LICENSE: sdk.licenseSha256 })) {
    checkHash(readFileSync(path.join(aliasRoot, relative)), expected, relative);
  }

  const external = Object.entries(lock.packages).filter(([entry]) =>
    isolatedPackages.some((name) => entry === `node_modules/${name}` || entry.endsWith(`/node_modules/${name}`)));
  if (!host) assert.deepEqual(external, [], "Standalone consumer installed an isolated runtime dependency");
  for (const [entry, value] of external) {
    assert.ok(!entry.startsWith(`${installedPath}/`) && !entry.endsWith(mcpSdk), `Unexpected mixed runtime package: ${entry}`);
    assert.equal(readJson(path.join(physical(entry), "package.json")).version, value.version);
  }
  return Object.fromEntries(external.map(([entry, value]) => [entry, value.version]));
}

export function verifyPackedRuntime(repositoryRoot, installedRoot, packFiles) {
  const paths = new Set(packFiles.map(({ path }) => path));
  const packages = new Set();
  let servers = 0;
  for (const entry of paths) {
    if (!/^dist\/.*\.(?:js|cjs)$/.test(entry)) continue;
    assert.ok(paths.has(`${entry}.map`), `Missing packed source map: ${entry}`);
    const js = readFileSync(path.join(installedRoot, entry), "utf8");
    const { importedFiles } = ts.preProcessFile(js, true, true);
    for (const { fileName } of importedFiles) assert.ok(!isIsolated(fileName), `${entry} imports ${fileName}`);

    const { sources } = readJson(path.join(installedRoot, `${entry}.map`));
    for (const source of sources) {
      const modulePath = source.split(/(?:^|\/)node_modules\//).at(-1);
      if (modulePath === source) continue;
      const name = modulePath.split("/").slice(0, modulePath.startsWith("@") ? 2 : 1).join("/");
      assert.ok(name === mcpSdk || !isIsolated(name), `${entry} embeds ${source}`);
      if (name === mcpSdk) {
        assert.ok(!modulePath.slice(mcpSdk.length).split("/").includes("client"), `${entry} embeds an MCP client: ${source}`);
        if (/\/server\/stdio\.[jt]s$/.test(modulePath)) servers++;
      }
      if (!otherBundlePackages.has(name)) packages.add(name);
    }
  }
  assert.ok(servers > 0, "Packed runtime does not include MCP server stdio");
  assert.deepEqual([...packages].sort(), [...mcpBundlePackages].sort(), "Review licenses for the bundled MCP dependency set");
  for (const { relative, bytes } of mcpNotices(repositoryRoot)) {
    assert.ok(paths.has(relative), `Missing packed license: ${relative}`);
    assert.deepEqual(readFileSync(path.join(installedRoot, relative)), bytes, `Packed license changed: ${relative}`);
  }
}
