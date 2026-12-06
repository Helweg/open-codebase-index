import type { Database } from "../native/database.js";
import type { ChunkMetadata, SymbolData } from "../native/types.js";
import type { RankedCandidate } from "./search-ranking.js";
import type { Logger } from "../utils/logger.js";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { native } from "../native/binding.js";
import { hashContent } from "../native/parsing.js";
import { indexedSymbolId, indexedSymbolIdPrefix } from "./indexed-symbol-id.js";

// A merged chunk keeps its leading kind. Only the Python and JS/TS kinds
// that can retain a wrapper's fragments need provisional source verification.
const JS_WRAPPER_PROOF_KINDS = {
  export_statement: true,
  method_definition: true,
  class_declaration: true,
  interface_declaration: true,
  type_alias_declaration: true,
  enum_declaration: true,
  lexical_declaration: true,
  expression_statement: true,
  if_statement: true,
  for_statement: true,
  return_statement: true,
  try_statement: true,
  while_statement: true,
  statement_block: true,
  for_in_statement: true,
};

function isJavaScriptFamily(language: string): boolean {
  return language === "typescript" || language === "tsx" || language === "javascript" || language === "jsx";
}

function needsFunctionProof(kind: string, language: string): boolean {
  if (isJavaScriptFamily(language)) return Object.hasOwn(JS_WRAPPER_PROOF_KINDS, kind);
  return language === "python" && (kind === "decorated_definition" || kind === "class_definition");
}

// Provisional candidates still need a syntax-bearing prefix with indexed bytes.
export function matchesChunkType(metadata: ChunkMetadata, requested: string): boolean {
  const kind: string = metadata.chunkType;
  if (kind === requested) return true;
  if (requested !== "function") return false;

  switch (kind) {
    case "function_declaration":
      // Other grammars reuse this kind for methods, including Zig containers.
      // Go and the JS family emit a distinct kind for methods.
      return isJavaScriptFamily(metadata.language) || metadata.language === "go";
    case "arrow_function":
      return isJavaScriptFamily(metadata.language);
    case "function_item":
      // Rust impl and trait bodies are not emitted as standalone chunks.
      // The symbol lane is not subject to that traversal rule.
      return metadata.language === "rust";
    case "function_definition":
      // Other grammars reuse this kind for methods (including GDScript's
      // implicit script class). Python symbol hits also need ownership checks.
      return metadata.language === "python" || metadata.language === "bash"
        || metadata.language === "c" || metadata.language === "php";
    default:
      return needsFunctionProof(kind, metadata.language);
  }
}

// Bound live input before sending it to the native parser, independently of
// the replay budget for retained source.
const MAX_LIVE_SOURCE_BYTES = 8 * 1024 * 1024;
class SourceReadLimitError extends Error {}

export async function readRegularSource(sourcePath: string): Promise<string> {
  // Opening a FIFO for reading without O_NONBLOCK can hang before fstat.
  const file = await open(sourcePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stats = await file.stat();
    if (!stats.isFile()) throw new Error("Source is not a regular file");
    if (stats.size > MAX_LIVE_SOURCE_BYTES) throw new SourceReadLimitError("Source exceeds the live read limit");

    // One sentinel byte detects growth since fstat without reading to EOF
    // into an unbounded allocation. Retry classification from retained bytes.
    const bytes = Buffer.allocUnsafe(stats.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) return bytes.toString("utf8", 0, length);
      length += bytesRead;
    }
    throw new SourceReadLimitError("Source grew during the live read");
  } finally {
    await file.close();
  }
}

function wrapperKey({ chunkType, startLine, endLine, hash, name }: ChunkMetadata): string {
  return `${chunkType}:${startLine}:${endLine}:${hash}:${name ?? ""}`;
}

function isEnclosedPythonFunction(declaration: SymbolData, symbols: readonly SymbolData[]): boolean {
  return symbols.some((owner) =>
    owner.id !== declaration.id
    && (owner.kind === "class_definition" || owner.kind === "function_definition")
    && (owner.startLine < declaration.startLine
      || (owner.startLine === declaration.startLine && owner.startCol < declaration.startCol))
    && (owner.endLine > declaration.endLine
      || (owner.endLine === declaration.endLine && owner.endCol >= declaration.endCol)));
}

const NO_FUNCTION_WRAPPERS: ReadonlySet<string> = new Set();

interface LoadedSource {
  source?: string;
  mayUseEmbedding: boolean;
}

async function loadSource(sourcePath: string): Promise<LoadedSource> {
  try {
    return { source: await readRegularSource(sourcePath), mayUseEmbedding: true };
  } catch (error: unknown) {
    return {
      mayUseEmbedding: error instanceof SourceReadLimitError
        || (error instanceof Error && "code" in error && error.code === "ENOENT"),
    };
  }
}

