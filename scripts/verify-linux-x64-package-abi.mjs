import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { archiveIntegrity, bindingMember, extractBinding, inspectAbi, nodeVersion, overBudget, runtimes } from "./linux-x64-package.mjs";
import { exercise, finishReceipt, plannedCase, requireComplete } from "./release-proof.mjs";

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
const outputArg = path.resolve(values["output-dir"]);
mkdirSync(outputArg, { mode: 0o700 });
const output = realpathSync(outputArg);
const fixtures = values["fixtures-dir"] ? path.resolve(values["fixtures-dir"]) : output;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const nodeUrl = `https://nodejs.org/dist/v${nodeVersion}/${nodeTar}`;
const { product } = JSON.parse(readFileSync(path.join(import.meta.dirname, "../src/identity-catalog.json"), "utf8"));
const names = [product.current.packageName, product.future.packageName];

function archiveCase(name, version, regression = false) {
  const expected = regression ? "failed-as-required" : "passed";
  return {
    ...plannedCase(`${name}@${version ?? "candidate"}`, expected), name, version,
    loads: runtimes.map(({ release, image, regression: symbol }) => ({
      ...plannedCase(`Ubuntu ${release}`, expected), release, image, missingSymbol: regression ? symbol : undefined,
    })),
  };
}

const report = {
  nodeVersion,
  node: { ...plannedCase("Node.js runtime"), url: nodeUrl, archiveSha256: nodeTarHash },
  fixtures: runtimes.map(({ release, image }) => ({ ...plannedCase(`Ubuntu ${release} preflight`), release, image })),
  controls: controls.map(([name, version, digest]) => {
    const filename = `${name}-${version}.tgz`;
    return {
      ...archiveCase(name, version, version === "0.41.0"),
      url: `https://registry.npmjs.org/${name}/-/${filename}`,
      tarball: path.join(fixtures, filename), integrity: `sha512-${digest}`,
    };
  }),
  candidateManifest: values.manifest ? plannedCase("packed candidate manifest") : undefined,
  releaseManifest: values.manifest ? plannedCase("release manifest finalization") : undefined,
  packages: values.manifest ? names.map((name) => archiveCase(name)) : [],
  malformed: ["missing", "wrong-architecture", "unparseable"].map((label) => plannedCase(label, "failed-as-required")),
  passed: false,
};
const scratch = path.join(output, "scratch");
const probe = path.join(scratch, "probe");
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
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, spawnError: result.error?.message };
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

async function probeArchive(row) {
  await exercise(row, async () => {
    const { name, version, tarball, integrity, url } = row;
    if (url) await download(url, tarball);
    assert.equal(archiveIntegrity(tarball), integrity, `Archive integrity mismatch for ${name}@${version}`);
    const bytes = extractBinding(tarball);
    writeFileSync(binding, bytes, { mode: 0o644 });
    row.bindingSha256 = sha256(bytes);
    row.versions = inspectAbi(binding);
    row.overBudget = overBudget(row.versions);
    console.log(`${name}@${version}: ${integrity}; addon ${row.bindingSha256}; ${JSON.stringify(row.versions)}`);
    const regression = row.expectedOutcome === "failed-as-required";
    if (regression) {
      assert.ok(row.overBudget.includes("GLIBC") && row.overBudget.includes("CXXABI"), "Regression control must exceed both ABI budgets");
    } else {
      assert.deepEqual(row.overBudget, [], `Exceeded Linux x64 ABI budget: ${JSON.stringify(row.versions)}`);
    }
    for (const load of row.loads) {
      await exercise(load, () => {
        const { release, image } = load;
        const result = run("docker", [...dockerArgs, image, "env", "-i", "/probe/node", "-e", loader, nodeVersion, row.bindingSha256]);
        Object.assign(load, result);
        console.log(`Ubuntu ${release} status=${result.status}: ${result.stdout}${result.stderr}`.trimEnd());
        assert.equal(result.status, regression ? 42 : 0, JSON.stringify(result));
        assert.equal(result.stderr, "");
        const loaded = JSON.parse(result.stdout);
        assert.equal(loaded.bindingSha256, row.bindingSha256);
        if (regression) {
          assert.equal(loaded.code, "ERR_DLOPEN_FAILED");
          assert.ok(loaded.message.includes(`version \`${load.missingSymbol}' not found (required by /probe/binding.node)`), loaded.message);
        } else {
          assert.match(loaded.hashContent, /^[a-f0-9]{16}$/);
        }
      });
    }
    assert.equal(archiveIntegrity(tarball), integrity, "Archive changed during ABI validation");
  });
}

