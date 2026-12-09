import type { ChunkData, ChunkMetadata } from "../native/types.js";
import type { EnrolledAttemptRow, EnrolledFileRow, EnrolledScopeRows } from "../native/database.js";
import type { EnrolledBacking, EnrolledPublication } from "./enrolled-store.js";
import type { IndexFreshnessResult, IndexStats } from "./index.js";
import type { CollectFilesResult } from "../utils/files.js";

import { readFile } from "node:fs/promises";
import { z } from "zod";

import { evidenceDigest, EnrolledPublicationError, publicationIdentity } from "./enrolled-store.js";

export interface EnrolledChunk {
  row: ChunkData;
  metadata: ChunkMetadata;
  texts: string[];
}

interface Selection {
  readonly owner: string;
  readonly catalog: string;
  readonly policy: string;
  readonly contract: string;
  readonly commit: string | null;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const fileEvidence = z.strictObject({
  policy: digest,
  revision: z.uuid(),
  outcome: z.enum(["settled", "embedding_failed", "preparation_failed", "unreadable"]),
});
const branchEvidence = z.strictObject({
  policy: digest,
  revision: publicationIdentity,
  selected: digest,
  sealed: z.boolean(),
  commit: z.string().nullable(),
});
const attemptEvidence = z.strictObject({
  policy: digest,
  contract: digest,
  slot: digest,
  payload: z.string(),
  failures: z.number().int().positive(),
  reason: z.enum(["provider_failure", "unscorable_vector"]).optional(),
});
const stageEvidence = z.strictObject({
  source: digest,
  policy: digest,
  contract: digest,
  vectors: z.array(z.strictObject({ id: z.string(), slot: digest, value: z.array(z.number()) })),
});

interface PreparedFile {
  canonicalPath: string;
  sourceSha256?: string;
  chunks: EnrolledChunk[];
  preparation: "prepared" | "preparation_failed" | "unreadable";
}

interface Input extends Selection {
  discovery: CollectFilesResult;
  prepare(file: string, bytes: Buffer): Promise<EnrolledChunk[]>;
  embed(chunk: EnrolledChunk): Promise<{ vector: number[]; tokensUsed: number }>;
  saveMarkers(sealed: boolean, prepared: boolean): void;
  signal: AbortSignal;
}

const halfSource = new Float32Array(1);
const halfBits = new Uint32Array(halfSource.buffer);

// The native binding first rounds JS numbers to F32, then the store quantizes to F16.
function halfPrecision(value: number): number {
  if (!Number.isFinite(value)) return Number.NaN;
  halfSource[0] = Math.abs(value);
  const magnitude = halfSource[0];
  if (magnitude === 0) return 0;
  // Use the rounded component for both the exponent and the ties-to-even calculation.
  const exponent = ((halfBits[0] >>> 23) & 0xff) - 127;
  if (exponent > 15) return Number.POSITIVE_INFINITY;
  const step = exponent >= -14 ? 2 ** (exponent - 10) : 2 ** -24;
  const scaled = magnitude / step;
  const floor = Math.floor(scaled);
  const fraction = scaled - floor;
  const units = fraction > 0.5 || (fraction === 0.5 && floor % 2 === 1) ? floor + 1 : floor;
  const stored = units * step;
  if (stored > 65504) return Number.POSITIVE_INFINITY;
  return value < 0 ? -stored : stored;
}

export function storableVector(vector: readonly number[], dimensions: number): boolean {
  if (vector.length !== dimensions) return false;
  let sum = 0;
  for (const component of vector) {
    const stored = halfPrecision(component);
    if (!Number.isFinite(stored)) return false;
    sum += stored * stored;
  }
  return sum > 0;
}

function slotEvidence(chunk: EnrolledChunk, contract: string): string {
  return evidenceDigest(JSON.stringify([contract, chunk.row, chunk.texts]));
}

async function prepareFiles(input: Input): Promise<PreparedFile[]> {
  const files: PreparedFile[] = [];
  for (const { path } of input.discovery.files) {
    input.signal.throwIfAborted();
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      input.signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === "ABORT_ERR") throw error;
      files.push({ canonicalPath: path, chunks: [], preparation: "unreadable" });
      continue;
    }
    const sourceSha256 = evidenceDigest(bytes);
    try {
      files.push({ canonicalPath: path, sourceSha256, chunks: await input.prepare(path, bytes), preparation: "prepared" });
    } catch {
      input.signal.throwIfAborted();
      files.push({ canonicalPath: path, sourceSha256, chunks: [], preparation: "preparation_failed" });
    }
  }
  return files;
}

