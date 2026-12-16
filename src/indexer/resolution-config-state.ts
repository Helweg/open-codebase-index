import type {
  LocalModulePathAliases,
  LocalWorkspacePackage,
  TsConfigPathAliasCache,
} from "./local-module-resolution.js";

import * as path from "node:path";

import {
  declaredPackageFormat,
  isJavaScriptFamilyFilePath,
  MODULE_FORMAT_DEPENDENCY_PREFIX,
  MODULE_PROBE_DEPENDENCY_PREFIX,
  WORKSPACE_PACKAGE_DEPENDENCY_PREFIX,
} from "./local-module-resolution.js";

/** Prefix of a stored digest of resolver inputs; a value without it is a digest of raw config text. */
const RESOLUTION_CONFIG_HASH_PREFIX = "resolution-1:";
const NO_ALIASES = "";
const AMBIGUOUS_PACKAGE = "ambiguous";

/**
 * Every project-configuration input the local module resolver reads, reduced to what it
 * resolves with. Text that leaves each of these digests unchanged cannot change a call edge.
 */
export interface ResolutionConfigState {
  /** Digest of the whole state, stored as index metadata. */
  configHash: string;
  /** Config directory to alias digest, only where it differs from the enclosing directory's. */
  aliasScopes: Readonly<Record<string, string>>;
  /** Workspace package name to a digest of its entry points and export maps. */
  workspacePackages: Readonly<Record<string, string>>;
}

export interface ResolutionConfigStateOptions {
  /** Project-relative POSIX paths of the JavaScript-family sources being indexed. */
  importerPaths: readonly string[];
  loadFileText: (filePath: string) => string | undefined;
  pathAliasCache: TsConfigPathAliasCache;
  workspacePackages: readonly LocalWorkspacePackage[];
  hash: (content: string) => string;
  /** A larger manifest is never read for its package format. */
  packageManifestMaxBytes: number;
}

function sortedRecord(entries: Iterable<readonly [string, string]>): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of [...entries].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
    record[key] = value;
  }
  return record;
}

function pathDepth(directory: string): number {
  return directory === "." ? 0 : directory.split("/").length;
}

function aliasDigest(aliases: LocalModulePathAliases | undefined, hash: (content: string) => string): string {
  if (!aliases || aliases.aliases.length === 0) return NO_ALIASES;
  // Every matching alias contributes candidates to one sorted set, so declaration order is not an input.
  const entries = aliases.aliases
    .map((alias) => [alias.pattern, alias.baseUrl ?? aliases.baseUrl, [...alias.targets]] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return hash(JSON.stringify(entries));
}

function exportsDigestInput(exports: Pick<LocalWorkspacePackage, "entryPoints" | "exportPatterns" | "restrictsSubpaths">): unknown {
  return {
    entryPoints: [...exports.entryPoints.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    // The first matching pattern wins, so pattern order is an input.
    exportPatterns: exports.exportPatterns.map((pattern) => [pattern.specifierPath, pattern.targets]),
    restrictsSubpaths: exports.restrictsSubpaths,
  };
}

function workspacePackageDigests(
  packages: readonly LocalWorkspacePackage[],
  hash: (content: string) => string,
): Record<string, string> {
  const digests = new Map<string, string>();
  for (const workspacePackage of packages) {
    // The resolver refuses a name two manifests claim, whatever either of them exports.
    digests.set(workspacePackage.name, digests.has(workspacePackage.name)
      ? AMBIGUOUS_PACKAGE
      : hash(JSON.stringify({
          rootPath: workspacePackage.rootPath,
          esm: exportsDigestInput(workspacePackage),
          commonJs: exportsDigestInput(workspacePackage.commonJs),
        })));
  }
  return sortedRecord(digests);
}

function aliasScopes(
  importerPaths: readonly string[],
  pathAliasCache: TsConfigPathAliasCache,
  hash: (content: string) => string,
): Record<string, string> {
  const configDirectories = new Set<string>();
  const visitedDirectories = new Set<string>();
  for (const importerPath of importerPaths) {
    const directory = path.posix.dirname(importerPath);
    if (visitedDirectories.has(directory)) continue;
    visitedDirectories.add(directory);
    // Enclosing configs are boundaries too, even when no importer sits directly under them.
    let configPath = pathAliasCache.getConfigPathForImporter(importerPath);
    while (configPath) {
      const configDirectory = path.posix.dirname(configPath);
      if (configDirectories.has(configDirectory)) break;
      configDirectories.add(configDirectory);
      if (configDirectory === ".") break;
      configPath = pathAliasCache.getConfigPathForImporter(
        path.posix.join(path.posix.dirname(configDirectory), "importer.ts"),
      );
    }
  }

  const digestAt = (directory: string): string =>
    aliasDigest(pathAliasCache.getPathAliasesForImporter(path.posix.join(directory, "importer.ts")), hash);
  const scopes = new Map<string, string>();
  for (const directory of configDirectories) {
    const digest = digestAt(directory);
    const enclosingDigest = directory === "." ? NO_ALIASES : digestAt(path.posix.dirname(directory));
    // A config that resolves like the directory above it is not a boundary.
    if (digest !== enclosingDigest) scopes.set(directory, digest);
  }
  return sortedRecord(scopes);
}

/**
 * Nearest-manifest package formats for every directory that encloses an importer, only where
 * the format differs from the enclosing directory's. No manifest up to the root is unknown.
 */
function moduleFormatScopes(options: ResolutionConfigStateOptions): Record<string, string> {
  const directories = new Set<string>();
  for (const importerPath of options.importerPaths) {
    let directory = path.posix.dirname(importerPath);
    while (!directories.has(directory)) {
      directories.add(directory);
      if (directory === ".") break;
      directory = path.posix.dirname(directory);
    }
  }

  const effective = new Map<string, string>();
  const scopes = new Map<string, string>();
  for (const directory of [...directories].sort((left, right) => pathDepth(left) - pathDepth(right))) {
    const enclosing = directory === "." ? "unknown" : effective.get(path.posix.dirname(directory)) ?? "unknown";
    const manifest = options.loadFileText(directory === "." ? "package.json" : `${directory}/package.json`);
    const format = manifest === undefined
      ? enclosing
      : Buffer.byteLength(manifest, "utf8") > options.packageManifestMaxBytes
        ? "unknown"
        : declaredPackageFormat(manifest);
    effective.set(directory, format);
    if (format !== enclosing) scopes.set(directory, format);
  }
  return sortedRecord(scopes);
}

/** Call only after any raw config-text snapshot is taken from `pathAliasCache`: this reads more configs. */
export function computeResolutionConfigState(options: ResolutionConfigStateOptions): ResolutionConfigState {
  const scopes = aliasScopes(options.importerPaths, options.pathAliasCache, options.hash);
  const packages = workspacePackageDigests(options.workspacePackages, options.hash);
  const moduleFormats = moduleFormatScopes(options);
  return {
    configHash: `${RESOLUTION_CONFIG_HASH_PREFIX}${options.hash(JSON.stringify({
      aliasScopes: scopes,
      workspacePackages: packages,
      moduleFormats,
    }))}`,
    aliasScopes: scopes,
    workspacePackages: packages,
  };
}

/** Whether a stored digest predates resolver-input digests and so covers raw config text. */
export function isRawTextResolutionConfigHash(storedHash: string): boolean {
  return !storedHash.startsWith(RESOLUTION_CONFIG_HASH_PREFIX);
}

function parseStringRecord(value: unknown): Record<string, string> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string")) return null;
  return sortedRecord(entries);
}

export function parseResolutionConfigState(value: unknown): ResolutionConfigState | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const scopes = parseStringRecord(record.aliasScopes);
  const packages = parseStringRecord(record.workspacePackages);
  if (typeof record.configHash !== "string" || !scopes || !packages) return null;
  return { configHash: record.configHash, aliasScopes: scopes, workspacePackages: packages };
}

