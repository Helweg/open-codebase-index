import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";

export const bindingMember = "package/native/codebase-index-native.linux-x64-gnu.node";
export const nodeVersion = "22.22.0";
export const runtimes = [
  { release: "22.04", image: "ubuntu:22.04@sha256:9040fa528ca1bf83869d9572c53fa2047335e980ac5606774b369d3363d97591", regression: "CXXABI_1.3.15" },
  { release: "24.04", image: "ubuntu:24.04@sha256:2cdbdced2e493da98397988c0b9d4da21e8d4e4294a9bda51ee17d2df95e246a", regression: "GLIBC_2.43" },
];
const budgets = { GLIBC: "2.34", CXXABI: "1.3.9", GLIBCXX: "3.4.29" };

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

export function extractBinding(tarball) {
  const listing = spawnSync("tar", ["-tvf", tarball, bindingMember], { encoding: "utf8" });
  assert.ok(listing.status === 0 && !listing.stderr && /^-[^\n]+\n$/.test(listing.stdout),
    `Expected exactly one regular ${bindingMember} in ${tarball}: ${listing.stderr || listing.stdout}`);
  const extraction = spawnSync("tar", ["-xOf", tarball, bindingMember], { maxBuffer: 128 * 1024 * 1024 });
  assert.ok(extraction.status === 0 && !extraction.stderr.length && extraction.stdout.length > 0,
    `Cannot extract ${bindingMember} from ${tarball}: ${extraction.stderr}`);
  return extraction.stdout;
}

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function inspectAbi(binding) {
  const result = spawnSync("readelf", ["-h", "-d", "-V", "-W", binding], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C" },
  });
  assert.ok(result.status === 0 && !result.stderr, `Cannot parse binding ELF: ${result.error ?? result.stderr}`);
  const output = result.stdout;
  assert.match(output, /^\s*Class:\s+ELF64$/m);
  assert.match(output, /^\s*Data:.*little endian$/m);
  assert.match(output, /^\s*Type:\s+DYN\b/m);
  assert.match(output, /^\s*Machine:\s+Advanced Micro Devices X86-64$/m, "Expected an amd64 ELF binding");
  assert.match(output, /\(VERNEED\)\s+0x[0-9a-f]+/);
  const count = Number(output.match(/\(VERNEEDNUM\)\s+(\d+)/)?.[1]);
  const section = output.split(/^Version needs section /m);
  assert.equal(section.length, 2, "Expected one ELF version-needs section");
  const needs = section[1].split(/\n(?=\S)/, 1)[0];
  const libraries = needs.split(/^\s*(?:0x)?[0-9a-f]+: Version: /m).slice(1);
  assert.ok(count > 0 && libraries.length === count, "Incomplete ELF version-needs section");
  const versions = {};
  for (const library of libraries) {
    const names = [...library.matchAll(/^\s*0x[0-9a-f]+:\s+Name: (\S+)\s+Flags: /gm)];
    assert.ok(names.length > 0 && names.length === Number(library.match(/\bCnt:\s+(\d+)/)?.[1]),
      "Incomplete ELF version-need names");
    for (const [, name] of names) {
      const family = Object.keys(budgets).find((key) => name.startsWith(`${key}_`));
      if (!family) continue;
      const version = name.slice(family.length + 1);
      assert.match(version, /^\d{1,5}(?:\.\d{1,5}){1,3}$/, `Unrecognized ELF version need: ${name}`);
      if (!versions[family] || compareVersions(version, versions[family]) > 0) versions[family] = version;
    }
  }
  for (const family of Object.keys(budgets)) assert.ok(versions[family], `Missing ${family} version needs`);
  return versions;
}

export function overBudget(versions) {
  return Object.keys(budgets).filter((family) => {
    assert.match(versions[family], /^\d{1,5}(?:\.\d{1,5}){1,3}$/, `Invalid ABI version for ${family}`);
    return compareVersions(versions[family], budgets[family]) > 0;
  });
}