async function malformedControls() {
  const root = path.join(scratch, "malformed");
  const member = path.join(root, bindingMember);
  const archive = path.join(scratch, "malformed.tgz");
  const diagnostics = {
    missing: /Expected exactly one regular/,
    "wrong-architecture": /Expected an amd64 ELF binding/,
    unparseable: /Cannot parse binding ELF/,
  };
  for (const row of report.malformed) {
    await exercise(row, () => {
      mkdirSync(path.dirname(member), { recursive: true });
      if (row.label === "wrong-architecture") {
        const good = extractBinding(report.controls[0].tarball);
        good.writeUInt16LE(183, 18); // EM_AARCH64, with the otherwise valid ELF header.
        writeFileSync(member, good);
      } else if (row.label === "unparseable") {
        writeFileSync(member, "not an ELF binding\n");
      }
      checked("tar", ["-czf", archive, "-C", root, "package"]);
      try {
        writeFileSync(binding, extractBinding(archive));
        inspectAbi(binding);
      } catch (error) {
        row.message = error.message;
      }
      row.rejected = row.message !== undefined;
      assert.ok(row.rejected, `${row.label}: malformed binding unexpectedly accepted`);
      assert.match(row.message, diagnostics[row.label]);
      console.log(`${row.label}: ${row.message}`);
    });
  }
}

try {
  let release;
  await exercise(report.node, async () => {
    mkdirSync(probe, { recursive: true, mode: 0o755 });
    const nodeArchive = path.join(realpathSync(fixtures), nodeTar);
    await download(nodeUrl, nodeArchive);
    assert.equal(sha256(readFileSync(nodeArchive)), nodeTarHash, "Incorrect Node.js runtime integrity");
    const unpack = spawnSync("tar", ["-xOf", nodeArchive, `${nodeTar.slice(0, -7)}/bin/node`], { maxBuffer: 128 * 1024 * 1024 });
    assert.ok(unpack.status === 0 && !unpack.stderr.length, `Cannot extract Node.js: ${unpack.stderr}`);
    writeFileSync(node, unpack.stdout, { flag: "wx", mode: 0o755 });
    report.node.binarySha256 = sha256(unpack.stdout);
  });

  for (const fixture of report.fixtures) {
    await exercise(fixture, () => {
      const { release, image } = fixture;
      checked("docker", ["pull", "--platform=linux/amd64", image]);
      fixture.imageId = checked("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
      const result = run("docker", [...dockerArgs, image, "env", "-i", "PATH=/usr/bin:/bin", "sh", "-ec",
        `. /etc/os-release; test "$VERSION_ID" = "${release}"; test "$(dpkg --print-architecture)" = amd64; ` +
        `dpkg-query -W libc6 libgcc-s1 libstdc++6; /probe/node --version`]);
      Object.assign(fixture, result);
      assert.equal(fixture.status, 0, JSON.stringify(fixture));
      assert.equal(fixture.stdout.trim().split("\n").at(-1), `v${nodeVersion}`);
      console.log(`Fixture ${image} (${fixture.imageId}):\n${fixture.stdout}`.trimEnd());
    });
  }
  for (const row of report.controls) await probeArchive(row);
  await malformedControls();

  if (report.candidateManifest) {
    release = await exercise(report.candidateManifest, () => {
      const manifestPath = path.resolve(values.manifest);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const validationRoot = realpathSync(path.dirname(manifestPath));
      assert.deepEqual(manifest.packages.map(({ name }) => name).sort(), [...names].sort(), "Expected both packed identities");
      const entries = new Map(manifest.packages.map((entry) => [entry.name, entry]));
      for (const row of report.packages) {
        const { version, tarball, integrity } = entries.get(row.name);
        Object.assign(row, { version, tarball, integrity });
      }
      return { manifest, validationRoot, entries };
    });
    for (const row of report.packages) {
      await probeArchive(row);
      const { integrity, bindingSha256, versions, loads } = row;
      release.entries.get(row.name).validation.linuxX64Abi = {
        integrity, bindingSha256, versions, nodeVersion, images: loads.map(({ image }) => image),
      };
    }
  }
  requireComplete([report.node, ...report.fixtures, ...report.malformed,
    ...(report.candidateManifest ? [report.candidateManifest] : []),
    ...[...report.controls, ...report.packages].flatMap((row) => [row, ...row.loads])]);
  if (report.releaseManifest) {
    await exercise(report.releaseManifest, () => {
      const { manifest, validationRoot } = release;
      const filename = path.join(validationRoot, "release-packages.json");
      report.releaseManifest.path = filename;
      writeFileSync(filename,
        JSON.stringify({ ...manifest, release: { validationRoot } }, null, 2), { flag: "wx", mode: 0o600 });
    });
  }
  report.passed = true;
} catch (error) {
  report.error = error.message;
  throw error;
} finally {
  finishReceipt(path.join(output, "linux-x64-abi.json"), report, scratch);
}
