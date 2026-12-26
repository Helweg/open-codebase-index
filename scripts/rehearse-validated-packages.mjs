import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const [manifestArg, output] = process.argv.slice(2);
assert.ok(manifestArg && output, "Use <release-packages.json> <new report.json>");
const manifestPath = path.resolve(manifestArg);
const root = realpathSync(path.dirname(manifestPath));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const scratch = mkdtempSync(path.join(os.tmpdir(), "rehearse-validated-packages-"));
const gate = path.join(import.meta.dirname, "publish-validated-packages.mjs");
const rows = [];

function check(label, filename, rejected) {
  // The actual publication program, with the same release preflight and no registry branch.
  const { status, signal, error, stdout, stderr } = spawnSync(process.execPath, [gate, filename, "--check-release"], {
    encoding: "utf8", env: { ...process.env, PATH: "", npm_config_offline: "true" },
  });
  rows.push({ label, status, signal, error: error?.message, stdout, stderr });
  assert.equal(status, rejected ? 1 : 0, stderr);
  if (rejected) {
    assert.match(stderr, rejected);
    console.log(`${label}: ${stderr.split("\n").find((line) => rejected.test(line))}`);
  } else {
    for (const { name, version, integrity } of manifest.packages) assert.ok(stdout.includes(`${name}@${version}: ${integrity}`));
    process.stdout.write(stdout);
  }
}

try {
  check("original validated archives", manifestPath);
  const copies = manifest.packages.map(({ tarball }) => {
    const relative = path.relative(manifest.release.validationRoot, tarball);
    const source = path.join(root, relative);
    const copy = path.join(scratch, relative);
    mkdirSync(path.dirname(copy));
    copyFileSync(source, copy, constants.COPYFILE_FICLONE);
    return { source, copy };
  });
  const rehearsalManifest = path.join(scratch, "release-packages.json");
  copyFileSync(manifestPath, rehearsalManifest);
  check("relocated unchanged archives", rehearsalManifest);
  // Damage the second identity only: the first must not reach a registry operation.
  const [first, second] = copies;
  const name = manifest.packages[1].name;
  const changed = new RegExp(`Validated tarball changed: ${name}`);
  copyFileSync(first.source, second.copy, constants.COPYFILE_FICLONE);
  check("swapped archive", rehearsalManifest, changed);
  copyFileSync(second.source, second.copy, constants.COPYFILE_FICLONE);
  appendFileSync(second.copy, "\nchanged after ABI validation\n");
  check("mutated archive", rehearsalManifest, changed);
} finally {
  writeFileSync(output, JSON.stringify(rows, null, 2), { flag: "wx", mode: 0o600 });
  rmSync(scratch, { recursive: true });
}
