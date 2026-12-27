import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeVersion, runtimes } from "../scripts/linux-x64-package.mjs";

const name = "open-codebase-index";
const legacyName = "opencode-codebase-index";
const gate = path.resolve("scripts/publish-validated-packages.mjs");
const rehearse = path.resolve("scripts/rehearse-validated-packages.mjs");
const verifyAbi = path.resolve("scripts/verify-linux-x64-package-abi.mjs");
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const hostPlugin = JSON.parse(readFileSync("package-lock.json", "utf8"))
  .packages["node_modules/@opencode-ai/plugin"];
const hostSdkVersion = hostPlugin.dependencies["@opencode-ai/sdk"];

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(path.join(realpathSync(os.tmpdir()), "publish-validation-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function typeResult(installRoot: string) {
  return {
    compiler: "5.9.3",
    options: { strict: true, skipLibCheck: false },
    consumers: [
      { extension: "mts", resolvedDeclaration: path.join(installRoot, "node_modules", name, "dist", "index.d.ts"), diagnostics: 0 },
      { extension: "cts", resolvedDeclaration: path.join(installRoot, "node_modules", name, "dist", "index.d.cts"), diagnostics: 0 },
    ],
  };
}

function createArchive(tarball: string, embeddedName: string) {
  const fixture = path.join(scratch, "fixture");
  mkdirSync(path.join(fixture, "package"), { recursive: true });
  writeFileSync(path.join(fixture, "package", "package.json"), JSON.stringify({ name: embeddedName, version }));
  const tar = spawnSync("tar", ["-czf", tarball, "-C", fixture, "package"], { encoding: "utf8" });
  if (tar.status !== 0) throw new Error(tar.error?.message ?? tar.stderr);
  return `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
}

function receipt(release = false) {
  const archives = path.join(scratch, "archives");
  mkdirSync(archives);
  const tarball = path.join(archives, `${name}-${version}.tgz`);
  const integrity = createArchive(tarball, name);
  const linuxX64Abi = release ? {
    integrity,
    bindingSha256: "a".repeat(64),
    versions: { GLIBC: "2.34", CXXABI: "1.3.9", GLIBCXX: "3.4.29" },
    nodeVersion,
    images: runtimes.map(({ image }: { image: string }) => image),
  } : undefined;
  const sdkInteropTypes = [
    { hostSdkLayout: "deduplicated", sdkVersion: hostSdkVersion },
    { hostSdkLayout: "nested", sdkVersion: "1.19.5" },
  ].map((fixture) => ({
    ...fixture,
    sdkInterop: true,
    pluginVersion: hostPlugin.version,
    ...typeResult(path.join(scratch, `sdk-interop-${name}-${fixture.hostSdkLayout}`)),
  }));
  return {
    schemaVersion: 2, version,
    package: {
      name, version, tarball, integrity,
      validation: { runtime: true, dependencyIsolation: { standaloneExternal: {} }, types: typeResult(path.join(scratch, `install-${name}`)), sdkInteropTypes, linuxX64Abi },
    },
    release: release ? { validationRoot: scratch } : undefined,
  };
}

function writeReceipt(proof: object) {
  const filename = path.join(scratch, "validated-packages.json");
  writeFileSync(filename, JSON.stringify(proof));
  return filename;
}

function checkOnly(proof: object, mode = "--check-only") {
  return invoke(gate, [writeReceipt(proof), mode]);
}

function invoke(script: string, args: string[], temp = scratch) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: scratch,
    env: { PATH: process.env.PATH, npm_config_offline: "true", TMPDIR: temp, TMP: temp, TEMP: temp },
    encoding: "utf8",
  });
}

it("accepts one complete receipt without contacting the registry", () => {
  const proof = receipt();
  const result = checkOnly(proof);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(`${name}@${version}: ${proof.package.integrity}; no registry operations`);
  expect(readdirSync(scratch).filter((file) => file.startsWith("registry-view-") || file.startsWith("publish-"))).toEqual([]);
});

it("rejects a generic packed-consumer receipt for release", () => {
  const result = checkOnly(receipt(), "--check-release");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Publication requires the ABI-validated release manifest");
});

it.each(["missing", "mismatched"])("rejects %s ABI evidence for an otherwise valid archive", (kind) => {
  const proof = receipt(true);
  const { validation } = proof.package;
  if (kind === "missing") validation.linuxX64Abi = undefined;
  else validation.linuxX64Abi!.integrity = "sha512-wrong-archive";
  const result = checkOnly(proof, "--check-release");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`Publication requires archive-bound Linux x64 ABI evidence: ${name}`);
});

it("rejects the obsolete dual receipt", () => {
  const proof = receipt(true);
  const other = { ...proof.package, name: legacyName };
  const result = checkOnly({ ...proof, schemaVersion: 1, package: undefined, packages: [proof.package, other] }, "--check-release");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Expected a single-package validation manifest");
});

it("rejects a legacy package as the only manifest entry", () => {
  const proof = receipt(true);
  const tarball = path.join(path.dirname(proof.package.tarball), `${legacyName}-${version}.tgz`);
  rmSync(proof.package.tarball);
  const integrity = createArchive(tarball, legacyName);
  Object.assign(proof.package, { name: legacyName, tarball, integrity });
  const result = checkOnly(proof, "--check-release");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Expected the canonical package identity");
});

it("retains real archive rehearsal outcomes for every positive and negative case", () => {
  const output = path.join(scratch, "rehearsal.json");
  const result = invoke(rehearse, [writeReceipt(receipt(true)), output]);
  expect(result.status, result.stderr).toBe(0);
  const { passed, rows } = JSON.parse(readFileSync(output, "utf8"));
  expect(passed).toBe(true);
  expect(rows.map(({ label, outcome }: { label: string; outcome: string }) => [label, outcome])).toEqual([
    ["original validated archive", "passed"],
    ["relocated unchanged archive", "passed"],
    ["second archive", "failed-as-required"],
    ["substituted archive", "failed-as-required"],
    ["mutated archive", "failed-as-required"],
    ["legacy embedded package with matching integrity", "failed-as-required"],
  ]);
  expect(rows[2].stderr).toContain("Expected exactly one canonical archive");
  expect(rows[5].stderr).toContain("Unexpected embedded package name");
});

it("reports unexercised rehearsal rows after the original archive fails", () => {
  const proof = receipt(true);
  writeFileSync(proof.package.tarball, "a different archive");
  const output = path.join(scratch, "rehearsal.json");
  const result = invoke(rehearse, [writeReceipt(proof), output]);
  expect(result.status).toBe(1);
  const { passed, rows } = JSON.parse(readFileSync(output, "utf8"));
  expect(passed).toBe(false);
  expect(rows[0].stderr).toContain(`Validated tarball changed: ${name}`);
  expect(rows.map(({ outcome }: { outcome: string }) => outcome)).toEqual([
    "failed", "not-attempted", "not-attempted", "not-attempted", "not-attempted", "not-attempted",
  ]);
});

it("cleans relocated archives when exclusive report creation fails", () => {
  const temp = path.join(scratch, "temporary");
  mkdirSync(temp);
  const output = path.join(scratch, "rehearsal.json");
  writeFileSync(output, "existing report");
  const result = invoke(rehearse, [writeReceipt(receipt(true)), output], temp);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("EEXIST");
  expect(result.stdout).toMatch(/^mutated archive: .*Validated tarball changed: open-codebase-index/m);
  expect(readFileSync(output, "utf8")).toBe("existing report");
  expect(readdirSync(temp)).toEqual([]);
});

it("reports every unexercised ABI case after the pinned Node archive fails integrity", () => {
  const output = path.join(scratch, "abi");
  const manifest = writeReceipt(receipt());
  writeFileSync(path.join(scratch, `node-v${nodeVersion}-linux-x64.tar.xz`), "wrong runtime bytes");
  const result = invoke(verifyAbi, ["--output-dir", output, "--fixtures-dir", scratch, "--manifest", manifest]);
  expect(result.status).toBe(1);
  const report = JSON.parse(readFileSync(path.join(output, "linux-x64-abi.json"), "utf8"));
  expect(report.passed).toBe(false);
  expect(report.node).toMatchObject({ outcome: "failed", error: expect.stringContaining("Incorrect Node.js runtime integrity") });
  expect(report.candidateManifest.outcome).toBe("not-attempted");
  expect(report.releaseManifest.outcome).toBe("not-attempted");
  expect(readdirSync(scratch)).not.toContain("release-packages.json");
  expect(report.fixtures).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({ outcome: "not-attempted" })));
  expect(report.malformed).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ outcome: "not-attempted" })));
  const archive = expect.objectContaining({
    outcome: "not-attempted",
    loads: Array.from({ length: 2 }, () => expect.objectContaining({ outcome: "not-attempted" })),
  });
  expect(report.controls).toEqual(Array.from({ length: 4 }, () => archive));
  expect(report.package).toEqual(archive);
  expect(readdirSync(output)).toEqual(["linux-x64-abi.json"]);
});

describe("packed OpenCode SDK proof", () => {
  it("rejects a receipt that still has an external runtime dependency", () => {
    const proof = receipt();
    proof.package.validation.dependencyIsolation.standaloneExternal = { "node_modules/cross-spawn": "7.0.6" };
    const result = checkOnly(proof);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Publication requires packed dependency isolation checks");
  });

  it.each(["deduplicated", "nested"])("rejects missing %s evidence", (layout) => {
    const proof = receipt();
    const { validation } = proof.package;
    validation.sdkInteropTypes = validation.sdkInteropTypes.filter((row) => row.hostSdkLayout !== layout);
    const result = checkOnly(proof);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${name}: publication requires both deduplicated and nested`);
  });

  it("rejects a deduplicated result relabeled as nested", () => {
    const proof = receipt();
    const { sdkInteropTypes } = proof.package.validation;
    sdkInteropTypes[1] = { ...sdkInteropTypes[0], hostSdkLayout: "nested" };
    const result = checkOnly(proof);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${name}: unexpected root SDK version for nested`);
  });

  it.each(["mts", "cts"])("rejects a mislabeled %s path even with the right nested pin", (extension) => {
    const proof = receipt();
    const [deduplicated, nested] = proof.package.validation.sdkInteropTypes;
    nested.consumers = nested.consumers.map((consumer) => consumer.extension === extension
      ? deduplicated.consumers.find((row) => row.extension === extension)!
      : consumer);
    const result = checkOnly(proof);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${name}: unexpected ${extension} declaration path for nested`);
  });

  it.each(["deduplicated", "nested"])("rejects a %s layout without both consumer modes", (layout) => {
    const proof = receipt();
    const row = proof.package.validation.sdkInteropTypes.find((result) => result.hostSdkLayout === layout)!;
    row.consumers.pop();
    const result = checkOnly(proof);
    expect(result.status, result.stderr).toBe(1);
  });

  it.each(["deduplicated", "nested"])("rejects a %s layout with consumer diagnostics", (layout) => {
    const proof = receipt();
    const row = proof.package.validation.sdkInteropTypes.find((result) => result.hostSdkLayout === layout)!;
    row.consumers[0].diagnostics = 1;
    const result = checkOnly(proof);
    expect(result.status, result.stderr).toBe(1);
  });
});