function nearestAliasScopeDigest(scopes: Readonly<Record<string, string>>, directory: string): string {
  // Sources outside the project have no project-relative ancestor, so no scope applies.
  if (path.posix.isAbsolute(directory)) return NO_ALIASES;
  let current = directory;
  while (true) {
    if (Object.hasOwn(scopes, current)) return scopes[current];
    if (current === ".") return NO_ALIASES;
    current = path.posix.dirname(current);
  }
}

export interface ResolutionConfigChange {
  /** Whether a file's recorded dependency keys include a resolver input that changed. */
  affects(dependencyKeys: readonly string[]): boolean;
}

/**
 * Compares two states for one file at a time. Aliases apply to every module a resolution
 * read, and each of those is recorded as an exact-path key; package lookups are recorded
 * by name. Module formats are re-answered from their own record, not from this change.
 */
export function createResolutionConfigChange(
  previous: ResolutionConfigState,
  current: ResolutionConfigState,
): ResolutionConfigChange {
  const changedPackages = new Set<string>();
  for (const name of new Set([...Object.keys(previous.workspacePackages), ...Object.keys(current.workspacePackages)])) {
    if (previous.workspacePackages[name] !== current.workspacePackages[name]) changedPackages.add(name);
  }
  const aliasScopesChanged = JSON.stringify(previous.aliasScopes) !== JSON.stringify(current.aliasScopes);
  const aliasChangeByDirectory = new Map<string, boolean>();
  const aliasesChangedFor = (filePath: string): boolean => {
    const directory = path.posix.dirname(filePath);
    let changed = aliasChangeByDirectory.get(directory);
    if (changed === undefined) {
      changed = nearestAliasScopeDigest(previous.aliasScopes, directory)
        !== nearestAliasScopeDigest(current.aliasScopes, directory);
      aliasChangeByDirectory.set(directory, changed);
    }
    return changed;
  };

  return {
    affects(dependencyKeys): boolean {
      if (changedPackages.size > 0) {
        // A record without the marker was captured before package lookups were recorded.
        if (!dependencyKeys.includes(WORKSPACE_PACKAGE_DEPENDENCY_PREFIX)) return true;
        if (dependencyKeys.some((key) =>
          key.startsWith(WORKSPACE_PACKAGE_DEPENDENCY_PREFIX)
          && changedPackages.has(key.slice(WORKSPACE_PACKAGE_DEPENDENCY_PREFIX.length))
        )) return true;
      }
      // A path may itself begin with the package prefix, so such a key is checked both ways.
      return aliasScopesChanged && dependencyKeys.some((key) =>
        !key.startsWith(MODULE_PROBE_DEPENDENCY_PREFIX)
        && !key.startsWith(MODULE_FORMAT_DEPENDENCY_PREFIX)
        && isJavaScriptFamilyFilePath(key)
        && aliasesChangedFor(key)
      );
    },
  };
}
