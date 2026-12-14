import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/*
 * Where a vector store's publication lives, read with plain file calls so the
 * git hook and the CLI can inspect a store without loading the native module.
 * The native store (native/src/store.rs) owns the layout; the names here must
 * match it. `<store>` is the path the store is opened with, `<index>/vectors`:
 *
 *   <store>.pointer.json                          names the current generation
 *   <store>.generations/<id>/vectors              usearch index plus trailer
 *   <store>.generations/<id>/vectors.meta.json    keys and chunk metadata
 *   <store>.generations/<id>/pointer.pending      its pointer, until it is published
 *   <store>.integrity.json                        the broken publication, if one was found
 *
 * Publishing renames a generation's `pointer.pending` to the pointer, so a
 * generation directory without one has been published. A store without a
 * pointer and without a published generation is in the layout releases before
 * generations wrote in place: `<store>` and `<store>.meta.json`.
 */

export const VECTOR_POINTER_SUFFIX = ".pointer.json";
export const VECTOR_GENERATIONS_SUFFIX = ".generations";
export const VECTOR_INTEGRITY_RECORD_SUFFIX = ".integrity.json";
const GENERATION_VECTOR_FILE = "vectors";
const GENERATION_METADATA_FILE = "vectors.meta.json";
const PENDING_POINTER_FILE = "pointer.pending";
const GENERATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const INTEGRITY_RECORD_VERSION = 1;

export type VectorPublicationLayout = "generation" | "legacy" | "absent";

export interface VectorPublication {
  layout: VectorPublicationLayout;
  /**
   * Names one publication: it changes whenever the store's vectors or metadata
   * are replaced, by a save or by hand, and stays the same while they are not.
   */
  identity: string;
  /** The generation the pointer names; absent for the other layouts and for a pointer that does not parse. */
  generation?: string;
  pointerPath: string;
  vectorsPath: string;
  metadataPath: string;
  /** Vectors in the publication, when its pointer records the count. */
  vectorCount?: number;
}

/** A failure that stays true until the publication it was found in is replaced. */
export interface VectorIntegrityFailure {
  /** `pointer`, `vectors` or `metadata`. */
  artifact: string;
  /** A stable code such as `trailer-missing` or `fingerprint-mismatch`. */
  reason: string;
  /** The broken file. */
  path: string;
  detail: string;
}

export interface VectorIntegrityRecord extends VectorIntegrityFailure {
  version: number;
  identity: string;
  detectedAt: string;
}

function getErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * Names the file at a path so that any replacement shows: another file under
 * the same name, or the same file rewritten, even to the same size and time.
 */
function statIdentity(filePath: string): string {
  try {
    const stats = fs.statSync(filePath, { bigint: true });
    return `${stats.dev}.${stats.ino}.${stats.size}.${stats.mtimeNs}.${stats.ctimeNs}`;
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT" ? "-" : "?";
  }
}

function contentIdentity(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 32);
}

export function getVectorPointerPath(storePath: string): string {
  return `${storePath}${VECTOR_POINTER_SUFFIX}`;
}

export function getVectorGenerationsPath(storePath: string): string {
  return `${storePath}${VECTOR_GENERATIONS_SUFFIX}`;
}

export function getVectorIntegrityRecordPath(storePath: string): string {
  return `${storePath}${VECTOR_INTEGRITY_RECORD_SUFFIX}`;
}

/** Every path a vector store's publication can occupy, for code that removes a whole index. */
export function getVectorStoreArtifactPaths(storePath: string): string[] {
  return [
    storePath,
    `${storePath}.meta.json`,
    getVectorPointerPath(storePath),
    getVectorGenerationsPath(storePath),
    getVectorIntegrityRecordPath(storePath),
  ];
}

/**
 * Whether a generation of this store has been published: the rename that
 * publishes one takes its pointer out of it. Only a directory or file that is
 * not there counts as absent; one that cannot be read leaves the answer open.
 */
