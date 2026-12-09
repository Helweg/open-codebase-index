import type { Stats } from "node:fs";
import type { EnrolledState } from "../native/database.js";
import type { IndexLockLease } from "./index-lock.js";

import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { z } from "zod";

import { Database } from "../native/database.js";
import { InvertedIndex } from "../native/inverted-index.js";
import { VectorStore } from "../native/vector-store.js";
import { createLeaseTemporaryPath, removeLeaseTemporaryPath, withIndexLock } from "./index-lock.js";

const databaseName = "codebase.db";
const vectorName = "vectors";
const keywordName = "inverted-index.json";
const backingNames = [vectorName, "vectors.meta.json", keywordName] as const;
const catalogSidecars = ["-wal", "-shm", "-journal"] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const publicationIdentity = z.uuid().brand<"PublicationIdentity">();
type PublicationIdentity = z.infer<typeof publicationIdentity>;
const proofSchema = z.strictObject({
  revision: publicationIdentity.nullable(),
  artifacts: z.tuple([digest.nullable(), digest.nullable(), digest.nullable()]),
  contract: digest.nullable(),
});
const fenceSchema = z.strictObject({
  epoch: publicationIdentity, stage: publicationIdentity, owner: z.string().min(1), catalog: z.string().min(1), dirty: z.boolean(),
});
type Proof = z.infer<typeof proofSchema>;
type Fence = z.infer<typeof fenceSchema>;

const initialProof: Proof = { revision: null, artifacts: [null, null, null], contract: null };
const initialState: EnrolledState = { proof: "{}" };

const publicationReasons = [
  "backing_changed_during_load", "backing_changed_during_validation", "backing_proof_mismatch",
  "catalog_creation_not_quiescent", "dirty_publication", "enrolled_backing_membership_mismatch",
  "enrolled_store_replaced", "enrolled_vector_payload_mismatch", "incompatible_committed_slot",
  "incompatible_enrolled_contract", "incompatible_enrolled_reader_contract", "incompatible_prepared_slot",
  "incompatible_sibling_attempt_slot", "incomplete_enrolled_seal", "invalid_enrolled_retry_payload",
  "legacy_evidence_in_enrolled_store", "missing_enrolled_backing_member", "missing_enrolled_index_text",
  "missing_enrolled_provider", "partial_enrolled_store", "publication_changed_during_load",
  "publication_changed_during_read", "scope_selection_proof_mismatch", "unapproved_enrolled_source",
  "unproven_search_content", "unprotected_enrolled_artifact", "unprotected_enrolled_store",
  "unreadable_enrolled_branch", "unverified_enrolled_temporary", "unverified_publication_during_read",
] as const;
type PublicationReason = typeof publicationReasons[number];

interface PublicationFailure {
  readonly reason: PublicationReason;
  readonly revision: PublicationIdentity | null;
  readonly attempt?: PublicationIdentity;
}

interface PublicationDiagnostic extends Omit<PublicationFailure, "reason"> {
  readonly reason: PublicationReason | "enrolled_validation_failed";
  readonly action: string;
}

const defaultPublicationAction = "Use the enrolled writer only if prior backing verifies; otherwise stop the route and reprovision a separate store.";
const publicationActions: Partial<Record<PublicationReason, string>> = {
  publication_changed_during_read: "Retry the read; the store published a different verified revision while it ran.",
  unverified_publication_during_read: "Check the catalog, fence and backing before retrying; no verified promotion was established.",
  incompatible_enrolled_contract: "Restore the matching embedding contract or provision a separate store.",
};

export class EnrolledPublicationError extends Error {
  readonly #failure: PublicationFailure;

  constructor(
    reason: PublicationReason,
    revision: PublicationIdentity | null,
    attempt?: PublicationIdentity,
    options?: ErrorOptions,
  ) {
    super(reason, options);
    this.#failure = { reason, revision, attempt };
  }