export class FunctionWrapperFilter {
  private allBranches: string[] | undefined;
  private readonly keysByFile = new Map<string, ReadonlySet<string>>();
  private readonly distinctByFile = new Map<string, ReadonlySet<string>>();
  private readonly symbolsByFile = new Map<string, Map<string, SymbolData[]>>();
  private symbolSourceHashes?: Map<string, string | undefined>;
  private distinctPartners?: Array<{ winner: RankedCandidate; duplicate: RankedCandidate }>;
  private readonly replay = new native.IndexedFunctionReplay();

  constructor(
    private readonly resolveSourcePath: (storedPath: string) => string,
    private readonly database: Database,
    private readonly branchKeys?: readonly string[],
    private readonly logger?: Logger,
  ) {}

  private get branches(): readonly string[] {
    return this.branchKeys ?? (this.allBranches ??= this.database.getAllBranches());
  }

  private getSnapshotSymbols(filePath: string, branch: string): SymbolData[] {
    let snapshots = this.symbolsByFile.get(filePath);
    if (!snapshots) {
      snapshots = new Map();
      this.symbolsByFile.set(filePath, snapshots);
    }
    let symbols = snapshots.get(branch);
    if (!symbols) {
      symbols = this.database.getSymbolsForFiles([filePath], branch);
      snapshots.set(branch, symbols);
    }
    return symbols;
  }

  private loadProofChunks(storedPath: string, mayUseEmbedding: boolean) {
    const chunks = this.database.getChunksByFile(storedPath).flatMap((chunk) =>
      chunk.nodeType !== undefined && !chunk.documentKind
        ? [{
            chunkId: chunk.chunkId, kind: chunk.nodeType, name: chunk.name, startLine: chunk.startLine,
            endLine: chunk.endLine, hash: chunk.contentHash, source: chunk.sourceText,
          }]
        : []);
    if (chunks.length === 0) return chunks;

    // A changed regular file cannot veto a complete indexed body. Do not
    // treat a non-regular or inaccessible replacement as a deleted file.
    const texts = mayUseEmbedding && chunks.some((chunk) => chunk.source === undefined)
      ? this.database.getEmbeddingTextsForFile(storedPath)
      : undefined;
    return texts ? chunks.map((chunk) => ({
      ...chunk, embeddingText: chunk.source === undefined ? texts[chunk.hash] : undefined,
    })) : chunks;
  }

  private snapshotFor(storedPath: string, branch: string, chunks: readonly { chunkId: string }[]) {
    const rows = chunks.flatMap(({ chunkId }, index) =>
      this.database.chunkExistsOnBranch(branch, chunkId) ? [index] : []);
    // All parser-derived symbol IDs bind the exact parser input, regardless
    // of kind or ownership. Wrapper syntax, not the witness, classifies rows.
    const witnesses = rows.length === 0 ? [] : this.database.getSymbolsForFiles([storedPath], branch)
      .map((symbol) => ({
        id: symbol.id, prefix: indexedSymbolIdPrefix(storedPath, symbol),
        startLine: symbol.startLine, endLine: symbol.endLine,
      }));
    return { rows, witnesses };
  }

  private queueProof(
    storedPath: string,
    sourcePath: string,
    { source, mayUseEmbedding }: LoadedSource,
    branches: readonly string[],
  ): boolean {
    const proofChunks = this.loadProofChunks(storedPath, mayUseEmbedding);
    if (proofChunks.length === 0 || (source === undefined
      && !proofChunks.some((chunk) => chunk.source !== undefined
        || ("embeddingText" in chunk && chunk.embeddingText !== undefined)))) {
      return false;
    }
    const snapshots = branches.map((branch) => this.snapshotFor(storedPath, branch, proofChunks));
    if (snapshots.every(({ rows }) => rows.length === 0)) return false;
    this.replay.queue(sourcePath, proofChunks, snapshots, source);
    return true;
  }

  private isFreePythonFunction(id: string, filePath: string): boolean {
    let found = false;
    for (const branch of this.branches) {
      const symbols = this.getSnapshotSymbols(filePath, branch);
      const declaration = symbols.find((symbol) => symbol.id === id);
      if (!declaration) continue;
      found = true;
      if (isEnclosedPythonFunction(declaration, symbols)) return false;
    }
    return found;
  }

  get onSoleDuplicate(): ((winner: RankedCandidate, duplicate: RankedCandidate) => void) | undefined {
    return this.distinctByFile.size > 0 ? this.collectDistinctPartner : undefined;
  }

