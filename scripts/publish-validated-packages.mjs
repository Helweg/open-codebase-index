import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { nodeVersion, overBudget, runtimes } from "./linux-x64-package.mjs";
import { readValidatedPackage, verifyPackageArchive } from "./package-archive.mjs";
import { packedSdkFixtures } from "./packed-sdk-fixtures.mjs";

const [manifestArg, checkOnly, ...extra] = process.argv.slice(2);
assert.ok(!extra.length && manifestArg && [undefined, "--check-only", "--check-release"].includes(checkOnly),
  "Usage: node scripts/publish-validated-packages.mjs <validation-manifest> [--check-only | --check-release]");
const requireRelease = checkOnly !== "--check-only";
const { manifest, archive, root: artifactRoot, validationRoot } =
  readValidatedPackage(path.resolve(manifestArg), { release: requireRelease });
const repositoryRoot = path.resolve(import.meta.dirname, "..");
const expectedVersion = JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf8")).version;
const lock = JSON.parse(readFileSync(path.join(repositoryRoot, "package-lock.json"), "utf8"));
const hostSdkVersion = lock.packages["node_modules/@opencode-ai/plugin"].dependencies["@opencode-ai/sdk"];
assert.equal(manifest.version, expectedVersion);

function verifyTypes(types) {
  assert.equal(types.compiler, "5.9.3");
  assert.equal(types.options.strict, true);
  assert.equal(types.options.skipLibCheck, false);
  assert.deepEqual(types.consumers.map((consumer) => consumer.extension).sort(), ["cts", "mts"]);
  assert.ok(types.consumers.every((consumer) => consumer.diagnostics === 0));
}

function verifyValidation(entry) {
  assert.equal(entry.validation.runtime, true);
  if (requireRelease) {
    const abi = entry.validation.linuxX64Abi;
    assert.equal(abi?.integrity, entry.integrity, `Publication requires archive-bound Linux x64 ABI evidence: ${entry.name}`);
    assert.match(abi.bindingSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(overBudget(abi.versions), [], `Linux x64 ABI budget exceeded: ${entry.name}`);
    assert.equal(abi.nodeVersion, nodeVersion);
    assert.deepEqual(abi.images, runtimes.map(({ image }) => image));
  }
  assert.deepEqual(entry.validation.dependencyIsolation?.standaloneExternal, {}, "Publication requires packed dependency isolation checks");
  const { types, sdkInteropTypes } = entry.validation;
  const fixtures = packedSdkFixtures(validationRoot, entry.name, hostSdkVersion);
  assert.deepEqual(sdkInteropTypes.map((result) => result.hostSdkLayout).sort(),
    fixtures.map(({ expectedLayout }) => expectedLayout),
    `${entry.name}: publication requires both deduplicated and nested host SDK interoperability checks`);
  for (const { expectedLayout, sdkVersion, installRoot } of fixtures) {
    const result = sdkInteropTypes.find(({ hostSdkLayout }) => hostSdkLayout === expectedLayout);
    assert.equal(result.sdkVersion, sdkVersion, `${entry.name}: unexpected root SDK version for ${expectedLayout}`);
    assert.equal(result.sdkInterop, true);
    verifyTypes(result);
    const declarationRoot = path.join(installRoot, "node_modules", entry.name, "dist");
    for (const { extension, resolvedDeclaration } of result.consumers) {
      const declaration = extension === "mts" ? "index.d.ts" : "index.d.cts";
      assert.equal(resolvedDeclaration, path.join(declarationRoot, declaration),
        `${entry.name}: unexpected ${extension} declaration path for ${expectedLayout}`);
    }
  }
  verifyTypes(types);
}

verifyValidation(archive);
const { name, version, tarball, integrity } = archive;
if (checkOnly) {
  console.log(`Verified ${name}@${version}: ${integrity}; no registry operations`);
} else {
  const started = new Date().toISOString();
  const lookupArgs = ["view", `${name}@${version}`, "--json", "--prefer-online"];
  const lookup = spawnSync("npm", lookupArgs, { encoding: "utf8" });
  writeFileSync(path.join(artifactRoot, `registry-view-${name}.json`), JSON.stringify({
    command: "npm", args: lookupArgs, started, finished: new Date().toISOString(), pid: lookup.pid, status: lookup.status,
    signal: lookup.signal, error: lookup.error?.message, stdout: lookup.stdout, stderr: lookup.stderr,
  }, null, 2), { flag: "wx", mode: 0o600 });
  if (lookup.status === 0) {
    const existing = JSON.parse(lookup.stdout);
    assert.equal(existing.name, name);
    assert.equal(existing.version, version);
    assert.equal(existing.dist?.integrity, integrity, `Existing immutable package integrity differs: ${name}`);
    console.log(`Skipping immutable existing ${name}@${version}`);
  } else {
    assert.equal(JSON.parse(lookup.stdout).error?.code, "E404", `Registry lookup failed: ${lookup.stderr}`);
    verifyPackageArchive(artifactRoot, archive);
    const args = ["publish", tarball, "--ignore-scripts", "--access", "public"];
    const published = spawnSync("npm", args, { encoding: "utf8" });
    writeFileSync(path.join(artifactRoot, `publish-${name}.json`), JSON.stringify({
      command: "npm", args, pid: published.pid, status: published.status, signal: published.signal,
      error: published.error?.message, stdout: published.stdout, stderr: published.stderr,
    }, null, 2), { flag: "wx", mode: 0o600 });
    process.stdout.write(published.stdout ?? "");
    process.stderr.write(published.stderr ?? "");
    assert.equal(published.status, 0, `Publishing validated ${name} failed`);
  }
}