  get reason(): PublicationReason { return this.#failure.reason; }
  get revision(): PublicationIdentity | null { return this.#failure.revision; }
  get attempt(): PublicationIdentity | undefined { return this.#failure.attempt; }

  // Select static audit text and accept identities only from publication state or generation.
  // Never project properties (including message or cause) from an arbitrary caught value.
  static diagnostic(error: unknown): PublicationDiagnostic {
    const failure = typeof error === "object" && error !== null && #failure in error ? error.#failure : undefined;
    const reason = publicationReasons.find((allowed) => allowed === failure?.reason);
    if (!failure || !reason) {
      return { reason: "enrolled_validation_failed", revision: null, action: defaultPublicationAction };
    }
    return { reason, revision: failure.revision, attempt: failure.attempt, action: publicationActions[reason] ?? defaultPublicationAction };
  }
}

function fileInfo(file: string, uid: number, device: number): Stats | undefined {
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile() || info.uid !== uid || info.dev !== device || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
    throw new EnrolledPublicationError("unprotected_enrolled_artifact", null);
  }
  return info;
}

function hashFile(file: string, buffer: Buffer): string {
  const fd = openSync(file, "r");
  try {
    const hash = createHash("sha256");
    for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

export function evidenceDigest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface EnrolledBacking {
  database: Database;
  store: VectorStore;
  invertedIndex: InvertedIndex;
}

interface PublicationEvent {
  phase: "fenced" | "checkpoint" | "vector_written" | "keyword_written" | "promoting" | "promoted";
  revision: string | null;
  attempt: string;
}

type PublicationObserver = (event: PublicationEvent) => void;

interface Observation {
  state: EnrolledState;
  proof: Proof;
  fence?: Fence;
}

function observe(state: EnrolledState): Observation {
  const proof = state.proof === initialState.proof ? initialProof : proofSchema.parse(JSON.parse(state.proof));
  const fence = state.fence == null ? undefined : fenceSchema.parse(JSON.parse(state.fence));
  return { state, proof, fence };
}

function sameObservation(a: EnrolledState, b: EnrolledState): boolean {
  return a.proof === b.proof && (a.fence ?? null) === (b.fence ?? null);
}

export class EnrolledStore {
  private readonly uid: number;
  private readonly device: number;
  private readonly inode: number;
  readonly dbPath: string;

  constructor(private readonly root: string, readonly dimensions: number, private readonly report?: PublicationObserver) {
    const info = lstatSync(root);
    if (!info.isDirectory() || info.uid !== process.geteuid?.() || (info.mode & 0o077) !== 0) {
      throw new EnrolledPublicationError("unprotected_enrolled_store", null);
    }
    this.uid = info.uid;
    this.device = info.dev;
    this.inode = info.ino;
    this.dbPath = path.join(root, databaseName);
  }

  private checkRoot(): void {
    const root = lstatSync(this.root);
    if (!root.isDirectory() || root.dev !== this.device || root.ino !== this.inode ||
        root.uid !== this.uid || (root.mode & 0o077) !== 0) {
      throw new EnrolledPublicationError("enrolled_store_replaced", null);
    }
  }

  inspect(): boolean {
    this.checkRoot();
    const catalog = fileInfo(this.dbPath, this.uid, this.device) !== undefined;
    for (const artifact of [...backingNames, ...catalogSidecars.map((suffix) => `${databaseName}${suffix}`)]) {
      if (fileInfo(path.join(this.root, artifact), this.uid, this.device) && !catalog) {
        throw new EnrolledPublicationError("partial_enrolled_store", null);
      }
    }
    // Never adopt legacy evidence into an enrolled store, even if it is empty.
    if (readdirSync(this.root).some((entry) => /^(?:file-hashes|failed-batches)(?:\.|$)/u.test(entry))) {
      throw new EnrolledPublicationError("legacy_evidence_in_enrolled_store", null);
    }
    if (catalog) {
      const db = Database.openEnrolled(this.dbPath, true);
      try {
        observe(db.enrolledState());
      } finally {
        db.close();
      }
    }
    return catalog;
  }

  private artifacts(): Proof["artifacts"] {
    const buffer = Buffer.allocUnsafe(128 * 1024);
    const digestFor = (name: string): string | null => {
      const file = path.join(this.root, name);
      return fileInfo(file, this.uid, this.device) ? hashFile(file, buffer) : null;
    };
    return [digestFor(backingNames[0]), digestFor(backingNames[1]), digestFor(backingNames[2])];
  }

  private load(database: Database, observed: Observation, writer = false): EnrolledBacking {
    const { proof, fence } = observed;
    const fail = (reason: PublicationReason): never => {
      throw new EnrolledPublicationError(reason, proof.revision, fence?.epoch);
    };
    if (fence?.dirty && !writer) fail("dirty_publication");
    const before = this.artifacts();
    if (proof.artifacts.some((hash, i) => hash !== before[i])) fail("backing_proof_mismatch");
    const store = new VectorStore(path.join(this.root, vectorName), this.dimensions);
    const invertedIndex = new InvertedIndex(path.join(this.root, keywordName));
    if (proof.artifacts[0] !== null) store.loadStrict();
    if (proof.artifacts[2] !== null) invertedIndex.load();
    const after = this.artifacts();
    if ((proof.artifacts[0] === null) !== (proof.artifacts[1] === null) ||
        proof.artifacts.some((hash, i) => hash !== after[i])) fail("backing_changed_during_load");
    if (!sameObservation(observed.state, database.enrolledState())) fail("publication_changed_during_load");
    return { database, store, invertedIndex };
  }

  private verifyRead(observed: Observation, present: boolean, cause?: unknown): EnrolledPublicationError | undefined {
    const revision = observed.proof.revision;
    let attempt = observed.fence?.epoch;
    try {
      const state = this.currentState();
      const after = observe(state ?? initialState);
      attempt = after.fence?.epoch ?? attempt;
      if (after.fence?.dirty) {
        return new EnrolledPublicationError("dirty_publication", revision, attempt, { cause });
      }

      const fingerprints = this.artifacts();
      const confirmed = this.currentState();
      if ((state !== undefined) === (confirmed !== undefined) &&
          sameObservation(after.state, confirmed ?? initialState) &&
          after.proof.artifacts.every((hash, i) => hash === fingerprints[i])) {
        if (present === (state !== undefined) && sameObservation(observed.state, after.state)) return undefined;
        if (!after.fence && after.proof.revision !== null && after.proof.revision !== revision) {
          return new EnrolledPublicationError("publication_changed_during_read", revision, attempt, { cause });
        }
      }
    } catch (error) {
      throw new EnrolledPublicationError("unverified_publication_during_read", revision, attempt, { cause: error });
    }
    throw new EnrolledPublicationError("unverified_publication_during_read", revision, attempt);
  }

  async read<T>(operation: (backing: EnrolledBacking, contract: string | null) => Promise<T>): Promise<T> {
    const present = this.inspect();
    const database = present ? Database.openEnrolled(this.dbPath, true) : Database.createEmptyReadOnly();
    try {
      const observed = observe(present ? database.enrolledState() : initialState);
      const backing = present ? this.load(database, observed) : {
        database,
        store: new VectorStore(path.join(this.root, vectorName), this.dimensions),
        invertedIndex: new InvertedIndex(path.join(this.root, keywordName)),
      };
      let result: T;
      try {
        result = await operation(backing, observed.proof.contract);
      } catch (error) {
        let crossed;
        try {
          crossed = this.verifyRead(observed, present, error);
        } catch {
          // Inconclusive verification must not hide an operation that already failed.
          throw error;
        }
        if (crossed) throw crossed;
        throw error;
      }
      const crossed = this.verifyRead(observed, present);
      if (crossed) throw crossed;
      return result;
    } finally {
      database.close();
    }
  }

  private currentState(): EnrolledState | undefined {
    this.checkRoot();
    const present = fileInfo(this.dbPath, this.uid, this.device) !== undefined;
    for (const suffix of catalogSidecars) {
      if (fileInfo(`${this.dbPath}${suffix}`, this.uid, this.device) && !present) {
        throw new EnrolledPublicationError("partial_enrolled_store", null);
      }
    }
    if (!present) return undefined;
    const current = Database.openEnrolled(this.dbPath, true);
    try {
      return current.enrolledState();
    } finally {
      current.close();
    }
  }

  private createCatalog(lease: IndexLockLease): void {
    const temporary = createLeaseTemporaryPath(this.dbPath, lease.owner, "tmp");
    try {
      const database = Database.createEnrolled(temporary);
      database.close();
      if (catalogSidecars.some((suffix) => fileInfo(`${temporary}${suffix}`, this.uid, this.device))) {
        throw new EnrolledPublicationError("catalog_creation_not_quiescent", null);
      }
      renameSync(temporary, this.dbPath);
    } finally {
      removeLeaseTemporaryPath(temporary);
    }
  }

  // Reclaim only the temporaries this store creates under a prior verified owner's lease:
  // its own target names, that owner's pid/token marker, a counter, and the SQLite sidecars.
  private reclaimTemporaries(owner: { pid: number; token: string }): void {
    const targets = [
      { prefix: `${databaseName}.tmp.${owner.pid}.${owner.token}.`, suffix: /^\d+(?:-wal|-shm|-journal)?$/u },
      { prefix: `${keywordName}.tmp.${owner.pid}.${owner.token}.`, suffix: /^\d+$/u },
    ];
    for (const entry of readdirSync(this.root)) {
      const target = targets.find(({ prefix }) => entry.startsWith(prefix));
      if (!target || !target.suffix.test(entry.slice(target.prefix.length))) continue;
      const file = path.join(this.root, entry);
      const info = lstatSync(file);
      if (!info.isFile() || info.uid !== this.uid || info.dev !== this.device || info.nlink !== 1) {
        throw new EnrolledPublicationError("unverified_enrolled_temporary", null);
      }
      unlinkSync(file);
    }
  }

  async write<T>(owner: string, catalog: string, operation: (publication: EnrolledPublication) => Promise<T>): Promise<T> {
    // Reject malformed/foreign enrollment before acquiring a lease that could reclaim a dead owner.
    this.inspect();
    return withIndexLock(this.root, "index", async (lease) => {
      // Consume verified prior owners' recovery records only after their own temporaries are gone.
      for (const recovery of lease.recoveries) this.reclaimTemporaries(recovery.owner);
      const present = this.inspect();
      if (!present) this.createCatalog(lease);
      const database = Database.openEnrolled(this.dbPath, false);
      try {
        const observed = observe(database.enrolledState());
        const loaded = this.load(database, observed, true);
        const publication = new EnrolledPublication(database, loaded.store, loaded.invertedIndex, observed, owner, catalog,
          () => this.artifacts(), lease, this.dimensions, this.report);
        return await operation(publication);
      } finally {
        database.close();
      }
    }, { recoveryScope: { projectRoot: owner, scopedRoots: [owner] } });
  }
}

export class EnrolledPublication implements EnrolledBacking {
  private readonly fence: Fence;
  private state: EnrolledState;
  readonly previousContract: string | null;
  readonly previousRevision: PublicationIdentity | null;
  private checkpointReported = false;
  constructor(
    readonly database: Database,
    readonly store: VectorStore,
    readonly invertedIndex: InvertedIndex,
    observed: Observation,
    owner: string,
    catalog: string,
    private readonly fingerprints: () => Proof["artifacts"],
    private readonly lease: IndexLockLease,
    private readonly dimensions: number,
    private readonly report?: PublicationObserver,
  ) {
    const previous = observed.fence;
    const resumable = previous?.owner === owner && previous.catalog === catalog;
    const attempt = randomUUID() as PublicationIdentity;
    this.fence = { owner, catalog, epoch: attempt, stage: resumable ? previous.stage : attempt, dirty: false };
    this.state = observed.state;
    this.previousContract = observed.proof.contract;
    this.previousRevision = observed.proof.revision;
  }

  get revision(): PublicationIdentity { return this.fence.epoch; }

  get stage(): string { return this.fence.stage; }

  start(): void {
    const clean = { proof: this.state.proof, fence: JSON.stringify(this.fence) };
    this.database.transitionEnrolled(this.state, clean);
    this.state = clean;
    this.report?.({ phase: "fenced", revision: this.previousRevision, attempt: this.revision });
  }

  checkpoint(canonicalPath: string, evidence: string): void {
    this.database.saveEnrolledCheckpoint(this.stage, canonicalPath, evidence);
    if (!this.checkpointReported) {
      this.checkpointReported = true;
      this.report?.({ phase: "checkpoint", revision: this.previousRevision, attempt: this.revision });
    }
  }

  promote(contract: string, update: () => void, validate: (backing: EnrolledBacking) => void, signal: AbortSignal): void {
    signal.throwIfAborted();
    const dirty = { proof: this.state.proof, fence: JSON.stringify({ ...this.fence, dirty: true }) };
    this.database.transitionEnrolled(this.state, dirty);
    this.state = dirty;
    const database = this.database;
    database.beginWriteTransaction();
    try {
      update();
      const root = this.lease.canonicalIndexPath;
      this.store.saveEnrolled(() => this.report?.({
        phase: "vector_written", revision: this.previousRevision, attempt: this.revision,
      }));
      const keywordPath = path.join(root, keywordName);
      const temporary = createLeaseTemporaryPath(keywordPath, this.lease.owner, "tmp");
      try {
        this.invertedIndex.save(temporary);
        renameSync(temporary, keywordPath);
      } finally {
        removeLeaseTemporaryPath(temporary);
      }
      this.report?.({ phase: "keyword_written", revision: this.previousRevision, attempt: this.revision });
      const store = new VectorStore(path.join(root, vectorName), this.dimensions);
      const invertedIndex = new InvertedIndex(keywordPath);
      const fingerprints = this.fingerprints();
      store.loadStrict();
      invertedIndex.load();
      validate({ database, store, invertedIndex });
      if (this.fingerprints().some((hash, i) => hash === null || hash !== fingerprints[i])) {
        throw new EnrolledPublicationError("backing_changed_during_validation", null, this.revision);
      }
      const proof: Proof = { revision: this.revision, artifacts: fingerprints, contract };
      database.clearEnrolledCheckpoints();
      database.transitionEnrolled(this.state, { proof: JSON.stringify(proof) });
      signal.throwIfAborted();
      this.report?.({ phase: "promoting", revision: this.previousRevision, attempt: this.revision });
      database.commitWriteTransaction();
    } catch (error) {
      database.rollbackWriteTransaction();
      throw error;
    }
    this.report?.({ phase: "promoted", revision: this.revision, attempt: this.revision });
  }
}