function attemptKey(file: string, hash: string, id: string): string {
  return JSON.stringify([file, hash, id]);
}

function selectedDigest(files: readonly EnrolledFileRow[]): string {
  return evidenceDigest(JSON.stringify(files.map(({ canonicalPath, sourceSha256, evidence }) => [
    canonicalPath, sourceSha256 ?? null, fileEvidence.parse(JSON.parse(evidence)).outcome,
  ]).sort(([a], [b]) => a! < b! ? -1 : a === b ? 0 : 1)));
}

export function validateEnrolledScope(scope: EnrolledScopeRows): { sealed: boolean; registered: boolean; failedBatches: number } {
  const branch = scope.branch ? branchEvidence.parse(JSON.parse(scope.branch)) : undefined;
  if ((branch && branch.selected !== selectedDigest(scope.files)) || (!branch && (scope.files.length || scope.attempts.length))) {
    throw new EnrolledPublicationError("scope_selection_proof_mismatch", branch?.revision ?? null);
  }
  const byPath = new Map(scope.files.map((file) => [file.canonicalPath, file]));
  for (const retry of scope.attempts) {
    const attempt = attemptEvidence.parse(JSON.parse(retry.evidence));
    const payload = JSON.parse(attempt.payload) as Partial<EnrolledChunk>;
    const file = byPath.get(retry.canonicalPath);
    if (!file || payload.row?.chunkId !== retry.chunkId || payload.row.filePath !== retry.canonicalPath ||
        (file.sourceSha256 != null && file.sourceSha256 !== retry.sourceSha256) || !digest.safeParse(retry.sourceSha256).success) {
      throw new EnrolledPublicationError("invalid_enrolled_retry_payload", branch?.revision ?? null);
    }
  }
  if (branch?.sealed && (scope.attempts.length || scope.files.some(({ evidence }) => fileEvidence.parse(JSON.parse(evidence)).outcome !== "settled"))) {
    throw new EnrolledPublicationError("incomplete_enrolled_seal", branch.revision);
  }
  return { sealed: branch?.sealed ?? false, registered: branch !== undefined, failedBatches: scope.attempts.length };
}

export async function enrolledFreshness(
  scope: EnrolledScopeRows,
  discovery: CollectFilesResult,
  selection: Pick<Selection, "policy" | "commit">,
  signal: AbortSignal | undefined,
): Promise<IndexFreshnessResult> {
  const { sealed, failedBatches } = validateEnrolledScope(scope);
  if (!scope.branch) return { readable: false, current: false, reason: "missing" };
  if (failedBatches) return { readable: true, current: false, reason: "failed-batches" };
  if (!sealed) return { readable: true, current: false, reason: "unreadable" };
  const branch = branchEvidence.parse(JSON.parse(scope.branch));
  if (branch.policy !== selection.policy) return { readable: true, current: false, reason: "metadata-changed" };
  if (branch.commit !== selection.commit) return { readable: true, current: false, reason: "branch-changed" };
  const hashes = new Map(scope.files.map(({ canonicalPath, sourceSha256 }) => [canonicalPath, sourceSha256]));
  if (hashes.size !== discovery.files.length) return { readable: true, current: false, reason: "files-changed" };
  for (const { path } of discovery.files) {
    signal?.throwIfAborted();
    const expected = hashes.get(path);
    if (!expected) return { readable: true, current: false, reason: "files-changed" };
    try {
      if (evidenceDigest(await readFile(path, { signal })) !== expected) {
        return { readable: true, current: false, reason: "files-changed" };
      }
    } catch {
      signal?.throwIfAborted();
      return { readable: true, current: false, reason: "unreadable" };
    }
  }
  return { readable: true, current: true, reason: "current" };
}