function inspectGenerations(generationsPath: string): "published" | "unpublished" | "unreadable" {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(generationsPath, { withFileTypes: true });
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT" ? "unpublished" : "unreadable";
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !GENERATION_ID_PATTERN.test(entry.name)) continue;
    try {
      fs.statSync(path.join(generationsPath, entry.name, PENDING_POINTER_FILE));
    } catch (error: unknown) {
      return getErrorCode(error) === "ENOENT" ? "published" : "unreadable";
    }
  }
  return "unpublished";
}

/**
 * Reads which publication is current. It opens the pointer or stats the legacy pair, nothing more.
 * A store that has published a pointer and lost it is still in the generation layout: its legacy
 * pair, if one is left, is an older publication.
 */
export function inspectVectorPublication(storePath: string): VectorPublication {
  // A first publication can complete between the read of the pointer and the look at the generations.
  return inspectVectorPublicationOnce(storePath) ?? inspectVectorPublicationOnce(storePath, true);
}

function inspectVectorPublicationOnce(storePath: string): VectorPublication | null;
function inspectVectorPublicationOnce(storePath: string, settled: true): VectorPublication;
function inspectVectorPublicationOnce(storePath: string, settled = false): VectorPublication | null {
  const pointerPath = getVectorPointerPath(storePath);
  let pointer: string | null;
  try {
    pointer = fs.readFileSync(pointerPath, "utf-8");
  } catch (error: unknown) {
    if (getErrorCode(error) !== "ENOENT") {
      return {
        layout: "generation",
        identity: `pointer-unreadable:${statIdentity(pointerPath)}`,
        pointerPath,
        vectorsPath: pointerPath,
        metadataPath: pointerPath,
      };
    }
    pointer = null;
  }

  if (pointer !== null) {
    let generation: string | undefined;
    let vectorCount: number | undefined;
    try {
      const parsed: unknown = JSON.parse(pointer);
      if (typeof parsed === "object" && parsed !== null) {
        const manifest = parsed as Record<string, unknown>;
        if (typeof manifest.generation === "string" && GENERATION_ID_PATTERN.test(manifest.generation)) {
          generation = manifest.generation;
        }
        if (typeof manifest.vectorCount === "number") vectorCount = manifest.vectorCount;
      }
    } catch {
      // Not JSON: reported below as a pointer that does not parse.
    }
    if (generation === undefined) {
      return {
        layout: "generation",
        identity: `pointer-unparseable:${contentIdentity(pointer)}:${statIdentity(pointerPath)}`,
        pointerPath,
        vectorsPath: pointerPath,
        metadataPath: pointerPath,
      };
    }
    const directory = path.join(getVectorGenerationsPath(storePath), generation);
    const vectorsPath = path.join(directory, GENERATION_VECTOR_FILE);
    const metadataPath = path.join(directory, GENERATION_METADATA_FILE);
    return {
      layout: "generation",
      // Everything the pointer says is part of the name, so an edited pointer is another
      // publication. A generation's files are never rewritten by a save, but one restored
      // by hand is a publication to judge again, so the files are part of the name too.
      identity: `generation:${generation}:${contentIdentity(pointer)}:${statIdentity(vectorsPath)}:${statIdentity(metadataPath)}`,
      generation,
      pointerPath,
      vectorsPath,
      metadataPath,
      vectorCount,
    };
  }

  const generationsPath = getVectorGenerationsPath(storePath);
  const generations = inspectGenerations(generationsPath);
  if (generations !== "unpublished") {
    if (!settled && fs.existsSync(pointerPath)) return null;
    return {
      layout: "generation",
      // Generations that cannot be read are not known to be empty: the load says what is wrong.
      identity: `${generations === "published" ? "pointer-missing" : "generations-unreadable"}:${statIdentity(generationsPath)}`,
      pointerPath,
      vectorsPath: pointerPath,
      metadataPath: pointerPath,
    };
  }

  const metadataPath = `${storePath}.meta.json`;
  const vectors = statIdentity(storePath);
  const metadata = statIdentity(metadataPath);
  if (vectors === "-" && metadata === "-") {
    return { layout: "absent", identity: "absent", pointerPath, vectorsPath: storePath, metadataPath };
  }
  return {
    layout: "legacy",
    identity: `legacy:${vectors}:${metadata}`,
    pointerPath,
    vectorsPath: storePath,
    metadataPath,
  };
}

