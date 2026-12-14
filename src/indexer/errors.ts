export class UnsupportedIndexOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedIndexOperationError";
  }
}

/** What is broken in a store's vector publication and how to recover it. */
export interface IndexIntegrityIssue {
  /** The index directory the publication belongs to. */
  storePath: string;
  /** `pointer`, `vectors` or `metadata`. */
  artifact: string;
  /** A stable code such as `trailer-missing` or `fingerprint-mismatch`. */
  reason: string;
  /** The broken file. */
  artifactPath: string;
  /** Names the broken publication; it changes when the store is repaired or replaced. */
  identity: string;
  detail: string;
  /** The command that rebuilds the vector index from the embeddings stored in the database. */
  repairCommand: string;
}

/**
 * The store's vector publication is broken on disk. Retrying or indexing again
 * cannot help; the message names the store, the broken file and the repair.
 */
export class IndexIntegrityError extends Error {
  constructor(message: string, readonly issue: IndexIntegrityIssue, options?: ErrorOptions) {
    super(message, options);
    this.name = "IndexIntegrityError";
  }
}
