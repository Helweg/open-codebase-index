import assert from "node:assert/strict";
import { cpSync, globSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { product } from "./package-archive.mjs";

const { values } = parseArgs({ options: {
  "project-root": { type: "string", default: process.cwd() },
  "output-dir": { type: "string" },
  "repository-url": { type: "string" },
} });
assert.ok(values["output-dir"], "Use --output-dir <new-directory> [--project-root <path>] [--repository-url <url>]");
const root = path.resolve(values["project-root"]);
const output = path.resolve(values["output-dir"]);
const readJson = (relative) => JSON.parse(readFileSync(path.join(root, relative), "utf8"));
const manifest = readJson("package.json");
const lock = readJson("package-lock.json");
const lockRoot = lock.packages[""];

assert.equal(manifest.name, product.packageName);
assert.equal(lock.name, manifest.name);
assert.equal(lockRoot.name, manifest.name);
assert.equal(lock.version, manifest.version);
assert.equal(lockRoot.version, manifest.version);
assert.equal(manifest.repository.url, product.repository);
if (values["repository-url"] !== undefined) {
  const url = new URL(values["repository-url"]);
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  assert.equal(url.href, product.repository, "Unexpected packaging repository URL");
}
assert.deepEqual(manifest.bin, {
  [product.mcpBinary]: "dist/cli.js",
  [product.legacyMcpBinary]: "dist/cli.js",
  ocbi: "dist/cbi.js",
  cbi: "dist/cbi.js",
}, "Missing or incorrect packaged CLI entries");
assert.deepEqual(lockRoot.bin, manifest.bin);

for (const [filename, host] of [[".claude-plugin/plugin.json", "claude"], [".mcp.json", "codex"]]) {
  assert.deepEqual(readJson(filename).mcpServers["codebase-index"], {
    command: "npx", args: ["-y", "--package", product.packageName, product.mcpBinary, "--host", host],
  }, `Incorrect MCP launcher in ${filename}`);
}

// Only the package inputs go into the staging directory; never copy the
// checkout or overwrite an existing destination.
mkdirSync(output, { mode: 0o700 });
for (const relative of ["package.json", "package-lock.json", "README.md", "LICENSE",
  ...globSync(manifest.files, { cwd: root })]) {
  const target = path.join(output, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(path.join(root, relative), target, { recursive: true });
}
console.log(`Prepared metadata for ${manifest.name}`);
