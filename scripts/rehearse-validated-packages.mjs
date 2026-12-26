import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { exercise, finishReceipt, plannedCase, requireComplete } from "./release-proof.mjs";

const [manifestArg, output] = process.argv.slice(2);
assert.ok(manifestArg && output, "Use <release-packages.json> <new report.json>");
const manifestPath = path.resolve(manifestArg);
const gate = path.join(import.meta.dirname, "publish-validated-packages.mjs");
const original = plannedCase("original validated archives");
const relocated = plannedCase("relocated unchanged archives");
const swapped = plannedCase("swapped archive", "failed-as-required");
const mutated = plannedCase("mutated archive", "failed-as-required");
const report = { rows: [original, relocated, swapped, mutated], passed: false };
let scratch;

function check(row, filename, manifest, rejected) {
  // The actual publication program, with the same release preflight and no registry branch.
  const { status, signal, error, stdout, stderr } = spawnSync(process.execPath, [gate, filename, "--check-release"], {
    encoding: "utf8", env: { ...process.env, PATH: "", npm_config_offline: "true" },
  });
  Object.assign(row, { status, signal, spawnError: error?.message, stdout, stderr });
  assert.equal(status, rejected ? 1 : 0, stderr || error?.message);
  if (rejected) {
    assert.match(stderr, rejected);
    console.log(`${row.label}: ${stderr.split("\n").find((line) => rejected.test(line))}`);
  } else {
    for (const { name, version, integrity } of manifest.packages) assert.ok(stdout.includes(`${name}@${version}: ${integrity}`));
    process.stdout.write(stdout);
  }
}

try {
  const manifest = await exercise(original, () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    check(original, manifestPath, manifest);
    return manifest;
  });
  const { rehearsalManifest, copies } = await exercise(relocated, () => {
    const root = realpathSync(path.dirname(manifestPath));
    scratch = mkdtempSync(path.join(os.tmpdir(), "rehearse-validated-packages-"));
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
    check(relocated, rehearsalManifest, manifest);
    return { rehearsalManifest, copies };
  });
  // Damage the second identity only: the first must not reach a registry operation.
  const [first, second] = copies;
  const changed = new RegExp(`Validated tarball changed: ${manifest.packages[1].name}`);
  await exercise(swapped, () => {
    copyFileSync(first.source, second.copy, constants.COPYFILE_FICLONE);
    check(swapped, rehearsalManifest, manifest, changed);
  });
  await exercise(mutated, () => {
    copyFileSync(second.source, second.copy, constants.COPYFILE_FICLONE);
    appendFileSync(second.copy, "\nchanged after ABI validation\n");
    check(mutated, rehearsalManifest, manifest, changed);
  });
  requireComplete(report.rows);
  report.passed = true;
} catch (error) {
  report.error = error.message;
  throw error;
} finally {
  finishReceipt(output, report, scratch);
}
