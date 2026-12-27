import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync } from "node:fs";
import * as path from "node:path";

export const { product } = JSON.parse(readFileSync(new URL("../src/identity-catalog.json", import.meta.url), "utf8"));
export const archiveDirectory = "archives";

export function archiveIntegrity(tarball) {
  const hash = createHash("sha512");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(tarball, "r");
  try {
    let count;
    while ((count = readSync(fd, buffer)) !== 0) hash.update(buffer.subarray(0, count));
    return `sha512-${hash.digest("base64")}`;
  } finally {
    closeSync(fd);
  }
}

export function extractRegularMember(tarball, member, maxBuffer) {
  const listing = spawnSync("tar", ["-tvf", tarball, member], { encoding: "utf8" });
  assert.ok(listing.status === 0 && !listing.stderr && /^-[^\n]+\n$/.test(listing.stdout),
    `Expected exactly one regular ${member} in ${tarball}: ${listing.error ?? (listing.stderr || listing.stdout)}`);
  const extraction = spawnSync("tar", ["-xOf", tarball, member], { maxBuffer });
  assert.ok(extraction.status === 0 && !extraction.stderr.length && extraction.stdout.length > 0,
    `Cannot extract ${member} from ${tarball}: ${extraction.error ?? extraction.stderr}`);
  return extraction.stdout;
}

function archiveFilename(version) {
  const filename = `${product.packageName}-${version}.tgz`;
  assert.equal(path.basename(filename), filename, "Invalid packed archive filename");
  return filename;
}

export function verifyPackageArchive(root, { name, version, tarball, integrity }) {
  assert.equal(name, product.packageName, "Expected the canonical package identity");
  const directory = path.join(root, archiveDirectory);
  assert.ok(lstatSync(directory).isDirectory(), "Archive directory must not be a symlink");
  const filename = archiveFilename(version);
  assert.deepEqual(readdirSync(directory), [filename], `Expected exactly one canonical archive: ${filename}`);
  assert.equal(tarball, path.join(directory, filename), "Invalid packed path");
  assert.ok(lstatSync(tarball).isFile(), "Validated tarball must be a regular file");
  assert.equal(archiveIntegrity(tarball), integrity, `Validated tarball changed: ${name}`);
  const embedded = JSON.parse(extractRegularMember(tarball, "package/package.json", 1024 * 1024));
  assert.equal(embedded.name, name, "Unexpected embedded package name");
  assert.equal(embedded.version, version, "Unexpected embedded package version");
  return embedded;
}

export function readValidatedPackage(filename, { release = false } = {}) {
  const root = realpathSync(path.dirname(filename));
  const manifest = JSON.parse(readFileSync(filename, "utf8"));
  assert.equal(manifest.schemaVersion, 2, "Expected a single-package validation manifest");
  assert.ok(manifest.package && !("packages" in manifest), "Expected a single-package validation manifest");
  const entry = manifest.package;
  assert.equal(entry.name, product.packageName, "Expected the canonical package identity");
  assert.equal(entry.version, manifest.version);
  const validationRoot = release ? manifest.release?.validationRoot : root;
  assert.ok(typeof validationRoot === "string" && path.isAbsolute(validationRoot),
    "Publication requires the ABI-validated release manifest");
  const relative = path.join(archiveDirectory, archiveFilename(entry.version));
  assert.equal(entry.tarball, path.join(validationRoot, relative), "Invalid packed path");
  // The download may be on a different runner; validate the original path,
  // then resolve and check the same archive under the physical download root.
  const archive = release ? { ...entry, tarball: path.join(root, relative) } : entry;
  verifyPackageArchive(root, archive);
  return { manifest, archive, root, validationRoot };
}