export async function publishEnrolledSelection(publication: EnrolledPublication, input: Input): Promise<IndexStats> {
  const start = Date.now();
  const { database, store, invertedIndex } = publication;
  const { owner, catalog, contract, policy, signal } = input;
  if (publication.previousContract !== null && publication.previousContract !== contract &&
      (database.hasEnrolledModelEvidence() || store.count() > 0 || invertedIndex.getDocumentCount() > 0)) {
    throw new EnrolledPublicationError("incompatible_enrolled_contract", publication.previousRevision);
  }

  const previous = database.enrolledScope(owner, catalog);
  validateEnrolledScope(previous);
  const before = new Set(database.getBranchChunkIds(catalog));
  const files = await prepareFiles(input);
  const unresolvedPaths = input.discovery.skipped.filter(({ reason }) => reason === "unreadable").map(({ path }) => path);
  for (const path of unresolvedPaths) {
    if (!files.some((file) => file.canonicalPath === path)) files.push({ canonicalPath: path, chunks: [], preparation: "unreadable" });
  }
  const priorByPath = new Map<string, EnrolledAttemptRow[]>();
  const attempts = new Map<string, EnrolledAttemptRow>();
  for (const attempt of previous.attempts) {
    attempts.set(attemptKey(attempt.canonicalPath, attempt.sourceSha256, attempt.chunkId), attempt);
    const group = priorByPath.get(attempt.canonicalPath);
    if (group) group.push(attempt);
    else priorByPath.set(attempt.canonicalPath, [attempt]);
  }
  const slotProofs = new Map<string, string>();
  const present = new Set<string>();
  // Complete preflight before writing the fence, changing evidence, or calling the provider.
  for (const file of files) {
    for (const chunk of file.chunks) {
      const id = chunk.row.chunkId;
      const expected = slotEvidence(chunk, contract);
      const batchSlot = slotProofs.get(id);
      if (batchSlot && batchSlot !== expected) throw new EnrolledPublicationError("incompatible_prepared_slot", null);
      if (batchSlot) continue;
      slotProofs.set(id, expected);
      const current = database.enrolledSlot(id);
      const row = database.getChunk(id);
      if ((current && (current !== expected || !row || !store.getMetadata(id))) || (!current && row)) {
        throw new EnrolledPublicationError("incompatible_committed_slot", null);
      }
      if (current) present.add(id);
      for (const sibling of database.enrolledSiblingAttempts(owner, catalog, id)) {
        const proof = attemptEvidence.parse(JSON.parse(sibling));
        if (proof.slot !== expected || proof.contract !== contract) {
          throw new EnrolledPublicationError("incompatible_sibling_attempt_slot", null);
        }
      }
    }
  }
  publication.start();
  const scope: EnrolledScopeRows = { files: [], attempts: [] };
  const desired = new Set<string>();
  const additions = new Map<string, { chunk: EnrolledChunk; vector: number[] }>();
  const parseFailures: string[] = [];
  let tokensUsed = 0;
  let preparationComplete = true;
  for (const file of files) {
    signal.throwIfAborted();
    const { canonicalPath, sourceSha256, preparation } = file;
    let outcome: z.infer<typeof fileEvidence>["outcome"] = "settled";
    if (preparation !== "prepared" || !sourceSha256) {
      outcome = preparation === "unreadable" ? "unreadable" : "preparation_failed";
      preparationComplete = false;
      parseFailures.push(canonicalPath);
      // A failure to read or prepare does not show that a selected retry is stale.
      for (const prior of priorByPath.get(canonicalPath) ?? []) {
        if (sourceSha256 === undefined || sourceSha256 === prior.sourceSha256) scope.attempts.push(prior);
      }
    } else {
      const recorded = database.readEnrolledCheckpoint(publication.stage, canonicalPath);
      const checkpoint = recorded ? stageEvidence.safeParse(JSON.parse(recorded)) : null;
      const reusable = new Map(checkpoint?.success && checkpoint.data.source === sourceSha256 &&
        checkpoint.data.contract === contract && checkpoint.data.policy === policy
        ? checkpoint.data.vectors.map((entry) => [entry.id, entry]) : []);
      const vectors: z.infer<typeof stageEvidence>["vectors"] = [];
      for (const chunk of file.chunks) {
        signal.throwIfAborted();
        const id = chunk.row.chunkId;
        if (present.has(id) || additions.has(id)) {
          desired.add(id);
          continue;
        }
        const slot = slotProofs.get(id)!;
        const payload = JSON.stringify(chunk);
        const old = attempts.get(attemptKey(canonicalPath, sourceSha256, id));
        const retry = old ? attemptEvidence.parse(JSON.parse(old.evidence)) : undefined;
        const matchingRetry = retry?.contract === contract && retry.policy === policy && retry.slot === slot && retry.payload === payload;
        const resumed = reusable.get(id);
        const dimensions = store.getDimensions();
        let vector: number[];
        try {
          if (resumed?.slot === slot && resumed.value.length === dimensions && storableVector(resumed.value, dimensions)) {
            vector = resumed.value;
          } else {
            // Recompute the payload from the prepared bytes before replay. Never send an unvalidated persisted payload.
            const response = await input.embed(chunk);
            signal.throwIfAborted();
            vector = response.vector;
            tokensUsed += response.tokensUsed;
          }
        } catch {
          signal.throwIfAborted();
          outcome = "embedding_failed";
          scope.attempts.push({ canonicalPath, sourceSha256, chunkId: id, evidence: JSON.stringify({
            policy, contract, slot, payload, failures: matchingRetry ? retry.failures + 1 : 1, reason: "provider_failure",
          }) });
          continue;
        }
        // A vector the store cannot score is never staged, settled, or reused.
        if (vector.length === dimensions && !storableVector(vector, dimensions)) {
          outcome = "embedding_failed";
          scope.attempts.push({ canonicalPath, sourceSha256, chunkId: id, evidence: JSON.stringify({
            policy, contract, slot, payload, failures: matchingRetry ? retry.failures + 1 : 1, reason: "unscorable_vector",
          }) });
          continue;
        }
        desired.add(id);
        additions.set(id, { chunk, vector });
        vectors.push({ id, slot, value: vector });
      }
      publication.checkpoint(canonicalPath, JSON.stringify({ source: sourceSha256, policy, contract, vectors }));
    }
    scope.files.push({ canonicalPath, sourceSha256, evidence: JSON.stringify({ policy, revision: publication.revision, outcome }) });
  }
  const sealed = preparationComplete && scope.attempts.length === 0;
  scope.branch = JSON.stringify({ policy, revision: publication.revision, selected: selectedDigest(scope.files), sealed, commit: input.commit });
  const retired = [...before].filter((id) => !desired.has(id));
  let union: Set<string>;

  publication.promote(contract, () => {
    database.upsertChunksBatch([...additions.values()].map(({ chunk }) => chunk.row));
    for (const [id] of additions) database.insertEnrolledSlot(id, slotProofs.get(id)!);
    database.deleteBranchChunksForBranch(catalog, retired);
    database.addChunksToBranchBatch(catalog, [...desired].filter((id) => !before.has(id)));
    database.replaceEnrolledScope(owner, catalog, scope);
    const collectible = database.collectibleEnrolledSlots();
    for (const id of collectible) store.remove(id);
    database.deleteChunksByIds(collectible);
    store.addBatch([...additions].map(([id, { chunk, vector }]) => ({ id, metadata: chunk.metadata, vector })));

    union = new Set(database.getAllBranches().flatMap((key) => database.getBranchChunkIds(key)));
    invertedIndex.clear();
    for (const id of union) {
      const row = database.getChunk(id);
      if (row?.sourceText === undefined) throw new EnrolledPublicationError("missing_enrolled_index_text", publication.revision);
      invertedIndex.addChunk(id, row.sourceText);
    }
    input.saveMarkers(sealed, preparationComplete);
  }, (reopened: EnrolledBacking) => {
    if (reopened.store.count() !== database.getChunkCount() || !reopened.store.matches(store) ||
        !reopened.invertedIndex.matches(invertedIndex)) {
      throw new EnrolledPublicationError("enrolled_backing_membership_mismatch", publication.revision);
    }
    const actual = reopened.store.getAllMetadata();
    for (const { key, metadata } of actual) {
      const row = database.getChunk(key);
      if (!row || !database.enrolledSlot(key) || metadata.filePath !== row.filePath || metadata.hash !== row.contentHash ||
          metadata.sourceText !== row.sourceText || metadata.startLine !== row.startLine ||
          metadata.endLine !== row.endLine || metadata.language !== row.language) {
        throw new EnrolledPublicationError("enrolled_vector_payload_mismatch", publication.revision);
      }
    }
    for (const id of union) {
      if (!reopened.invertedIndex.hasChunk(id) || !reopened.store.getMetadata(id)) {
        throw new EnrolledPublicationError("missing_enrolled_backing_member", publication.revision);
      }
    }
    validateEnrolledScope(database.enrolledScope(owner, catalog));
  }, signal);

  return {
    totalFiles: files.length, totalChunks: desired.size + scope.attempts.length, indexedChunks: additions.size,
    existingChunks: desired.size - additions.size, failedChunks: scope.attempts.length, removedChunks: retired.length,
    tokensUsed, durationMs: Date.now() - start, skippedFiles: input.discovery.skipped, parseFailures,
  };
}
