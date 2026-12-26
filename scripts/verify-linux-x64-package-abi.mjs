import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { archiveIntegrity, bindingMember, extractBinding, inspectAbi, nodeVersion, overBudget, runtimes } from "./linux-x64-package.mjs";

// Pin the published bytes independently of a successful download or npm metadata lookup.
const controls = [
  ["open-codebase-index", "0.38.2", "ieUhyWTj9LGaQGlCGzkKVimvjy5bGExQXEOyeS1KU7OiaMAK/WHCz3O1JYmQyN4iSYQ07MuMvFRoNjFiKIvvqQ=="],
  ["opencode-codebase-index", "0.38.2", "QPyTcDDSq8YgC/RQP4k932jnWj4Oro+LIMjF2XrdOIhNdnWacVuLIz0tEXQ5DY9Vq1YL2gqJIEFP0ldD/d/FUA=="],
  ["open-codebase-index", "0.41.0", "/AjsaGSS4YxSoNevsqFxGWupcV9YVbUuhub2UWFHmMiCK4UgXRMDoU3j+Q10y7A0267+XQPIYdr0zOLR2PUDeg=="],
  ["opencode-codebase-index", "0.41.0", "c8OkhNGUOiPgnzAahDGrKLrZzhRq056qypdzRW6ZfV15MgoUFXDloi1jBCYQJSIdVWbLccB4U/6Z3YU4rCVyJA=="],
];
const nodeTar = `node-v${nodeVersion}-linux-x64.tar.xz`;
const nodeTarHash = "9aa8e9d2298ab68c600bd6fb86a6c13bce11a4eca1ba9b39d79fa021755d7c37";
const { values } = parseArgs({ options: {
  "output-dir": { type: "string" }, manifest: { type: "string" }, "fixtures-dir": { type: "string" },
} });
assert.ok(values["output-dir"], "Use --output-dir <new-dir> [--manifest <validated-packages.json>] [--fixtures-dir <downloads>]");
const output = path.resolve(values["output-dir"]);
mkdirSync(output, { mode: 0o700 });
const fixtures = values["fixtures-dir"] ? realpathSync(values["fixtures-dir"]) : output;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const report = { nodeVersion, fixtures: [], controls: [], packages: [], malformed: [], passed: false };
const probe = path.join(output, "probe");
mkdirSync(probe, { mode: 0o755 });
const node = path.join(probe, "node");
const binding = path.join(probe, "binding.node");

// The only mount is the pinned node executable plus, for a load, the exact extracted binding.
const dockerArgs = ["run", "--rm", "--pull=never", "--platform=linux/amd64", "--network=none", "--read-only",
  "--cap-drop=ALL", "--user=65534:65534", "--mount", `type=bind,source=${probe},target=/probe,readonly`];
const loader = String.raw`
  const assert = require("node:assert/strict");
  const { createHash } = require("node:crypto");
  const { readFileSync } = require("node:fs");
  const binding = "/probe/binding.node";
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "x64");
  assert.equal(process.versions.node, process.argv[1]);
  const bindingSha256 = createHash("sha256").update(readFileSync(binding)).digest("hex");
  assert.equal(bindingSha256, process.argv[2]);
  let addon;
  try { addon = require(binding); }
  catch (error) {
    if (error.code !== "ERR_DLOPEN_FAILED") throw error;
    console.log(JSON.stringify({ bindingSha256, code: error.code, message: error.message }));
    process.exit(42);
  }
  assert.equal(typeof addon.hashContent, "function");
  const hashContent = addon.hashContent("OCBI Linux x64 package ABI");
  assert.match(hashContent, /^[a-f0-9]{16}$/);
  console.log(JSON.stringify({ bindingSha256, hashContent }));
`;

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 180_000 });
  const row = { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error?.message };
  return row;
}

function checked(command, args) {
  const result = run(command, args);
  assert.equal(result.status, 0, `${command}: ${JSON.stringify(result)}`);
  return result.stdout.trim();
}

async function download(url, filename) {
  if (existsSync(filename) && fixtures !== output) return;
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  assert.ok(response.ok && response.body, `${url}: ${response.status}`);
  await pipeline(response.body, createWriteStream(filename, { flags: "wx", mode: 0o600 }));
}

function probeArchive(entry, rows, regression = false) {
  const row = { ...entry, loads: [] };
  rows.push(row);
  assert.equal(archiveIntegrity(entry.tarball), entry.integrity, `Archive integrity mismatch for ${entry.name}@${entry.version}`);
  const bytes = extractBinding(entry.tarball);
  writeFileSync(binding, bytes, { mode: 0o644 });
  row.bindingSha256 = sha256(bytes);
  row.versions = inspectAbi(binding);
  row.overBudget = overBudget(row.versions);
  console.log(`${entry.name}@${entry.version}: ${entry.integrity}; addon ${row.bindingSha256}; ${JSON.stringify(row.versions)}`);
  if (regression) {
    assert.ok(row.overBudget.includes("GLIBC") && row.overBudget.includes("CXXABI"), "Regression control must exceed both ABI budgets");
  } else {
    assert.deepEqual(row.overBudget, [], `Exceeded Linux x64 ABI budget: ${JSON.stringify(row.versions)}`);
  }
  for (const { release, image, regression: symbol } of runtimes) {
    const result = run("docker", [...dockerArgs, image, "env", "-i", "/probe/node", "-e", loader, nodeVersion, row.bindingSha256]);
    row.loads.push({ release, image, ...result });
    console.log(`Ubuntu ${release} status=${result.status}: ${result.stdout}${result.stderr}`.trimEnd());
    assert.equal(result.status, regression ? 42 : 0, JSON.stringify(result));
    assert.equal(result.stderr, "");
    const loaded = JSON.parse(result.stdout);
    assert.equal(loaded.bindingSha256, row.bindingSha256);
    if (regression) {
      assert.equal(loaded.code, "ERR_DLOPEN_FAILED");
      assert.ok(loaded.message.includes(`version \`${symbol}' not found (required by /probe/binding.node)`), loaded.message);
    } else {
      assert.match(loaded.hashContent, /^[a-f0-9]{16}$/);
    }
  }
  assert.equal(archiveIntegrity(entry.tarball), entry.integrity, "Archive changed during ABI validation");
  return row;
}

