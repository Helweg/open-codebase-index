import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { archiveDirectory, archiveIntegrity } from "./package-archive.mjs";
import { exercise, finishReceipt, plannedCase, requireComplete } from "./release-proof.mjs";

const [manifestArg, output, ...extra] = process.argv.slice(2);
assert.ok(!extra.length && manifestArg && output, "Use <release-packages.json> <new report.json>");
const manifestPath = path.resolve(manifestArg);
const gate = path.join(import.meta.dirname, "publish-validated-packages.mjs");
const original = plannedCase("original validated archive");
const relocated = plannedCase("relocated unchanged archive");
const extraArchive = plannedCase("second archive", "failed-as-required");
const substituted = plannedCase("substituted archive", "failed-as-required");
const mutated = plannedCase("mutated archive", "failed-as-required");
const wrongIdentity = plannedCase("legacy embedded package with matching integrity", "failed-as-required");
const report = { rows: [original, relocated, extraArchive, substituted, mutated, wrongIdentity], passed: false };
let scratch;

function check(row, filename, entry, rejected) {
  // Run the publication program's actual preflight without passing credentials
  // or enabling the registry branch. PATH is needed for tar inspection.
  const args = [gate, filename, "--check-release"];
  const { status, signal, error, stdout, stderr } = spawnSync(process.execPath, args, {
    encoding: "utf8", env: { PATH: process.env.PATH ?? "", npm_config_offline: "true" },
  });
  Object.assign(row, { command: process.execPath, args, status, signal, spawnError: error?.message, stdout, stderr });
  assert.equal(status, rejected ? 1 : 0, stderr || error?.message);
  if (rejected) {
    assert.match(stderr, rejected);
    console.log(`${row.label}: ${stderr.split("\n").find((line) => rejected.test(line))}`);
  } else {
    assert.ok(stdout.includes(`${entry.name}@${entry.version}: ${entry.integrity}; no registry operations`));
    process.stdout.write(stdout);
  }
}

try {
  const manifest = await exercise(original, () => {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    check(original, manifestPath, manifest.package);
    return manifest;
  });
  const entry = manifest.package;
  const { rehearsalManifest, source, copy } = await exercise(relocated, () => {
    scratch = mkdtempSync(path.join(os.tmpdir(), "rehearse-validated-package-"));
    const filename = path.basename(entry.tarball);
    const source = path.join(path.dirname(manifestPath), archiveDirectory, filename);
    const copy = path.join(scratch, archiveDirectory, filename);
    mkdirSync(path.dirname(copy));
    copyFileSync(source, copy, constants.COPYFILE_FICLONE);
    const rehearsalManifest = path.join(scratch, "release-packages.json");
    copyFileSync(manifestPath, rehearsalManifest);
    check(relocated, rehearsalManifest, entry);
    return { rehearsalManifest, source, copy };
  });
  const legacyName = "opencode-codebase-index";
  const legacy = path.join(scratch, `${legacyName}-${entry.version}.tgz`);
  const changed = /Validated tarball changed: open-codebase-index/;
  await exercise(extraArchive, () => {
    const fixture = path.join(scratch, "fixture");
    mkdirSync(path.join(fixture, "package"), { recursive: true });
    writeFileSync(path.join(fixture, "package", "package.json"), JSON.stringify({ name: legacyName, version: entry.version }));
    const result = spawnSync("tar", ["-czf", legacy, "-C", fixture, "package"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    extraArchive.integrity = archiveIntegrity(legacy);
    const second = path.join(path.dirname(copy), path.basename(legacy));
    copyFileSync(legacy, second, constants.COPYFILE_FICLONE);
    check(extraArchive, rehearsalManifest, entry, /Expected exactly one canonical archive/);
    rmSync(second);
  });
  await exercise(substituted, () => {
    copyFileSync(legacy, copy, constants.COPYFILE_FICLONE);
    substituted.integrity = archiveIntegrity(copy);
    check(substituted, rehearsalManifest, entry, changed);
  });
  await exercise(mutated, () => {
    copyFileSync(source, copy, constants.COPYFILE_FICLONE);
    appendFileSync(copy, "\nchanged after ABI validation\n");
    mutated.integrity = archiveIntegrity(copy);
    check(mutated, rehearsalManifest, entry, changed);
  });
  await exercise(wrongIdentity, () => {
    copyFileSync(legacy, copy, constants.COPYFILE_FICLONE);
    const integrity = archiveIntegrity(copy);
    wrongIdentity.integrity = integrity;
    entry.integrity = integrity;
    entry.validation.linuxX64Abi.integrity = integrity;
    writeFileSync(rehearsalManifest, JSON.stringify(manifest));
    check(wrongIdentity, rehearsalManifest, entry, /Unexpected embedded package name/);
  });
  requireComplete(report.rows);
  report.passed = true;
} catch (error) {
  report.error = error.message;
  throw error;
} finally {
  finishReceipt(output, report, scratch);
}