  private readonly collectDistinctPartner = (winner: RankedCandidate, duplicate: RankedCandidate): void => {
    const winnerKind: string = winner.metadata.chunkType;
    const exported = winnerKind === "export_statement" ? winner : duplicate;
    const expression = exported === winner ? duplicate : winner;
    const outer = exported.metadata;
    const inner = expression.metadata;
    const outerKind: string = outer.chunkType;
    if (exported.id !== expression.id
      && outerKind === "export_statement" && inner.chunkType === "function"
      && outer.filePath === inner.filePath && outer.hash !== inner.hash
      && this.distinctByFile.get(outer.filePath)?.has(`${wrapperKey(outer)}\0${wrapperKey(inner)}`)) {
      (this.distinctPartners ??= []).push({ winner, duplicate });
    }
  };

  private async isDistinctSymbolPair(first: RankedCandidate, second: RankedCandidate): Promise<boolean> {
    const firstKind: string = first.metadata.chunkType;
    const declaration = firstKind === "function_declaration" ? first : second;
    const expression = declaration === first ? second : first;
    const declarationKind: string = declaration.metadata.chunkType;
    if (declarationKind !== "function_declaration" || expression.metadata.chunkType !== "function"
      || declaration.metadata.language !== expression.metadata.language) return false;

    const { filePath, name } = declaration.metadata;
    if (!name) return false;
    const rows = this.database.getSymbolsByName(name);
    const outer = rows.find(({ id }) => id === declaration.id);
    const inner = rows.find(({ id }) => id === expression.id);
    // Both rows share the file and line range. Strict column containment
    // excludes siblings and the coincident bounds of an expression alias.
    if (!outer || !inner || outer.startCol >= inner.startCol || outer.endCol <= inner.endCol) return false;

    // Branch membership alone does not bind both symbol rows to the same
    // parser input: index checkpoints can expose old and staged IDs together.
    const hashes = this.symbolSourceHashes ??= new Map();
    if (!hashes.has(filePath)) {
      const { source } = await loadSource(this.resolveSourcePath(filePath));
      hashes.set(filePath, source === undefined ? undefined : hashContent(source));
    }
    const hash = hashes.get(filePath);
    return hash !== undefined && indexedSymbolId(filePath, outer, hash) === outer.id
      && indexedSymbolId(filePath, inner, hash) === inner.id;
  }

  async excludeIdentifierDuplicates(
    identifiers: readonly string[],
    baseline: readonly RankedCandidate[],
    lanes: readonly RankedCandidate[][],
    isEligible: (candidate: RankedCandidate) => boolean,
    reconcileSymbolOnly = false,
  ): Promise<ReadonlySet<string> | undefined> {
    // Identifier lanes can look up a chunk by name after the hybrid reranker
    // suppressed it. Reconcile only the same-range export/expression collision
    // before tier limits or fusion can make the extra row affect other results.
    const groups = new Map<string, Map<string, RankedCandidate>>();
    for (const lane of lanes) {
      for (const candidate of lane) {
        const { id, metadata } = candidate;
        const { filePath, name, startLine, endLine } = metadata;
        const kind: string = metadata.chunkType;
        const symbolDeclaration = reconcileSymbolOnly && kind === "function_declaration"
          && id === metadata.hash && isJavaScriptFamily(metadata.language);
        if ((kind !== "function" && kind !== "export_statement" && !symbolDeclaration)
          || !name || !identifiers.includes(name.toLowerCase())) continue;
        const key = `${filePath}\0${startLine}:${endLine}:${name}`;
        let group = groups.get(key);
        if (!group) groups.set(key, group = new Map());
        if (!group.has(id)) group.set(id, candidate);
      }
    }

    const collisions: RankedCandidate[][] = [];
    const exports: RankedCandidate[] = [];
    let suppressed: Set<string> | undefined;
    for (const group of groups.values()) {
      if (group.size < 2) continue;
      const candidates = [...group.values()].filter(isEligible);
      if (reconcileSymbolOnly && candidates.length === 2
        && candidates.every(({ id, metadata }) => id === metadata.hash && isJavaScriptFamily(metadata.language))
        && await this.isDistinctSymbolPair(candidates[0], candidates[1])) {
        const [winner, duplicate] = candidates;
        (suppressed ??= new Set()).add(duplicate.id);
        (this.distinctPartners ??= []).push({ winner, duplicate });
        continue;
      }
      if (!candidates.some(({ metadata }) => metadata.chunkType === "function")) continue;
      const wrappers = candidates.filter(({ metadata }) => (metadata.chunkType as string) === "export_statement");
      if (wrappers.length === 0) continue;
      collisions.push(candidates);
      exports.push(...wrappers);
    }
    if (exports.length === 0) return suppressed;
    const eligibleExports = new Set((await this.filter(exports)).map(({ id }) => id));
    if (eligibleExports.size === 0) return suppressed;
    const baselineIds = new Set(baseline.map(({ id }) => id));
    suppressed ??= new Set();
    for (const candidates of collisions) {
      if (!candidates.some(({ id }) => eligibleExports.has(id))) continue;
      const eligible = candidates.filter(({ id, metadata }) => metadata.chunkType === "function" || eligibleExports.has(id));
      const winner = eligible.find(({ id }) => baselineIds.has(id)) ?? eligible[0];
      for (const duplicate of eligible) {
        if (duplicate.id === winner.id) continue;
        suppressed.add(duplicate.id);
        // A DB-only pair may never have reached the hybrid duplicate observer.
        // The same native provenance gate still governs whether it can return.
        if (eligible.length === 2) this.collectDistinctPartner(winner, duplicate);
      }
    }
    return suppressed;
  }