function malformedControls() {
  const root = path.join(output, "malformed");
  const member = path.join(root, bindingMember);
  const archive = path.join(output, "malformed.tgz");
  mkdirSync(path.dirname(member), { recursive: true });
  const good = extractBinding(report.controls[0].tarball);
  for (const [label, expected] of [
    ["missing", /Expected exactly one regular/],
    ["wrong-architecture", /Expected an amd64 ELF binding/],
    ["unparseable", /Cannot parse binding ELF/],
  ]) {
    if (label === "wrong-architecture") {
      good.writeUInt16LE(183, 18); // EM_AARCH64, with the candidate's otherwise valid ELF header.
      writeFileSync(member, good);
    } else if (label === "unparseable") {
      writeFileSync(member, "not an ELF binding\n");
    }
    checked("tar", ["-czf", archive, "-C", root, "package"]);
    assert.throws(() => {
      writeFileSync(binding, extractBinding(archive));
      inspectAbi(binding);
    }, (error) => {
      report.malformed.push({ label, rejected: expected.test(error.message), message: error.message });
      console.log(`${label}: ${error.message}`);
      return expected.test(error.message);
    });
  }
  rmSync(root, { recursive: true });
  rmSync(archive);
}

try {
  const nodeArchive = path.join(fixtures, nodeTar);
  const nodeUrl = `https://nodejs.org/dist/v${nodeVersion}/${nodeTar}`;
  await download(nodeUrl, nodeArchive);
  assert.equal(sha256(readFileSync(nodeArchive)), nodeTarHash, "Incorrect Node.js runtime integrity");
  const unpack = spawnSync("tar", ["-xOf", nodeArchive, `${nodeTar.slice(0, -7)}/bin/node`], { maxBuffer: 128 * 1024 * 1024 });
  assert.ok(unpack.status === 0 && !unpack.stderr.length, `Cannot extract Node.js: ${unpack.stderr}`);
  writeFileSync(node, unpack.stdout, { flag: "wx", mode: 0o755 });
  report.node = { url: nodeUrl, archiveSha256: nodeTarHash, binarySha256: sha256(unpack.stdout) };

  for (const { release, image } of runtimes) {
    checked("docker", ["pull", "--platform=linux/amd64", image]);
    const imageId = checked("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
    const fixture = { release, image, imageId, ...run("docker", [...dockerArgs, image, "env", "-i", "PATH=/usr/bin:/bin", "sh", "-ec",
      `. /etc/os-release; test "$VERSION_ID" = "${release}"; test "$(dpkg --print-architecture)" = amd64; ` +
      `dpkg-query -W libc6 libgcc-s1 libstdc++6; /probe/node --version`]) };
    report.fixtures.push(fixture);
    assert.equal(fixture.status, 0, JSON.stringify(fixture));
    assert.equal(fixture.stdout.trim().split("\n").at(-1), `v${nodeVersion}`);
    console.log(`Fixture ${image} (${imageId}):\n${fixture.stdout}`.trimEnd());
  }
  for (const [name, version, digest] of controls) {
    const filename = `${name}-${version}.tgz`;
    const url = `https://registry.npmjs.org/${name}/-/${filename}`;
    const tarball = path.join(fixtures, filename);
    await download(url, tarball);
    probeArchive({ name, version, url, tarball, integrity: `sha512-${digest}` }, report.controls, version === "0.41.0");
  }
  malformedControls();

  if (values.manifest) {
    const manifestPath = path.resolve(values.manifest);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const validationRoot = realpathSync(path.dirname(manifestPath));
    for (const entry of manifest.packages) {
      const { name, version, tarball, integrity } = entry;
      const { bindingSha256, versions, loads } = probeArchive({ name, version, tarball, integrity }, report.packages);
      entry.validation.linuxX64Abi = { integrity, bindingSha256, versions, nodeVersion,
        images: loads.map(({ image }) => image) };
    }
    writeFileSync(path.join(validationRoot, "release-packages.json"),
      JSON.stringify({ ...manifest, release: { validationRoot } }, null, 2), { flag: "wx", mode: 0o600 });
  }
  report.passed = true;
} catch (error) {
  report.error = error.message;
  throw error;
} finally {
  writeFileSync(path.join(output, "linux-x64-abi.json"), JSON.stringify(report, null, 2), { flag: "wx", mode: 0o600 });
  rmSync(probe, { recursive: true });
}