function parseIntegrityRecord(content: string): VectorIntegrityRecord | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { version, identity, artifact, reason, path: artifactPath, detail, detectedAt } = parsed as Record<string, unknown>;
    if (
      version !== INTEGRITY_RECORD_VERSION
      || typeof identity !== "string"
      || typeof artifact !== "string"
      || typeof reason !== "string"
      || typeof artifactPath !== "string"
      || typeof detail !== "string"
      || typeof detectedAt !== "string"
    ) {
      return null;
    }
    return { version, identity, artifact, reason, path: artifactPath, detail, detectedAt };
  } catch {
    return null;
  }
}

/** The record of the last broken publication found in this store, whatever is current now. */
export function readVectorIntegrityRecord(storePath: string): VectorIntegrityRecord | null {
  try {
    return parseIntegrityRecord(fs.readFileSync(getVectorIntegrityRecordPath(storePath), "utf-8"));
  } catch {
    return null;
  }
}

/** Failures found by this process, so a store that cannot take the record file is still remembered. */
const knownFailures = new Map<string, VectorIntegrityRecord>();

/**
 * The failure recorded for the publication that is current now, or null. A
 * record of another publication is stale: the store was repaired or replaced.
 */
export function getKnownVectorIntegrityFailure(
  storePath: string,
  publication: VectorPublication = inspectVectorPublication(storePath),
): VectorIntegrityRecord | null {
  const remembered = knownFailures.get(storePath);
  if (remembered?.identity === publication.identity) return remembered;
  const recorded = readVectorIntegrityRecord(storePath);
  return recorded?.identity === publication.identity ? recorded : null;
}

/**
 * Remembers that `publication` is broken, for this process and, through the
 * record file, for every other one that reads the store. Writing the file is
 * best effort: a reader may not be able to write next to the store.
 */
export function recordVectorIntegrityFailure(
  storePath: string,
  publication: VectorPublication,
  failure: VectorIntegrityFailure,
  now: Date = new Date(),
): VectorIntegrityRecord {
  const existing = getKnownVectorIntegrityFailure(storePath, publication);
  if (existing) {
    knownFailures.set(storePath, existing);
    return existing;
  }
  const record: VectorIntegrityRecord = {
    version: INTEGRITY_RECORD_VERSION,
    identity: publication.identity,
    artifact: failure.artifact,
    reason: failure.reason,
    path: failure.path,
    detail: failure.detail,
    detectedAt: now.toISOString(),
  };
  knownFailures.set(storePath, record);
  const recordPath = getVectorIntegrityRecordPath(storePath);
  const temporaryPath = `${recordPath}.tmp.${process.pid}.${Date.now().toString(36)}`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(record)}\n`, { flag: "wx" });
    fs.renameSync(temporaryPath, recordPath);
  } catch {
    fs.rmSync(temporaryPath, { force: true });
  }
  return record;
}

/** Forgets a recorded failure once the store loads again. */
export function clearVectorIntegrityFailure(storePath: string): void {
  knownFailures.delete(storePath);
  try {
    fs.unlinkSync(getVectorIntegrityRecordPath(storePath));
  } catch {
    // No record, or one this process cannot remove: its identity no longer matches anyway.
  }
}

/** Test seam: drops what this process remembers, keeping the record files. */
export function resetKnownVectorIntegrityFailuresForTests(): void {
  knownFailures.clear();
}