  appendDistinctPartners(
    results: RankedCandidate[],
    limit: number,
    isEligible: (candidate: RankedCandidate) => boolean,
  ): void {
    // Both callers slice before appending, so a fractional remainder is not a slot.
    const maxRows = Math.trunc(limit);
    if (!this.distinctPartners || results.length === 0 || results.length >= maxRows) return;
    // Only baseline survivors can authorize a partner; an added row cannot.
    const winners = new Set(results.map(({ id }) => id));
    for (const { winner, duplicate } of this.distinctPartners) {
      if (!winners.has(winner.id) || !isEligible(duplicate)) continue;
      const { filePath } = duplicate.metadata;
      const key = wrapperKey(duplicate.metadata);
      const alreadyPresent = results.some(({ id, metadata }) =>
        id === duplicate.id || (metadata.filePath === filePath && wrapperKey(metadata) === key));
      if (!alreadyPresent) results.push(duplicate);
      winners.delete(winner.id);
      if (results.length >= maxRows) return;
    }
  }

  async filter(candidates: RankedCandidate[]): Promise<RankedCandidate[]> {
    const [filtered] = await this.filterLanes(candidates);
    return filtered;
  }

  async filterLanes(...lanes: RankedCandidate[][]): Promise<RankedCandidate[][]> {
    let filesToRead: Set<string> | undefined;
    for (const candidates of lanes) {
      for (const { metadata } of candidates) {
        if (needsFunctionProof(metadata.chunkType, metadata.language) && !this.keysByFile.has(metadata.filePath)) {
          (filesToRead ??= new Set()).add(metadata.filePath);
        }
      }
    }
    if (filesToRead) {
      const branches = [...this.branches].sort();
      const queued: Array<{ storedPath: string; mayUseEmbedding: boolean }> = [];
      try {
        // Every eligible snapshot gets a first pass. The native scheduler
        // reloads only continuations refused by the pending memory cap.
        for (const storedPath of [...filesToRead].sort()) {
          const sourcePath = this.resolveSourcePath(storedPath);
          const loaded = await loadSource(sourcePath);
          if (this.queueProof(storedPath, sourcePath, loaded, branches)) {
            queued.push({ storedPath, mayUseEmbedding: loaded.mayUseEmbedding });
          } else {
            this.keysByFile.set(storedPath, NO_FUNCTION_WRAPPERS);
          }
        }
        const proofs: Array<{ keys: string[]; distinctExpressions: string[]; replayBudgetExhausted: boolean }> =
          this.replay.finish((file: number, snapshotIndex: number) => {
            const { storedPath, mayUseEmbedding } = queued[file];
            const chunks = this.loadProofChunks(storedPath, mayUseEmbedding);
            const snapshot = this.snapshotFor(storedPath, branches[snapshotIndex], chunks);
            return snapshot.rows.length === 0 ? null
              : { filePath: this.resolveSourcePath(storedPath), chunks, snapshot };
          });
        for (const [index, { keys, distinctExpressions, replayBudgetExhausted }] of proofs.entries()) {
          const { storedPath } = queued[index];
          this.keysByFile.set(storedPath, new Set(keys));
          if (distinctExpressions.length > 0) this.distinctByFile.set(storedPath, new Set(distinctExpressions));
          if (replayBudgetExhausted) {
            this.logger?.search("debug", "Legacy function replay budget exhausted", { filePath: storedPath });
          }
        }
      } catch (error) {
        this.replay.discard();
        throw error;
      }
    }
    const isEligible = ({ id, metadata }: RankedCandidate): boolean => {
      const kind: string = metadata.chunkType;
      // Symbol-only candidates can contain declarations that chunk traversal
      // skipped. Python's indexed enclosing declarations distinguish methods
      // and nested definitions from free functions without requiring source.
      if (id === metadata.hash
        && (kind === "function_definition" || kind === "function_item")) {
        return kind === "function_definition" && metadata.language === "python"
          && this.isFreePythonFunction(id, metadata.filePath);
      }
      return !needsFunctionProof(kind, metadata.language)
        || this.keysByFile.get(metadata.filePath)?.has(wrapperKey(metadata)) === true;
    };
    return lanes.map((candidates) => candidates.filter(isEligible));
  }
}
