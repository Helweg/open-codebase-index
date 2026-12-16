import type { Stats } from "fs";
import { existsSync, readFileSync, statSync, writeFileSync, renameSync, rmSync, unlinkSync, mkdirSync, promises as fsPromises } from "fs";
import * as path from "path";
import { performance } from "perf_hooks";
import { execFile } from "child_process";
import { promisify } from "util";
import PQueue from "p-queue";
import pRetry from "p-retry";

import { loadMergedConfig } from "../config/merger.js";
import { type EmbeddingBatchConfig, type EmbeddingFallbackConfig, FORCE_REBUILD_OVERRIDE_FLAG, parseConfig, ParsedCodebaseIndexConfig, type RerankerConfig } from "../config/schema.js";
import { ConfiguredProviderInfo, resolveConfiguredEmbeddingProvider } from "../embeddings/detector.js";
import { EmbeddingFallbackError, reportEmbeddingFallback } from "../embeddings/fallback.js";
import {
  createEmbeddingProvider,
  EmbeddingProviderInterface,
  CustomProviderNonRetryableError,
} from "../embeddings/provider.js";
import { collectFiles, isExcludedByPatterns, type SkippedFile } from "../utils/files.js";
import { createCostEstimate, CostEstimate, DryRunEstimate } from "../utils/cost.js";
import { Logger, initializeLogger } from "../utils/logger.js";
import {
  VectorIntegrityError,
  VectorStore,
  InvertedIndex,
  Database,
  parseFiles,
  createEmbeddingTexts,
  generateChunkId,
  generateChunkHash,
  ChunkMetadata,
  ChunkData,
  hashFile,
  hashContent,
  extractCalls,
  parseFileAsText,
  estimateTokens,
} from "../native/index.js";
import type { ParsedFile, SymbolData, CallEdgeData, PathHopData, ReachabilityData, CommunityData, CommunityCouplingData, CentralityData } from "../native/index.js";
import { getBranchOrDefault, getBaseBranch, isGitRepo } from "../git/index.js";
import { isFullGitCommit, resolveLocalGitCommit, withMaterializedBranch } from "../git/branch-materialization.js";
import { runGit } from "../git/branch-resolution.js";
import type { HostMode } from "../config/host.js";
import { isProjectIndexPathOwnedByProject, resolveProjectIndexPath } from "../config/paths.js";
import { resolveMatchedRepositoryRoute, type RepositoryRoute } from "../config/repository-route.js";
import { getChangedFiles, getWorkingTreeChanges } from "../tools/changed-files.js";
import type { SharedPrImpactArgs } from "../tools/contracts.js";
import type { PrImpactResult } from "./pr-impact-types.js";
import { IndexIntegrityError, UnsupportedIndexOperationError, type IndexIntegrityIssue } from "./errors.js";
export { IndexIntegrityError, UnsupportedIndexOperationError, type IndexIntegrityIssue } from "./errors.js";
import {
  clearVectorIntegrityFailure,
  getKnownVectorIntegrityFailure,
  inspectVectorPublication,
  recordVectorIntegrityFailure,
  type VectorIntegrityFailure,
  type VectorPublication,
} from "./vector-publication.js";
import { getChunkGitBlame, type GitBlameMetadata } from "./git-blame.js";
import { applyBranchPrune, BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY, BRANCH_SEED_METADATA_PREFIXES, collectBranchPruneOrphans, planBranchPrune, withoutLiveCatalogs, type BranchPrunePlan, type BranchPruneResult } from "./branch-prune.js";
import { listWorktreeCatalogIdentities } from "../git/worktree-catalogs.js";
import { analyzeQueryIntent, extractFilePathHint, isExplicitIdentifierLookup, stripFilePathHint } from "./intent-aware-ranking.js";
import {
  applyCommunityBoost,
  classifyQueryIntentRaw,
  diversifyCandidatesByFile,
  fuseConceptualLanes,
  rankHybridResults,
  rankSemanticOnlyResults,
  type RankedCandidate,
} from "./search-ranking.js";
export {
  applyCommunityBoost,
  fuseResultsRrf,
  fuseResultsWeighted,
  rankHybridResults,
  rankSemanticOnlyResults,
  rerankResults,
} from "./search-ranking.js";
import { inferExactSymbolFromQuery } from "../tools/symbol-inference.js";
import { CALL_GRAPH_SYMBOL_CHUNK_TYPES } from "./call-graph-constants.js";
export { CALL_GRAPH_SYMBOL_CHUNK_TYPES } from "./call-graph-constants.js";
import {
  buildDeterministicIdentifierPass,
  buildIdentifierDefinitionLane,
  classifyExternalRerankBand,
  extractCodeTermHints,
  extractIdentifierHints,
  extractPrimaryIdentifierQueryHint,
  isImplementationChunkType,
  isLikelyImplementationPath,
  pathMatchesHint,
  splitPathTokens,
  tokenizeTextForRanking,
  type ExternalRerankBand,
} from "./definition-ranking.js";
export { extractFilePathHint, stripFilePathHint } from "./intent-aware-ranking.js";
import {
  acquireIndexLock,
  completeLeaseRecovery,
  createLeaseTemporaryPath,
  recoverLeaseArtifacts,
  releaseIndexLock,
  removeLeaseTemporaryPath,
  setIndexLockClearRecoveryState,
  type IndexLockClearRecoveryState,
  type IndexLockLease,
  type IndexLockOwner,
  type IndexMutationOperation,
} from "./index-lock.js";
import {
  type PendingChunk,
  type SerializedFailedBatch,
  createPendingChunkStorageText,
  createPendingEmbeddingRequestBatches,
  getPendingChunkFilePath,
  getUniquePendingChunksFromRequests,
  hasAllEmbeddingParts,
  normalizeFailedBatch,
  poolEmbeddingVectors,
} from "./embedding-batches.js";
import {
  createFailedBatchWriter,
  readFailedBatchRecords,
  writeFailedBatchRecords,
  type FailedBatchRecordInput,
  type FailedBatchWriter,
} from "./failed-state-persistence.js";
import { iterateOrderedFileBatches, type FileBatchLimits } from "./file-batches.js";
import { canonicalizePathForComparison } from "../utils/canonical-path.js";
import {
  createProviderRequestSignal,
  isOperationInterruption,
  ProviderRequestError,
  raceWithOperationSignal,
  throwIfOperationAborted,
} from "../utils/operation-control.js";
import { summarizeCallGraphCoverage, type CallGraphCoverage } from "./call-graph-coverage.js";
import { createGoDirectCallClassifier, isGoFilePath } from "./go-package-resolution.js";
import { isPythonFilePath } from "./python-import-resolution.js";
import {
  declaredPackageFormat,
  getLocalWorkspacePackageManifestPaths,
  getLocalWorkspacePackages,
  isJavaScriptFamilyFilePath,
  LocalModuleCallResolver,
  MODULE_FORMAT_DEPENDENCY_PREFIX,
  moduleDependencyKeysForPath,
  WORKSPACE_PACKAGE_DEPENDENCY_PREFIX,
  TsConfigPathAliasCache,
} from "./local-module-resolution.js";
import type { ResolutionConfigState } from "./resolution-config-state.js";
import {
  computeResolutionConfigState,
  createResolutionConfigChange,
  isRawTextResolutionConfigHash,
  parseResolutionConfigState,
} from "./resolution-config-state.js";
import {
  buildKnowledgeBaseReuseCache,
  computeKnowledgeBaseRoots,
  KNOWLEDGE_BASE_REUSE_CACHE_FILE,
  loadKnowledgeBaseReuseCache,
  selectReusableKnowledgeBaseFiles,
  serializeKnowledgeBaseReuseCache,
  type KnowledgeBaseReuseCache,
  type KnowledgeBaseReuseCandidate,
  type KnowledgeBaseReuseEntry,
} from "./knowledge-base-reuse.js";
import { getPackageVersion } from "../package-metadata.js";
import { generatePreparedChunkId, PDF_EXTRACTION_VERSION, prepareDocument, prepareDocuments } from "../documents/prepare.js";
import { PdfExtractionError } from "../documents/pdf.js";
import {
  prepareScipTypeScriptEnrichment,
  type PreparedScipEnrichment,
} from "./scip-typescript-enrichment.js";

export const CALL_GRAPH_LANGUAGES = new Set(["typescript", "tsx", "javascript", "jsx", "python", "go", "rust", "swift", "php", "apex", "zig", "gdscript", "matlab", "bash", "c", "cpp", "metal", "kotlin"]);

type MarkupChunkContentCache = Map<string, Promise<Map<string, string>>>;

export function shouldRetryEmbeddingRequest(error: unknown): boolean {
  return !isOperationInterruption(error)
    && !(error instanceof CustomProviderNonRetryableError)
    && !(error instanceof ProviderRequestError && error.retryable === false);
}
// Languages whose identifiers are case-insensitive at the language level.
// The Rust call_extractor lowercases callee names for these languages (except
// constructors and imports), so same-file resolution in this file must use
// the same normalization when looking up symbols by name. Keep this set in
// sync with the matching branch in native/src/call_extractor.rs.
export const CASE_INSENSITIVE_LANGUAGES = new Set(["apex", "php"]);

function candidateOverlapsSymbol(candidate: RankedCandidate, symbol: SymbolData): boolean {
  return candidate.metadata.filePath === symbol.filePath &&
    candidate.metadata.startLine <= symbol.endLine &&
    candidate.metadata.endLine >= symbol.startLine;
}

function resolveSameCommunityCandidateIds(
  query: string,
  candidates: RankedCandidate[],
  database: Database,
  branchCatalogKeys: string[],
): Set<string> {
  const anchorName = inferExactSymbolFromQuery(query);
  if (!anchorName || candidates.length === 0) {
    return new Set();
  }

  const catalogs = branchCatalogKeys.map((branchKey) => ({
    branchKey,
    symbols: database.getSymbolsForBranch(branchKey),
  }));
  const exactAnchors = catalogs.flatMap(({ branchKey, symbols }) => symbols
    .filter((symbol) => symbol.name === anchorName)
    .map((symbol) => ({ branchKey, symbol })));
  const anchors = exactAnchors.length > 0
    ? exactAnchors
    : catalogs.flatMap(({ branchKey, symbols }) => symbols
      .filter((symbol) => symbol.name.toLowerCase() === anchorName.toLowerCase())
      .map((symbol) => ({ branchKey, symbol })));

  const uniqueAnchors = new Map(anchors.map((anchor) => [anchor.symbol.id, anchor]));
  if (uniqueAnchors.size !== 1) {
    return new Set();
  }

  const anchor = uniqueAnchors.values().next().value as { branchKey: string; symbol: SymbolData };
  const branchSymbols = catalogs.find((catalog) => catalog.branchKey === anchor.branchKey)?.symbols ?? [];
  const candidateSymbols = branchSymbols.filter((symbol) =>
    candidates.some((candidate) => candidateOverlapsSymbol(candidate, symbol))
  );
  const assignments = database.detectCommunities(
    anchor.branchKey,
    [anchor.symbol.id, ...candidateSymbols.map((symbol) => symbol.id)],
  );
  const anchorCommunity = assignments.find((assignment) => assignment.symbolId === anchor.symbol.id)?.communityId;
  if (anchorCommunity === undefined) {
    return new Set();
  }

  const sameCommunitySymbolIds = new Set(assignments
    .filter((assignment) => assignment.communityId === anchorCommunity)
    .map((assignment) => assignment.symbolId));

  return new Set(candidates
    .filter((candidate) => candidateSymbols.some((symbol) =>
      sameCommunitySymbolIds.has(symbol.id) && candidateOverlapsSymbol(candidate, symbol)
    ))
    .map((candidate) => candidate.id));
}
const PACKAGE_MANIFEST_MAX_BYTES = 64 * 1024;

// Existing indexes without this metadata are the implicit version 1.
const CALL_GRAPH_RESOLUTION_VERSION = "12";
const FILE_DEPENDENCY_GRAPH_VERSION = 3;
const MAX_SEED_ANCESTOR_CANDIDATES = 32;

function parseEdgeFingerprints(value: unknown): Map<string, string> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const fingerprints = new Map<string, string>();
  for (const [filePath, fingerprint] of Object.entries(value)) {
    if (typeof fingerprint !== "string") return null;
    fingerprints.set(filePath, fingerprint);
  }
  return fingerprints;
}
const SEED_SYMBOL_NAMESPACE_SAMPLE = 64;
const PHP_FUNCTION_SYMBOL_CHUNK_TYPES = new Set([
  "function_declaration",
  "function",
  "function_definition",
]);
const PHP_CLASS_SYMBOL_CHUNK_TYPES = new Set([
  "class_declaration",
  "class_definition",
]);
const C_FAMILY_TYPE_SYMBOL_CHUNK_TYPES = new Set(["class_specifier", "struct_specifier"]);

/**
 * A recorded SCIP TypeScript state whose outcome is "disabled" never enriched
 * the index; seeding and every later run on a branch leave one behind.
 */
function recordsScipTypeScriptEnrichment(storedState: string | null): boolean {
  if (storedState === null) return false;
  try {
    const parsed: unknown = JSON.parse(storedState);
    return typeof parsed !== "object" || parsed === null || (parsed as { outcome?: unknown }).outcome !== "disabled";
  } catch {
    return true;
  }
}

function isCompatibleCFamilyCallTarget(
  language: string,
  callType: string,
  symbolKind: string,
): boolean {
  if (language !== "c" && language !== "cpp") return true;
  if (symbolKind === "namespace_definition") return callType === "Import";
  const isTypeSymbol = C_FAMILY_TYPE_SYMBOL_CHUNK_TYPES.has(symbolKind);
  if (callType === "Constructor" || callType === "Inherits" || callType === "Implements") {
    return isTypeSymbol;
  }
  return !isTypeSymbol;
}

const EXECUTABLE_SYMBOL_CHUNK_TYPES = new Set([
  "function_declaration",
  "function",
  "arrow_function",
  "method_definition",
  "method",
  "singleton_method",
  "function_definition",
  "method_declaration",
  "function_item",
  "protocol_function_declaration",
  "init_declaration",
  "deinit_declaration",
  "subscript_declaration",
  "constructor_definition",
  "trigger_declaration",
  "test_declaration",
]);

// A type and its methods often cover the same lines. The shortest range is the
// most precise symbol to own an edge. For equal ranges, executable symbols are
// more specific than container types.
export function findEnclosingSymbol(
  symbols: readonly SymbolData[],
  line: number,
  column?: number,
): SymbolData | undefined {
  let best: SymbolData | undefined;

  for (const symbol of symbols) {
    // Properties remain navigable definitions, not executable caller scopes.
    if (symbol.kind === "property_declaration") continue;
    if (line < symbol.startLine || line > symbol.endLine) continue;
    if (
      column !== undefined &&
      ((line === symbol.startLine && column < symbol.startCol) ||
        (line === symbol.endLine && column >= symbol.endCol))
    ) {
      continue;
    }
    if (!best) {
      best = symbol;
      continue;
    }

    const span = symbol.endLine - symbol.startLine;
    const bestSpan = best.endLine - best.startLine;
    const isNarrowerPositionRange = column !== undefined &&
      span === bestSpan &&
      symbol.startLine === best.startLine &&
      symbol.endLine === best.endLine &&
      symbol.startCol >= best.startCol &&
      symbol.endCol <= best.endCol &&
      (symbol.startCol > best.startCol || symbol.endCol < best.endCol);
    const isMoreSpecificTie = span === bestSpan &&
      symbol.startLine === best.startLine &&
      EXECUTABLE_SYMBOL_CHUNK_TYPES.has(symbol.kind) &&
      !EXECUTABLE_SYMBOL_CHUNK_TYPES.has(best.kind);
    if (
      span < bestSpan ||
      (span === bestSpan && symbol.startLine > best.startLine) ||
      isNarrowerPositionRange ||
      isMoreSpecificTie
    ) {
      best = symbol;
    }
  }

  return best;
}

function float32ArrayToBuffer(arr: number[]): Buffer {
  const float32 = new Float32Array(arr);
  return Buffer.from(float32.buffer);
}

function bufferToFloat32Array(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function quoteShellWord(value: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function isRateLimitError(error: unknown): boolean {
  if (error instanceof EmbeddingFallbackError) {
    return isRateLimitError(error.primaryError) || isRateLimitError(error.fallbackError);
  }
  if (error instanceof ProviderRequestError && error.statusCode === 429) return true;
  const message = getErrorMessage(error);
  return message.includes("429") || message.toLowerCase().includes("rate limit") || message.toLowerCase().includes("too many requests");
}

function getSafeEmbeddingChunkTokenLimit(provider: ConfiguredProviderInfo): number {
  const providerMaxTokens = provider.modelInfo.maxTokens;
  const maxChunkTokens = Math.max(256, Math.floor(providerMaxTokens * 0.75));
  return Math.min(2000, maxChunkTokens);
}

// Ollama default batch caps. maxBatchItems is the count limiter; maxBatchTokens is a
// request size/time guard (ollama encodes each input independently, so the per-batch
// token sum is not bounded by the model context). 65536 allows the default 16 items
// (each input is split to <= ~1536 tokens) and is overridable via embedding.batch.
// 16 (not 32) bounds the in-flight workload: ollama concurrency is fixed at 5, so the
// worst case is 5 concurrent batches * 16 inputs (~80 texts) rather than 160.
const DEFAULT_OLLAMA_MAX_BATCH_ITEMS = 16;
const DEFAULT_OLLAMA_MAX_BATCH_TOKENS = 65_536;

export function getDynamicBatchOptions(
  provider: ConfiguredProviderInfo,
  embeddingBatch?: EmbeddingBatchConfig,
  fallback?: EmbeddingFallbackConfig | false,
): { maxBatchTokens?: number; maxBatchItems?: number } {
  // The wrapper replays a failed outer batch in full on the replica, so these
  // caps must hold when Ollama is the replica too, not only when it is the primary.
  // embedding.batch.* is documented as ollama-only, so an unrelated replica leaves
  // non-ollama providers unbatched by this layer.
  const ollamaEndpoint = provider.provider === "ollama" || fallback !== false && fallback?.provider === "ollama";
  if (!ollamaEndpoint) {
    return {};
  }
  const options = {
    maxBatchTokens: DEFAULT_OLLAMA_MAX_BATCH_TOKENS,
    maxBatchItems: DEFAULT_OLLAMA_MAX_BATCH_ITEMS,
    ...(typeof embeddingBatch?.maxBatchTokens === "number" && Number.isFinite(embeddingBatch.maxBatchTokens) ? { maxBatchTokens: embeddingBatch.maxBatchTokens } : {}),
    ...(typeof embeddingBatch?.maxBatchItems === "number" && Number.isFinite(embeddingBatch.maxBatchItems) ? { maxBatchItems: embeddingBatch.maxBatchItems } : {}),
  };
  // A non-ollama primary keeps the tighter default token cap from this layer, so the
  // default 65536 is not forwarded. An explicit embedding.batch override still applies
  // to the replica, because the wrapper replays the whole batch there.
  return provider.provider === "ollama" ? options : {
    maxBatchItems: options.maxBatchItems,
    ...(typeof embeddingBatch?.maxBatchTokens === "number" && Number.isFinite(embeddingBatch.maxBatchTokens)
      ? { maxBatchTokens: embeddingBatch.maxBatchTokens }
      : {}),
  };
}

function isSqliteCorruptionError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes("database disk image is malformed")
    || message.includes("file is not a database")
    || message.includes("database schema is corrupt")
    || message.includes("sqlite_corrupt");
}

/** The repair stopped rather than change something that is not its to change. */
class VectorRepairBlockedError extends Error {}

export interface IndexStats {
  mode?: "hybrid" | "structural";
  totalFiles: number;
  totalChunks: number;
  indexedChunks: number;
  failedChunks: number;
  tokensUsed: number;
  durationMs: number;
  existingChunks: number;
  removedChunks: number;
  skippedFiles: SkippedFile[];
  parseFailures: string[];
  failedBatchesPath?: string;
  warning?: string;
  resetCorruptedIndex?: boolean;
  /** Files whose hash, version, or module dependencies required reprocessing. */
  reprocessedFiles?: number;
  /** Files whose call sites were extracted and resolved this run. */
  callExtractionFiles?: number;
  /** Branch catalog key a new branch was seeded from. */
  seededFrom?: string;
  /** Why a new branch was built without seeding. */
  seedFallbackReason?: string;
}

type LoadedIndexState = {
  mode: "hybrid";
  store: VectorStore;
  provider: EmbeddingProviderInterface;
  configuredProviderInfo: ConfiguredProviderInfo;
  invertedIndex: InvertedIndex;
  database: Database;
} | {
  mode: "structural";
  store: null;
  provider: null;
  configuredProviderInfo: null;
  invertedIndex: InvertedIndex;
  database: Database;
};

function requireLoadedCapability<T>(value: T | null, capability: string): T {
  if (value === null) {
    throw new UnsupportedIndexOperationError(`${capability} is unavailable in structural indexing mode.`);
  }
  return value;
}

export interface IndexerRuntimeOptions {
  materializedProjectRoot?: string;
  branchName?: string;
  catalogIdentity?: string;
  expectedCommit?: string;
  indexPath?: string;
  /** Read-only SQLite source override. Vector and keyword artifacts remain at indexPath. */
  readOnlyDatabasePath?: string;
  /** Internal test and benchmark override. Production uses the fixed limits. */
  fileBatchLimits?: FileBatchLimits;
  /** Internal test and benchmark override. Production uses a fixed default. */
  checkpointIntervalChunks?: number;
}

export interface BranchIndexResult {
  prepared: boolean;
  stats?: IndexStats;
}

interface CorruptedIndexResetResult {
  warning: string;
  resetCorruptedIndex: true;
}

export interface SearchResult {
  filePath: string;
  startLine: number;
  endLine: number;
  /** Canonical declaration columns; absent on non-definition retrieval chunks. */
  startCol?: number;
  endCol?: number;
  content: string;
  score: number;
  chunkType: string;
  name?: string;
  blame?: GitBlameMetadata;
  documentLocation?: ChunkMetadata["documentLocation"];
}

interface CandidateSnapshot {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  score: number;
  chunkType: string;
  name?: string;
}

export interface SearchTrace {
  semanticCandidates: CandidateSnapshot[];
  keywordCandidates: CandidateSnapshot[];
  hybridCandidates: CandidateSnapshot[];
  postExternalRerankCandidates: CandidateSnapshot[];
  tieredCandidates: CandidateSnapshot[];
  finalCandidates: CandidateSnapshot[];
}

interface SearchOptions {
  hybridWeight?: number;
  fileType?: string;
  directory?: string;
  chunkType?: string;
  contextLines?: number;
  filterByBranch?: boolean;
  metadataOnly?: boolean;
  definitionIntent?: boolean;
  /** Soft ranking preference for context retrieval. Unlike definitionIntent, this never filters candidates. */
  prioritizeSourcePaths?: boolean;
  blameAuthor?: string;
  blameSha?: string;
  blameSince?: string;
  blameUntil?: string;
  trace?: (trace: SearchTrace) => void;
  signal?: AbortSignal;
  setPhase?: (phase: string) => void | Promise<void>;
  heartbeat?: () => void | Promise<void>;
}

export interface IndexOperationOptions {
  signal?: AbortSignal;
  setPhase?: (phase: string) => void | Promise<void>;
  heartbeat?: () => void | Promise<void>;
  onProviderError?: (error: ProviderRequestError) => void;
}

export interface KeywordFileCandidateResult {
  filePaths: string[];
  capped: boolean;
}

export const MAX_KEYWORD_FILE_CANDIDATE_CHUNKS = 800;

export interface HealthCheckResult {
  removed: number;
  filePaths: string[];
  gcOrphanEmbeddings: number;
  gcOrphanChunks: number;
  gcOrphanSymbols: number;
  gcOrphanCallEdges: number;
  warning?: string;
  resetCorruptedIndex?: boolean;
}

export interface StatusResult {
  indexed: boolean;
  mode?: "hybrid" | "structural";
  vectorCount: number;
  indexedChunkCount?: number;
  branchReadiness?: BranchReadiness;
  /** Pending branch storage migration, not file freshness; absent when the database is unreadable. */
  migrationRequired?: boolean;
  checkoutBranch?: string;
  provider: string;
  model: string;
  indexPath: string;
  currentBranch: string;
  baseBranch: string;
  compatibility: IndexCompatibility | null;
  failedBatchesCount: number;
  failedBatchesPath?: string;
  warning?: string;
  /** Parts of the store that could not be read; absent when every part was. */
  readIssues?: IndexReadIssue[];
}

export interface VectorRepairResult {
  /**
   * `healthy`: the vector index loaded, nothing was rebuilt. `repaired`: it was
   * rebuilt from the stored embeddings. `incomplete`: some chunks have no stored
   * embedding, so nothing was published. `unsupported`: this store has no
   * source to rebuild from.
   */
  outcome: "healthy" | "repaired" | "incomplete" | "unsupported";
  storePath: string;
  /** The broken publication the repair found, if any. */
  broken?: IndexIntegrityIssue;
  /** Chunks the branch catalogs name. */
  catalogChunks: number;
  /** Chunks whose vector was restored from the stored embeddings. */
  restoredChunks: number;
  /** Chunks with no chunk row or no stored embedding of the configured size. */
  missingChunks: number;
  /** Why an `unsupported` or `incomplete` store was not rebuilt, and what to do instead. */
  message?: string;
}

export interface BranchReadiness {
  state: "ready" | "missing" | "empty" | "legacy";
  activeCatalogChunkCount: number;
  registeredCatalog: boolean;
  warning?: string;
}

export type IndexFreshnessReason =
  | "current"
  | "missing"
  | "unreadable"
  | "incompatible"
  | "failed-batches"
  | "files-changed"
  | "metadata-changed"
  | "branch-changed"
  | "migration-required"
  | "keyword-index-outdated"
  | "keyword-index-unreadable";

export interface IndexFreshnessResult {
  readable: boolean;
  current: boolean;
  reason: IndexFreshnessReason;
  /** Set when the store is unreadable because its vector publication is broken on disk. */
  integrity?: IndexIntegrityIssue;
  /** With `integrity`: the read issues behind the unreadable store, as index_status words them. */
  message?: string;
}

interface LocalModuleResolutionState {
  /** Digest of the inputs the resolver reads; unchanged by config text it does not resolve with. */
  configHash: string;
  /** The digest of raw config text and missing lookups that earlier versions stored. */
  rawTextConfigHash: () => string;
  resolutionConfig: ResolutionConfigState;
  pathAliasCache: TsConfigPathAliasCache;
  workspacePackages: ReturnType<typeof getLocalWorkspacePackages>;
}

type InitializationMode = "none" | "reader" | "writer";

export interface IndexReadIssue {
  component: "vectors" | "keyword" | "database";
  message: string;
  blocking: boolean;
  /** Set when the component is broken on disk, so only a repair changes the answer. */
  integrity?: IndexIntegrityIssue;
}

interface ReaderArtifactFingerprint {
  vectors: string;
  keyword: string;
  structuralGeneration: string;
  database: string;
  databaseIdentity: string;
}

const STARTUP_WARNING_METADATA_KEY = "index.startupWarning";
const READER_ARTIFACT_RETRY_INTERVAL_MS = 1_000;

export interface IndexProgress {
  phase: "scanning" | "parsing" | "embedding" | "storing" | "complete";
  filesProcessed: number;
  totalFiles: number;
  chunksProcessed: number;
  totalChunks: number;
  currentFile?: string;
}

export type ProgressCallback = (progress: IndexProgress) => void;

interface ChangedFileDescriptor {
  storedPath: string;
  materializedPath: string;
  hash: string;
  sourceBytes: number;
}

interface RetryableFailedChunkRecord {
  chunk: PendingChunk;
  attemptCount: number;
}

interface FailedChunkRecordMetadata {
  attemptCount: number;
  error: string;
  lastAttempt: string;
  chunks: unknown[];
}

interface FailedBatchWriteState {
  writer: FailedBatchWriter<unknown>;
  recordsWritten: number;
}

interface FailedBatchProcessingState {
  state: FailedBatchWriteState;
  latestById: Map<string, FailedChunkRecordMetadata>;
  materializedRetryIds: Set<string>;
  discardedExistingRecords: boolean;
}

interface EmbeddingRateLimitState {
  backoffMs: number;
}

interface PendingChunkBatchResult {
  indexedChunks: number;
  failedChunks: number;
  tokensUsed: number;
  failedChunkIds: Set<string>;
}

function deduplicateLastById<T extends { id: string }>(items: T[]): T[] {
  const lastIndexById = new Map<string, number>();
  for (let index = 0; index < items.length; index++) {
    lastIndexById.set(items[index]!.id, index);
  }

  return items.filter((item, index) => lastIndexById.get(item.id) === index);
}

function getFailedBatchGroupKey(record: Pick<SerializedFailedBatch, "error" | "attemptCount" | "lastAttempt">): string {
  return `${record.attemptCount}:${record.lastAttempt}:${record.error}`;
}

function getPendingChunkId(rawChunk: unknown): string | null {
  if (!rawChunk || typeof rawChunk !== "object") {
    return null;
  }
  const id = (rawChunk as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

type SearchFilterOptions = {
  fileType?: string;
  directory?: string;
  chunkType?: string;
  blameAuthor?: string;
  blameSha?: string;
  blameSince?: string;
  blameUntil?: string;
};

function parseBlameTimestamp(value: string, endOfDay: boolean): number | null {
  let timestampMs = Date.parse(value);
  if (Number.isNaN(timestampMs)) return null;
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    timestampMs += 24 * 60 * 60 * 1000 - 1;
  }
  return Math.floor(timestampMs / 1000);
}

function metadataFromBlame(blame: GitBlameMetadata | undefined): Partial<ChunkMetadata> {
  if (!blame) {
    return {};
  }

  return {
    blameSha: blame.sha,
    blameAuthor: blame.author,
    blameAuthorEmail: blame.authorEmail,
    blameCommittedAt: blame.committedAt,
    blameSummary: blame.summary,
  };
}

function blameFromChunkData(chunk: ChunkData | null): GitBlameMetadata | undefined {
  if (!chunk?.blameSha || !chunk.blameAuthor || !chunk.blameAuthorEmail || chunk.blameCommittedAt === undefined || !chunk.blameSummary) {
    return undefined;
  }

  return {
    sha: chunk.blameSha,
    author: chunk.blameAuthor,
    authorEmail: chunk.blameAuthorEmail,
    committedAt: chunk.blameCommittedAt,
    summary: chunk.blameSummary,
  };
}

function blameFromMetadata(metadata: ChunkMetadata): GitBlameMetadata | undefined {
  if (!metadata.blameSha || !metadata.blameAuthor || !metadata.blameAuthorEmail || metadata.blameCommittedAt === undefined || !metadata.blameSummary) {
    return undefined;
  }

  return {
    sha: metadata.blameSha,
    author: metadata.blameAuthor,
    authorEmail: metadata.blameAuthorEmail,
    committedAt: metadata.blameCommittedAt,
    summary: metadata.blameSummary,
  };
}

function hasBlameMetadata(metadata: ChunkMetadata): boolean {
  return blameFromMetadata(metadata) !== undefined;
}

interface RerankDocumentPayload {
  id: string;
  text: string;
}

interface IndexMetadata {
  indexVersion: string;
  pathStorageVersion: string;
  embeddingProvider: string;
  embeddingModel: string;
  embeddingDimensions: number;
  embeddingStrategyVersion: string;
  createdAt: string;
  updatedAt: string;
}

enum IncompatibilityCode {
  DIMENSION_MISMATCH = "DIMENSION_MISMATCH",
  MODEL_MISMATCH = "MODEL_MISMATCH",
  EMBEDDING_STRATEGY_MISMATCH = "EMBEDDING_STRATEGY_MISMATCH",
  PATH_STORAGE_MISMATCH = "PATH_STORAGE_MISMATCH",
}

interface IndexCompatibility {
  compatible: boolean;
  code?: IncompatibilityCode;
  reason?: string;
  storedMetadata?: IndexMetadata;
}

const INDEX_METADATA_VERSION = "1";
const PROJECT_PATH_STORAGE_VERSION = "2";
const GLOBAL_PATH_STORAGE_VERSION = "1";
const EMBEDDING_STRATEGY_VERSION = "2";
const INHERITED_INDEX_RECOVERY_REFUSAL =
  "Interrupted indexing recovery is unsafe while using an inherited worktree index. " +
  "Run index_codebase with force=true to create a local project index boundary.";
const JAVASCRIPT_PARSER_VERSION = "3";
const SWIFT_PARSER_VERSION = "2";
const METAL_PARSER_VERSION = "1";
const MARKUP_PARSER_VERSION = "1";
const KOTLIN_PARSER_VERSION = "1";
const RUBY_PARSER_VERSION = "1";
const SYMBOL_EXTRACTOR_VERSION = "2";

function isPathWithinRoot(filePath: string, rootPath: string): boolean {
  const normalizedFilePath = path.resolve(filePath);
  const normalizedRoot = path.resolve(rootPath);
  return normalizedFilePath === normalizedRoot || normalizedFilePath.startsWith(`${normalizedRoot}${path.sep}`);
}

function isMarkupFilePath(filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return extension === ".xml" || extension === ".svg";
}

function isKotlinFilePath(filePath: string): boolean {
  const extension = path.extname(filePath).toLowerCase();
  return extension === ".kt" || extension === ".kts";
}

function promoteIdentifierMatches(
  query: string,
  combined: RankedCandidate[],
  semanticCandidates: RankedCandidate[],
  keywordCandidates: RankedCandidate[],
  database?: Database,
  branchChunkIds?: Set<string> | null,
  prioritizeSourcePaths: boolean = classifyQueryIntentRaw(query) === "source"
): RankedCandidate[] {
  if (combined.length === 0) {
    return combined;
  }

  if (!prioritizeSourcePaths) {
    return combined;
  }

  const identifierHints = extractIdentifierHints(query);
  if (identifierHints.length === 0) {
    return combined;
  }

  const combinedById = new Map(combined.map((candidate) => [candidate.id, candidate]));
  const candidateUnion = new Map<string, RankedCandidate>();
  for (const candidate of semanticCandidates) {
    candidateUnion.set(candidate.id, candidate);
  }
  for (const candidate of keywordCandidates) {
    if (!candidateUnion.has(candidate.id)) {
      candidateUnion.set(candidate.id, candidate);
    }
  }

  if (database) {
    for (const identifier of identifierHints) {
      const symbols = database.getSymbolsByName(identifier);
      for (const symbol of symbols) {
        const chunks = database.getChunksByFile(symbol.filePath);
        for (const chunk of chunks) {
          if (branchChunkIds && !branchChunkIds.has(chunk.chunkId)) {
            continue;
          }

          const chunkType = ((chunk.nodeType ?? "other") as ChunkMetadata["chunkType"]);
          if (!isImplementationChunkType(chunkType)) {
            continue;
          }

          if (!isLikelyImplementationPath(chunk.filePath)) {
            continue;
          }

          if (chunk.startLine > symbol.startLine || chunk.endLine < symbol.endLine) {
            continue;
          }

          const existing = combinedById.get(chunk.chunkId) ?? candidateUnion.get(chunk.chunkId);
          const metadata: ChunkMetadata = existing?.metadata ?? {
            filePath: chunk.filePath,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            chunkType,
            name: chunk.name ?? undefined,
            language: chunk.language,
            hash: chunk.contentHash,
            ...metadataFromBlame(blameFromChunkData(chunk)),
          };

          const baselineScore = existing?.score ?? 0.5;
          candidateUnion.set(chunk.chunkId, {
            id: chunk.chunkId,
            score: Math.min(1, baselineScore + 0.5),
            metadata,
          });
        }
      }
    }
  }

  const promoted: RankedCandidate[] = [];
  for (const candidate of candidateUnion.values()) {
    const filePathLower = candidate.metadata.filePath.toLowerCase();
    const nameLower = (candidate.metadata.name ?? "").toLowerCase();
    const exactIdentifierMatch = identifierHints.some((hint) => nameLower === hint);
    const hasIdentifierMatch = exactIdentifierMatch || identifierHints.some((hint) =>
      nameLower.includes(hint) ||
      filePathLower.includes(hint)
    );

    if (!hasIdentifierMatch) {
      continue;
    }

    if (!isImplementationChunkType(candidate.metadata.chunkType)) {
      continue;
    }

    if (!isLikelyImplementationPath(candidate.metadata.filePath)) {
      continue;
    }

    const existing = combinedById.get(candidate.id) ?? candidate;
    const rescueBoost = exactIdentifierMatch ? 0.45 : 0.25;
    const boostedScore = Math.min(1, Math.max(existing.score, candidate.score) + rescueBoost);
    promoted.push({
      id: existing.id,
      score: boostedScore,
      metadata: existing.metadata,
    });
  }

  if (promoted.length === 0) {
    return combined;
  }

  promoted.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const promotedIds = new Set(promoted.map((candidate) => candidate.id));
  const remainder = combined.filter((candidate) => !promotedIds.has(candidate.id));
  return [...promoted, ...remainder];
}

export function buildSymbolDefinitionLane(
  query: string,
  database: Database,
  branchChunkIds: Set<string> | null,
  branchSymbolIds: Set<string> | null,
  limit: number,
  fallbackCandidates: RankedCandidate[],
  prioritizeSourcePaths: boolean = classifyQueryIntentRaw(query) === "source",
  allowNonSourcePaths: boolean = false,
): RankedCandidate[] {
  if (!prioritizeSourcePaths) {
    return [];
  }

  const identifierHints = extractIdentifierHints(query);
  const codeTermHints = extractCodeTermHints(query);
  if (identifierHints.length === 0 && codeTermHints.length === 0) {
    return [];
  }

  const symbolCandidates = new Map<string, RankedCandidate>();
  const filePathHint = extractFilePathHint(query);
  const primaryHint = extractPrimaryIdentifierQueryHint(query);

  const upsertChunkCandidate = (
    chunk: ReturnType<Database["getChunksByName"]>[number],
    identifier: string,
    normalizedIdentifier: string,
    baseScore?: number
  ): boolean => {
    if (branchChunkIds && !branchChunkIds.has(chunk.chunkId)) {
      return false;
    }

    const chunkType = (chunk.nodeType ?? "other") as ChunkMetadata["chunkType"];
    if (!isImplementationChunkType(chunkType)) {
      return false;
    }

    if (!allowNonSourcePaths && !isLikelyImplementationPath(chunk.filePath)) {
      return false;
    }

    const nameLower = (chunk.name ?? "").toLowerCase();
    const exactName =
      nameLower === identifier ||
      nameLower.replace(/_/g, "") === normalizedIdentifier;
    const base = baseScore ?? (exactName ? 0.99 : 0.88);

    const existing = symbolCandidates.get(chunk.chunkId);
    if (!existing || base > existing.score) {
      symbolCandidates.set(chunk.chunkId, {
        id: chunk.chunkId,
        score: base,
        metadata: {
          filePath: chunk.filePath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          chunkType,
          name: chunk.name ?? undefined,
          language: chunk.language,
          hash: chunk.contentHash,
          ...metadataFromBlame(blameFromChunkData(chunk)),
        },
      });
    }
    return true;
  };

  const normalizedHints = identifierHints
    .flatMap((hint) => [
      hint,
      hint.replace(/_/g, ""),
      hint.replace(/_/g, "-")
    ])
    .filter((hint, idx, arr) => hint.length >= 3 && arr.indexOf(hint) === idx)
    .slice(0, 6);

  for (const identifier of normalizedHints) {
    const symbols = [
      ...database.getSymbolsByName(identifier),
      ...database.getSymbolsByNameCi(identifier),
    ];

    const chunksByName = [
      ...database.getChunksByName(identifier),
      ...database.getChunksByNameCi(identifier),
    ];

    const normalizedIdentifier = identifier.replace(/_/g, "");

    const dedupSymbols = new Map<string, typeof symbols[number]>();
    for (const symbol of symbols) {
      dedupSymbols.set(symbol.id, symbol);
    }

    for (const symbol of dedupSymbols.values()) {
      if (branchSymbolIds && !branchSymbolIds.has(symbol.id)) {
        continue;
      }
      if (filePathHint && !pathMatchesHint(symbol.filePath, filePathHint)) {
        continue;
      }

      const chunks = database.getChunksByFile(symbol.filePath);
      let foundCoveringChunk = false;
      for (const chunk of chunks) {
        if (chunk.startLine > symbol.startLine || chunk.endLine < symbol.endLine) {
          continue;
        }

        const chunkName = (chunk.name ?? "").toLowerCase();
        const symbolName = symbol.name.toLowerCase();
        if (chunkName !== symbolName && chunkName.replace(/_/g, "") !== symbolName.replace(/_/g, "")) {
          continue;
        }

        foundCoveringChunk = upsertChunkCandidate(chunk, identifier, normalizedIdentifier) || foundCoveringChunk;
      }

      if (foundCoveringChunk || (!allowNonSourcePaths && !isLikelyImplementationPath(symbol.filePath))) {
        continue;
      }

      const symbolName = symbol.name.toLowerCase();
      const exactName =
        symbolName === identifier ||
        symbolName.replace(/_/g, "") === normalizedIdentifier;
      const score = exactName ? 0.99 : 0.88;
      const existing = symbolCandidates.get(symbol.id);
      if (!existing || score > existing.score) {
        symbolCandidates.set(symbol.id, {
          id: symbol.id,
          score,
          metadata: {
            filePath: symbol.filePath,
            startLine: symbol.startLine,
            endLine: symbol.endLine,
            chunkType: symbol.kind as ChunkMetadata["chunkType"],
            name: symbol.name,
            language: symbol.language,
            hash: symbol.id,
          },
        });
      }
    }

    const dedupChunksByName = new Map<string, typeof chunksByName[number]>();
    for (const chunk of chunksByName) {
      dedupChunksByName.set(chunk.chunkId, chunk);
    }

    for (const chunk of dedupChunksByName.values()) {
      if (filePathHint && !pathMatchesHint(chunk.filePath, filePathHint)) {
        continue;
      }
      upsertChunkCandidate(chunk, identifier, normalizedIdentifier);
    }
  }

  if (filePathHint && primaryHint) {
    const primaryChunks = [
      ...database.getChunksByName(primaryHint),
      ...database.getChunksByNameCi(primaryHint),
    ];
    const dedupPrimaryChunks = new Map<string, typeof primaryChunks[number]>();
    for (const chunk of primaryChunks) {
      dedupPrimaryChunks.set(chunk.chunkId, chunk);
    }

    for (const chunk of dedupPrimaryChunks.values()) {
      if (!pathMatchesHint(chunk.filePath, filePathHint)) {
        continue;
      }
      const normalizedPrimary = primaryHint.replace(/_/g, "");
      upsertChunkCandidate(chunk, primaryHint, normalizedPrimary, 1.0);
    }
  }

  const ranked = Array.from(symbolCandidates.values()).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (ranked.length === 0) {
    const implementationFallback = fallbackCandidates.filter((candidate) =>
      isImplementationChunkType(candidate.metadata.chunkType) &&
      (allowNonSourcePaths || isLikelyImplementationPath(candidate.metadata.filePath))
    );

    for (const candidate of implementationFallback) {
      const nameLower = (candidate.metadata.name ?? "").toLowerCase();
      const pathLower = candidate.metadata.filePath.toLowerCase();

      const exactHintMatch = normalizedHints.some((hint) => nameLower === hint || nameLower.replace(/_/g, "") === hint.replace(/_/g, ""));
      const tokenizedName = tokenizeTextForRanking(candidate.metadata.name ?? "");
      const tokenHits = codeTermHints.filter((term) => tokenizedName.has(term) || pathLower.includes(term)).length;

      if (!exactHintMatch && tokenHits === 0) {
        continue;
      }

      const laneScore = exactHintMatch
        ? Math.min(1, Math.max(candidate.score, 0.97))
        : Math.min(0.95, Math.max(candidate.score, 0.82 + tokenHits * 0.03));
      symbolCandidates.set(candidate.id, {
        id: candidate.id,
        score: laneScore,
        metadata: candidate.metadata,
      });
    }

    if (symbolCandidates.size === 0) {
      const queryTokenSet = tokenizeTextForRanking(query);
      const rankedFallback = implementationFallback
        .map((candidate) => {
          const nameTokens = tokenizeTextForRanking(candidate.metadata.name ?? "");
          const pathTokens = splitPathTokens(candidate.metadata.filePath);
          let overlap = 0;
          for (const token of queryTokenSet) {
            if (nameTokens.has(token) || pathTokens.has(token)) {
              overlap += 1;
            }
          }
          const overlapScore = queryTokenSet.size > 0 ? overlap / queryTokenSet.size : 0;
          return {
            candidate,
            overlapScore,
          };
        })
        .filter((entry) => entry.overlapScore > 0)
        .sort((a, b) => b.overlapScore - a.overlapScore || b.candidate.score - a.candidate.score)
        .slice(0, Math.max(limit, 3));

      for (const entry of rankedFallback) {
        symbolCandidates.set(entry.candidate.id, {
          id: entry.candidate.id,
          score: Math.min(0.94, Math.max(entry.candidate.score, 0.8 + entry.overlapScore * 0.1)),
          metadata: entry.candidate.metadata,
        });
      }
    }
  }

  const withFallback = Array.from(symbolCandidates.values()).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return withFallback.slice(0, Math.max(limit * 2, limit));
}

export function mergeTieredResults(
  symbolLane: RankedCandidate[],
  hybridLane: RankedCandidate[],
  limit: number
): RankedCandidate[] {
  if (symbolLane.length === 0) {
    return hybridLane.slice(0, limit);
  }

  const out: RankedCandidate[] = [];
  const seen = new Set<string>();

  for (const candidate of symbolLane) {
    if (seen.has(candidate.id)) continue;
    out.push(candidate);
    seen.add(candidate.id);
    if (out.length >= limit) return out;
  }

  for (const candidate of hybridLane) {
    if (seen.has(candidate.id)) continue;
    out.push(candidate);
    seen.add(candidate.id);
    if (out.length >= limit) return out;
  }

  return out;
}

export function selectChunksWithFileCoverage<T>(chunks: T[], limit: number): T[] {
  if (limit <= 0 || chunks.length === 0) {
    return [];
  }

  if (chunks.length <= limit) {
    return chunks;
  }

  if (limit === 1) {
    return [chunks[Math.floor((chunks.length - 1) / 2)]!];
  }

  const selected: T[] = [];
  for (let index = 0; index < limit; index++) {
    const sourceIndex = Math.round(index * (chunks.length - 1) / (limit - 1));
    selected.push(chunks[sourceIndex]!);
  }
  return selected;
}

export function selectIndexableChunks<T extends { chunkType: string; documentLocation?: { kind: string } }>(
  chunks: T[],
  limit: number,
  semanticOnly: boolean,
): T[] {
  const indexableChunks = semanticOnly
    ? chunks.filter((chunk) => chunk.chunkType !== "other" || chunk.documentLocation?.kind === "pdf")
    : chunks;
  return selectChunksWithFileCoverage(indexableChunks, limit);
}

function matchesHardSearchFilters(
  candidate: RankedCandidate,
  options: SearchFilterOptions | undefined,
  projectRoot: string,
): boolean {
  if (options?.fileType) {
    const ext = candidate.metadata.filePath.split(".").pop()?.toLowerCase();
    const requestedExtension = options.fileType.trim().toLowerCase().replace(/^\./, "");
    if (ext !== requestedExtension) return false;
  }

  if (options?.directory) {
    const candidatePath = canonicalizePathForComparison(
      path.resolve(projectRoot, candidate.metadata.filePath.replace(/\\/g, path.sep)),
    );
    const directoryPath = canonicalizePathForComparison(
      path.resolve(projectRoot, options.directory.trim().replace(/\\/g, path.sep)),
    );
    if (!isPathWithinRoot(candidatePath, directoryPath)) return false;
  }

  if (options?.chunkType && candidate.metadata.chunkType !== options.chunkType) {
    return false;
  }

  if (options?.blameAuthor) {
    const author = options.blameAuthor.toLowerCase();
    const candidateAuthor = candidate.metadata.blameAuthor?.toLowerCase();
    const candidateEmail = candidate.metadata.blameAuthorEmail?.toLowerCase();
    if (candidateAuthor !== author && candidateEmail !== author) return false;
  }

  if (options?.blameSha && !candidate.metadata.blameSha?.toLowerCase().startsWith(options.blameSha.toLowerCase())) {
    return false;
  }

  if (options?.blameSince) {
    const since = parseBlameTimestamp(options.blameSince, false);
    if (since === null) return false;
    const committedAt = candidate.metadata.blameCommittedAt;
    if (committedAt === undefined || committedAt < since) return false;
  }

  if (options?.blameUntil) {
    const until = parseBlameTimestamp(options.blameUntil, true);
    if (until === null) return false;
    const committedAt = candidate.metadata.blameCommittedAt;
    if (committedAt === undefined || committedAt > until) return false;
  }

  return true;
}

function matchesSearchFilters(
  candidate: RankedCandidate,
  options: SearchFilterOptions | undefined,
  minScore: number,
  projectRoot: string,
): boolean {
  return candidate.score >= minScore && matchesHardSearchFilters(candidate, options, projectRoot);
}

function unionCandidates(
  semanticCandidates: RankedCandidate[],
  keywordCandidates: RankedCandidate[]
): RankedCandidate[] {
  const byId = new Map<string, RankedCandidate>();
  for (const candidate of semanticCandidates) {
    byId.set(candidate.id, candidate);
  }
  for (const candidate of keywordCandidates) {
    const existing = byId.get(candidate.id);
    if (!existing || candidate.score > existing.score) {
      byId.set(candidate.id, candidate);
    }
  }
  return Array.from(byId.values());
}

function isUnsupportedKeywordIndexVersion(error: unknown): boolean {
  // The native keyword loader reserves InvalidArg for incompatible tokenizer versions.
  return error instanceof Error && "code" in error && error.code === "InvalidArg";
}

export class Indexer {
  private readonly host: HostMode;
  private config: ParsedCodebaseIndexConfig;
  private projectRoot: string;
  private readonly materializedProjectRoot: string;
  private readonly branchNameOverride: string | undefined;
  private readonly catalogIdentityOverride: string | undefined;
  private readonly expectedCommitOverride: string | undefined;
  private readonly indexPathOverride: string | undefined;
  private readonly readOnlyDatabasePathOverride: string | undefined;
  private readonly projectIdentityHash: string;
  private indexPath: string;
  private store: VectorStore | null = null;
  private invertedIndex: InvertedIndex | null = null;
  private database: Database | null = null;
  private provider: EmbeddingProviderInterface | null = null;
  private configuredProviderInfo: ConfiguredProviderInfo | null = null;
  private fileHashCache: Map<string, string> = new Map();
  private fileHashCachePath: string = "";
  private fileDependencyGraphPath: string = "";
  private fileDependencyEntries: Map<string, string[]> | null = null;
  private fileDependencyModuleFormats: Map<string, string> = new Map();
  private fileDependencyResolutionConfig: ResolutionConfigState | null = null;
  private fileEdgeFingerprints: Map<string, string> | null = null;
  private failedBatchesPath: string = "";
  private currentBranch: string = "default";
  private baseBranch: string = "main";
  private logger: Logger;
  private queryEmbeddingCache: Map<string, { embedding: number[]; timestamp: number }> = new Map();
  private readonly maxQueryCacheSize = 100;
  private readonly queryCacheTtlMs = 5 * 60 * 1000;
  private readonly querySimilarityThreshold = 0.85;
  private indexCompatibility: IndexCompatibility | null = null;
  private activeIndexLease: IndexLockLease | null = null;
  private initializationPromise: Promise<void> | null = null;
  private initializationMode: InitializationMode = "none";
  private readIssues: IndexReadIssue[] = [];
  private retiredDatabases: Database[] = [];
  private readerArtifactFingerprint: ReaderArtifactFingerprint | null = null;
  private writerArtifactFingerprint: ReaderArtifactFingerprint | null = null;
  private readerArtifactRetryAfter = new Map<IndexReadIssue["component"], number>();
  /** Set while repairVectorStore holds the lease: a broken publication is then rebuilt, not refused. */
  /**
   * Set while a writer initializes for an operation that replaces the vector
   * index: a broken publication is then noted here instead of stopping it.
   * `keepArtifacts` is the repair's: nothing else in the store may be reset or
   * removed on the way.
   */
  private vectorRepair: { broken: IndexIntegrityIssue | null; keepArtifacts?: boolean } | null = null;
  private readonly fileBatchLimits?: FileBatchLimits;
  private readonly checkpointIntervalChunks?: number;
  private localModuleResolutionConfigHash: string | null = null;
  private scipTypeScriptState: PreparedScipEnrichment | null = null;
  private structuralKeywordRebuildRequired = false;

  constructor(
    projectRoot: string,
    config: ParsedCodebaseIndexConfig,
    host: HostMode,
    runtimeOptions: IndexerRuntimeOptions = {},
  ) {
    this.projectRoot = projectRoot;
    this.projectIdentityHash = this.getProjectIdentityHash(projectRoot);
    this.materializedProjectRoot = runtimeOptions.materializedProjectRoot ?? projectRoot;
    this.branchNameOverride = runtimeOptions.branchName;
    this.catalogIdentityOverride = runtimeOptions.catalogIdentity;
    if (runtimeOptions.expectedCommit !== undefined && !isFullGitCommit(runtimeOptions.expectedCommit)) {
      throw new Error(`Expected Git commit is invalid: ${JSON.stringify(runtimeOptions.expectedCommit)}`);
    }
    this.expectedCommitOverride = runtimeOptions.expectedCommit?.toLowerCase();
    this.indexPathOverride = runtimeOptions.indexPath;
    this.readOnlyDatabasePathOverride = runtimeOptions.readOnlyDatabasePath;
    this.fileBatchLimits = runtimeOptions.fileBatchLimits;
    this.checkpointIntervalChunks = runtimeOptions.checkpointIntervalChunks;
    this.config = config;
    this.host = host;
    if (isGitRepo(this.materializedProjectRoot)) {
      this.currentBranch = this.branchNameOverride ?? getBranchOrDefault(this.materializedProjectRoot);
      this.baseBranch = getBaseBranch(this.materializedProjectRoot);
    } else {
      this.currentBranch = "default";
      this.baseBranch = "default";
    }
    this.indexPath = this.getIndexPath();
    this.refreshRuntimeArtifactPaths();
    this.logger = initializeLogger(config.debug);
  }

  private getIndexPath(): string {
    const resolvedPath = this.indexPathOverride ?? resolveProjectIndexPath(this.projectRoot, this.config.scope, this.host);
    return this.config.indexing.mode === "structural"
      ? path.join(resolvedPath, "structural")
      : resolvedPath;
  }

  private toCanonicalFilePath(filePath: string): string {
    if (!path.isAbsolute(filePath)) {
      return this.resolveStoredFilePath(filePath, this.projectRoot);
    }
    if (
      path.resolve(this.materializedProjectRoot) === path.resolve(this.projectRoot)
      || !isPathWithinRoot(filePath, this.materializedProjectRoot)
    ) {
      return filePath;
    }
    return path.resolve(this.projectRoot, path.relative(this.materializedProjectRoot, filePath));
  }

  private toStoredFilePath(filePath: string): string {
    const canonicalFilePath = this.toCanonicalFilePath(filePath);
    if (
      this.config.scope !== "project"
      || !isPathWithinRoot(canonicalFilePath, this.projectRoot)
    ) {
      return canonicalFilePath;
    }

    return path.relative(this.projectRoot, canonicalFilePath).split(path.sep).join("/");
  }

  private isStoredPathExcluded(storedPath: string): boolean {
    let matchPath = storedPath.split(path.sep).join("/");
    if (path.isAbsolute(storedPath)) {
      const relativePath = path.relative(this.projectRoot, storedPath).split(path.sep).join("/");
      // Knowledge-base files live outside the project. A `../` prefix would
      // false-match hidden-file globs such as **/.*/** because `..` starts with a dot.
      // Glob-matching the raw absolute path has the same problem: default **/.*/**
      // would treat a hidden parent such as /Users/me/.work/project as excluded.
      if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
        return false;
      }
      matchPath = relativePath;
    }
    return isExcludedByPatterns(matchPath, this.config.exclude, {
      includeExcluded: this.config.indexing.includeExcluded,
    });
  }

  private resolveStoredFilePath(filePath: string, rootPath = this.projectRoot): string {
    if (path.isAbsolute(filePath)) {
      return filePath;
    }

    const resolvedPath = path.resolve(rootPath, ...filePath.split("/"));
    if (!isPathWithinRoot(resolvedPath, rootPath)) {
      throw new Error(`Stored project path escapes project root: ${JSON.stringify(filePath)}`);
    }
    return resolvedPath;
  }

  private getCanonicalStoredFilePath(filePath: string): string {
    return this.getCanonicalPath(this.resolveStoredFilePath(filePath));
  }

  private resolveFilePathRecord<T extends { filePath: string }>(record: T): T {
    return {
      ...record,
      filePath: this.resolveStoredFilePath(record.filePath),
    };
  }

  private resolveCallEdgeFilePath(edge: CallEdgeData): CallEdgeData {
    if (!edge.fromSymbolFilePath) return edge;
    return {
      ...edge,
      fromSymbolFilePath: this.resolveStoredFilePath(edge.fromSymbolFilePath),
    };
  }

  private toMaterializedFilePath(filePath: string): string {
    const storedFilePath = this.toStoredFilePath(filePath);
    if (path.isAbsolute(storedFilePath)) {
      return storedFilePath;
    }
    return this.resolveStoredFilePath(storedFilePath, this.materializedProjectRoot);
  }

  private getPreparedBranchNamespace(): string | null {
    if (!this.branchNameOverride && !this.catalogIdentityOverride) return null;
    return hashContent(this.getBranchCatalogKey()).slice(0, 16);
  }

  private getRuntimeArtifactNamespace(): string | null {
    if (this.config.scope !== "project" || this.getBranchCatalogIdentity() === "default") {
      return this.getPreparedBranchNamespace();
    }
    return hashContent(this.getBranchCatalogKey()).slice(0, 16);
  }

  private getRuntimeArtifactPath(fileName: string): string {
    const namespace = this.getRuntimeArtifactNamespace();
    if (!namespace) return path.join(this.indexPath, fileName);
    const extension = path.extname(fileName);
    const baseName = fileName.slice(0, fileName.length - extension.length);
    return path.join(this.indexPath, `${baseName}.${namespace}${extension}`);
  }

  private refreshRuntimeArtifactPaths(): void {
    this.fileHashCachePath = this.getRuntimeArtifactPath("file-hashes.json");
    this.fileDependencyGraphPath = this.getRuntimeArtifactPath("file-dependencies.json");
    this.failedBatchesPath = this.getRuntimeArtifactPath("failed-batches.json");
  }

  private buildCallGraphSymbols(parsed: ParsedFile, sourceHash: string): SymbolData[] {
    const preparedNamespace = this.config.indexing.scipTypeScript.enabled
      ? hashContent(this.getBranchCatalogKey()).slice(0, 16)
      : this.getPreparedBranchNamespace();
    return parsed.symbols
      .filter((parsedSymbol) => CALL_GRAPH_SYMBOL_CHUNK_TYPES.has(parsedSymbol.kind))
      .map((parsedSymbol) => {
        const symbolId = `sym_${hashContent(
          (preparedNamespace ? `${preparedNamespace}:` : "")
          + parsed.path + ":" + parsedSymbol.name + ":" + parsedSymbol.kind + ":"
          + parsedSymbol.startLine + ":" + parsedSymbol.startCol + ":" + sourceHash,
        ).slice(0, 16)}`;
        return {
          id: symbolId,
          filePath: parsed.path,
          name: parsedSymbol.name,
          kind: parsedSymbol.kind,
          startLine: parsedSymbol.startLine,
          startCol: parsedSymbol.startCol,
          endLine: parsedSymbol.endLine,
          endCol: parsedSymbol.endCol,
          language: parsedSymbol.language,
        };
      });
  }

  private getPreparedChunkId(chunkId: string): string {
    const namespace = this.getPreparedBranchNamespace();
    return namespace ? `${chunkId}_${namespace}` : chunkId;
  }

  private getMaterializedKnowledgeBases(): string[] {
    const canonicalProjectRoot = this.getCanonicalPath(this.projectRoot);
    return this.config.knowledgeBases.map((knowledgeBase) => {
      const configuredPath = path.isAbsolute(knowledgeBase)
        ? knowledgeBase
        : path.resolve(this.projectRoot, knowledgeBase);
      const canonicalPath = this.getCanonicalPath(configuredPath);
      if (!isPathWithinRoot(canonicalPath, canonicalProjectRoot)) {
        return canonicalPath;
      }
      return path.resolve(
        this.materializedProjectRoot,
        path.relative(canonicalProjectRoot, canonicalPath),
      );
    });
  }

  private getCanonicalPath(targetPath: string): string {
    try {
      return canonicalizePathForComparison(targetPath);
    } catch {
      return path.resolve(targetPath);
    }
  }

  private getProjectIdentityHash(projectRoot: string): string {
    return hashContent(this.getCanonicalPath(projectRoot)).slice(0, 16);
  }

  private canRecoverInterruptedProjectIndex(): boolean {
    // Every checkout of a configured repository shares one store, and recovery
    // runs under the store's writer lease, so a secondary may recover it.
    return resolveMatchedRepositoryRoute(this.projectRoot, this.host) !== null
      || this.isProjectOwnedIndexPath();
  }

  private getRoutedSecondaryCheckout(): RepositoryRoute | null {
    if (this.config.scope !== "project") return null;
    const route = resolveMatchedRepositoryRoute(this.projectRoot, this.host);
    return route && route.role !== "primary" ? route : null;
  }

  private describeSharedStoreRepairCheckout(route: RepositoryRoute): string {
    if (route.primaryPath) return `the primary checkout ${route.primaryPath}`;
    return `the primary checkout once checkouts.primary.path is set in ${route.configPath ?? "the repository config"}`;
  }

  private assertForceRebuildAllowedOnThisCheckout(): void {
    const route = this.getRoutedSecondaryCheckout();
    if (!route) return;
    throw new Error(
      "Project-scoped force rebuild is limited to the primary checkout of a shared repository store. " +
      `This checkout is secondary (${route.roleReason ?? "no primary"}). ` +
      `Run index_codebase with force=true from ${this.describeSharedStoreRepairCheckout(route)}.`
    );
  }

  private getSharedStoreRepairRefusal(route: RepositoryRoute, artifact: string, artifactPath: string, error: unknown): string {
    return `The ${artifact} ${artifactPath} of the shared repository store is unreadable. ` +
      `This checkout is secondary (${route.roleReason ?? "no primary"}) and does not reset shared store artifacts; ` +
      `repair it by running index_codebase with force=true from ${this.describeSharedStoreRepairCheckout(route)}. ` +
      `Original error: ${getErrorMessage(error)}`;
  }

  private isProjectOwnedIndexPath(): boolean {
    const ownershipPath = this.config.indexing.mode === "structural"
      ? path.dirname(this.indexPath)
      : this.indexPath;
    return isProjectIndexPathOwnedByProject(this.projectRoot, ownershipPath, this.host);
  }

  private resetLoadedIndexState(retireDatabase = false): void {
    if (this.database) {
      if (retireDatabase) {
        this.retiredDatabases.push(this.database);
      } else {
        this.database.close();
      }
    }
    this.store = null;
    this.invertedIndex = null;
    this.database = null;
    this.provider = null;
    this.configuredProviderInfo = null;
    this.indexCompatibility = null;
    this.initializationMode = "none";
    this.readIssues = [];
    this.readerArtifactFingerprint = null;
    this.writerArtifactFingerprint = null;
    this.readerArtifactRetryAfter.clear();
    this.fileHashCache.clear();
  }

  private refreshLoadedIndexState(): void {
    if (!this.store || !this.invertedIndex || !this.configuredProviderInfo) return;
    const storePath = path.join(this.indexPath, "vectors");
    if (inspectVectorPublication(storePath).layout === "absent") {
      this.store.load();
    } else {
      this.loadVectorStoreForWriter(this.store, storePath);
    }
    this.invertedIndex.load();
    this.fileHashCache.clear();
    this.loadFileHashCache();
    this.indexCompatibility = this.validateIndexCompatibility(this.configuredProviderInfo);
    this.readIssues = [];
    this.readerArtifactRetryAfter.clear();
  }

  private async withIndexMutationLease<T>(
    operation: IndexMutationOperation,
    callback: (recoveredOwners: readonly IndexLockOwner[]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    throwIfOperationAborted(signal);
    this.refreshBranchInfo();
    const lease = acquireIndexLock(this.indexPath, operation, {
      projectRoot: this.projectRoot,
      scopedRoots: this.getScopedRoots(),
    });
    this.indexPath = lease.canonicalIndexPath;
    this.refreshRuntimeArtifactPaths();
    this.activeIndexLease = lease;

    let result: T | undefined;
    let callbackError: unknown;
    let callbackFailed = false;
    try {
      result = await callback(lease.recoveries.map(({ owner }) => owner));
      throwIfOperationAborted(signal);
    } catch (error) {
      callbackFailed = true;
      callbackError = error;
    }
    if (!callbackFailed) {
      try {
        completeLeaseRecovery(lease);
        this.writerArtifactFingerprint = this.captureReaderArtifactFingerprint();
      } catch (error) {
        callbackFailed = true;
        callbackError = error;
      }
    }
    let releaseError: unknown;
    try {
      if (!releaseIndexLock(lease)) {
        releaseError = new Error(`Lost ownership of index mutation lease ${lease.owner.token}`);
        this.writerArtifactFingerprint = null;
        if (this.activeIndexLease?.owner.token === lease.owner.token) {
          this.activeIndexLease = null;
        }
      } else if (this.activeIndexLease?.owner.token === lease.owner.token) {
        this.activeIndexLease = null;
      }
    } catch (error) {
      releaseError = error;
      this.writerArtifactFingerprint = null;
      if (!existsSync(lease.lockPath) && this.activeIndexLease?.owner.token === lease.owner.token) {
        this.activeIndexLease = null;
      }
    }
    if (releaseError !== undefined) {
      if (callbackFailed) throw new AggregateError([callbackError, releaseError], "Index mutation and lease release both failed");
      throw releaseError;
    }
    if (callbackFailed) throw callbackError;
    throwIfOperationAborted(signal);
    return result as T;
  }

  private requireActiveLease(): IndexLockLease {
    if (!this.activeIndexLease) {
      throw new Error("Index mutation attempted without an active interprocess lease");
    }
    return this.activeIndexLease;
  }

  private loadFileHashCache(): void {
    this.fileDependencyEntries = null;
    this.fileDependencyModuleFormats = new Map();
    this.fileDependencyResolutionConfig = null;
    this.fileEdgeFingerprints = null;
    if (!existsSync(this.fileHashCachePath)) {
      this.fileHashCache = new Map();
      return;
    }

    try {
      const data = readFileSync(this.fileHashCachePath, "utf-8");
      const parsed = JSON.parse(data);
      this.fileHashCache = new Map(Object.entries(parsed));
      this.fileDependencyEntries = this.loadFileDependencyGraph(hashContent(data));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("Failed to load file hash cache, resetting cache state", {
        fileHashCachePath: this.fileHashCachePath,
        error: message,
      });
      this.fileHashCache = new Map();
    }
  }

  /**
   * Reads the per-file module dependency keys recorded by the last complete run.
   * The artifact is trusted only when it was written together with the exact
   * hash-cache bytes now on disk, so any other writer of the hash cache voids it.
   */
  private loadFileDependencyGraph(hashCacheFingerprint: string): Map<string, string[]> | null {
    if (!existsSync(this.fileDependencyGraphPath)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.fileDependencyGraphPath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null) return null;
      const record = parsed as Record<string, unknown>;
      if (record.version !== FILE_DEPENDENCY_GRAPH_VERSION || record.hashCacheFingerprint !== hashCacheFingerprint) return null;
      const entries = record.entries;
      if (typeof entries !== "object" || entries === null || Array.isArray(entries)) return null;
      const moduleFormats = record.moduleFormats;
      if (typeof moduleFormats !== "object" || moduleFormats === null || Array.isArray(moduleFormats)) return null;
      const loaded = new Map<string, string[]>();
      for (const [filePath, keys] of Object.entries(entries)) {
        if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === "string")) return null;
        loaded.set(filePath, keys);
      }
      const loadedFormats = new Map<string, string>();
      for (const [filePath, format] of Object.entries(moduleFormats)) {
        if (typeof format !== "string") return null;
        loadedFormats.set(filePath, format);
      }
      const edgeFingerprints = parseEdgeFingerprints(record.edgeFingerprints);
      if (!edgeFingerprints) return null;
      this.fileDependencyModuleFormats = loadedFormats;
      // Absent from graphs written before resolver inputs were recorded.
      this.fileDependencyResolutionConfig = parseResolutionConfigState(record.resolutionConfig);
      this.fileEdgeFingerprints = edgeFingerprints;
      return loaded;
    } catch (error: unknown) {
      this.logger.warn("Ignoring unreadable file dependency graph", {
        fileDependencyGraphPath: this.fileDependencyGraphPath,
        error: getErrorMessage(error),
      });
      return null;
    }
  }

  private saveFileHashCache(dependencyGraph?: {
    entries: ReadonlyMap<string, readonly string[]>;
    moduleFormats: ReadonlyMap<string, string>;
    edgeFingerprints: ReadonlyMap<string, string>;
    resolutionConfig: ResolutionConfigState;
  }): void {
    const obj: Record<string, string> = {};
    for (const [k, v] of this.fileHashCache) {
      obj[k] = v;
    }
    const serialized = JSON.stringify(obj);
    this.atomicPublishSync(this.fileHashCachePath, (tempPath) => writeFileSync(tempPath, serialized));
    if (!dependencyGraph) {
      this.fileDependencyEntries = null;
      this.fileDependencyModuleFormats = new Map();
      this.fileDependencyResolutionConfig = null;
      this.fileEdgeFingerprints = null;
      rmSync(this.fileDependencyGraphPath, { force: true });
      return;
    }
    const entries: Record<string, string[]> = {};
    for (const filePath of [...dependencyGraph.entries.keys()].sort()) {
      entries[filePath] = [...dependencyGraph.entries.get(filePath)!];
    }
    const moduleFormats: Record<string, string> = {};
    for (const filePath of [...dependencyGraph.moduleFormats.keys()].sort()) {
      moduleFormats[filePath] = dependencyGraph.moduleFormats.get(filePath)!;
    }
    const edgeFingerprints: Record<string, string> = {};
    for (const filePath of [...dependencyGraph.edgeFingerprints.keys()].sort()) {
      edgeFingerprints[filePath] = dependencyGraph.edgeFingerprints.get(filePath)!;
    }
    const graph = {
      version: FILE_DEPENDENCY_GRAPH_VERSION,
      hashCacheFingerprint: hashContent(serialized),
      entries,
      moduleFormats,
      edgeFingerprints,
      resolutionConfig: dependencyGraph.resolutionConfig,
    };
    this.atomicPublishSync(this.fileDependencyGraphPath, (tempPath) => writeFileSync(tempPath, JSON.stringify(graph)));
    this.fileDependencyEntries = new Map(Object.entries(entries));
    this.fileDependencyModuleFormats = new Map(Object.entries(moduleFormats));
    this.fileDependencyResolutionConfig = dependencyGraph.resolutionConfig;
    this.fileEdgeFingerprints = new Map(Object.entries(edgeFingerprints));
  }

  private prepareKnowledgeBaseReuse(options: {
    isStructural: boolean;
    scopedRoots: string[] | null;
    scipActive: boolean;
    upgradeKeywordTokenizer: boolean;
    localModuleResolutionConfigHash: string;
  }): {
    cache: KnowledgeBaseReuseCache;
    isCandidate: (storedPath: string, hash: string) => boolean;
    fingerprintFor: (storedPath: string) => string;
    rootFor: (storedPath: string) => string | undefined;
  } | null {
    if (
      this.config.knowledgeBases.length === 0
      || this.getPreparedBranchNamespace() !== null
      || options.isStructural
      || options.scopedRoots !== null
      || options.scipActive
      || options.upgradeKeywordTokenizer
    ) {
      return null;
    }
    const canonicalProjectRoot = this.getCanonicalPath(this.projectRoot);
    const knowledgeBaseRoots = this.config.knowledgeBases
      .map((knowledgeBase) => this.getCanonicalPath(path.resolve(this.projectRoot, knowledgeBase)))
      .filter((root) => !isPathWithinRoot(root, canonicalProjectRoot))
      .sort((left, right) => right.length - left.length);
    if (knowledgeBaseRoots.length === 0) return null;

    const cache = loadKnowledgeBaseReuseCache(
      path.join(this.indexPath, KNOWLEDGE_BASE_REUSE_CACHE_FILE),
      (error) => this.logger.warn("Failed to load knowledge-base reuse cache, reprocessing knowledge bases", {
        error: getErrorMessage(error),
      }),
    );
    const baseFingerprint = hashContent(JSON.stringify({
      packageVersion: getPackageVersion(),
      parsers: [
        JAVASCRIPT_PARSER_VERSION,
        SWIFT_PARSER_VERSION,
        METAL_PARSER_VERSION,
        MARKUP_PARSER_VERSION,
        KOTLIN_PARSER_VERSION,
        RUBY_PARSER_VERSION,
        SYMBOL_EXTRACTOR_VERSION,
        CALL_GRAPH_RESOLUTION_VERSION,
        PDF_EXTRACTION_VERSION,
      ],
      indexing: this.config.indexing,
      embeddingProvider: this.config.embeddingProvider,
      effectiveProvider: this.configuredProviderInfo?.provider ?? null,
      embeddingModel: this.configuredProviderInfo
        ? [this.configuredProviderInfo.modelInfo.model, this.configuredProviderInfo.modelInfo.dimensions]
        : null,
      embeddingStrategyVersion: EMBEDDING_STRATEGY_VERSION,
      embedding: this.config.embedding,
    }));
    const javaScriptFingerprint = hashContent(`${baseFingerprint}:${options.localModuleResolutionConfigHash}`);
    const rootFor = (storedPath: string): string | undefined =>
      path.isAbsolute(storedPath)
        ? knowledgeBaseRoots.find((root) => isPathWithinRoot(storedPath, root))
        : undefined;
    return {
      cache,
      isCandidate: (storedPath, hash) =>
        cache.get(storedPath)?.hash === hash
        && !this.isFileInProjectRoot(storedPath)
        && rootFor(storedPath) !== undefined,
      fingerprintFor: (storedPath) =>
        isJavaScriptFamilyFilePath(storedPath) ? javaScriptFingerprint : baseFingerprint,
      rootFor,
    };
  }

  private publishKnowledgeBaseReuseCache(cache: KnowledgeBaseReuseCache): void {
    try {
      const cachePath = path.join(this.indexPath, KNOWLEDGE_BASE_REUSE_CACHE_FILE);
      const serialized = serializeKnowledgeBaseReuseCache(cache);
      this.atomicPublishSync(cachePath, (tempPath) => writeFileSync(tempPath, serialized));
    } catch (error: unknown) {
      this.logger.warn("Failed to save knowledge-base reuse cache", { error: getErrorMessage(error) });
    }
  }

  private atomicPublishSync(targetPath: string, writeTemporary: (tempPath: string) => void): void {
    const lease = this.requireActiveLease();
    const tempPath = createLeaseTemporaryPath(targetPath, lease.owner, "tmp");
    mkdirSync(path.dirname(targetPath), { recursive: true });
    try {
      writeTemporary(tempPath);
      renameSync(tempPath, targetPath);
    } finally {
      removeLeaseTemporaryPath(tempPath);
    }
  }

  private saveInvertedIndex(invertedIndex: InvertedIndex): void {
    this.atomicPublishSync(
      path.join(this.indexPath, "inverted-index.json"),
      (tempPath) => invertedIndex.save(tempPath),
    );
  }

  private getStructuralGenerationPath(): string {
    return path.join(this.indexPath, "structural-generation");
  }

  private readStructuralPublishedGeneration(): string | null {
    try {
      return readFileSync(this.getStructuralGenerationPath(), "utf-8").trim() || null;
    } catch {
      return null;
    }
  }

  private publishStructuralKeywordGeneration(invertedIndex: InvertedIndex, generation: string): void {
    this.saveInvertedIndex(invertedIndex);
    this.atomicPublishSync(this.getStructuralGenerationPath(), (tempPath) => writeFileSync(tempPath, generation));
  }

  private publishClearedStructuralKeywordCatalog(invertedIndex: InvertedIndex, database: Database): void {
    const generation = hashContent(`${Date.now()}:${Math.random()}:structural-clear`);
    database.setMetadata("index.structuralGeneration", generation);
    this.publishStructuralKeywordGeneration(invertedIndex, generation);
  }

  private rebuildStructuralKeywordFromCatalog(invertedIndex: InvertedIndex, database: Database): void {
    const chunkIds = Array.from(new Set(
      database.getAllBranches().flatMap((branchKey) => database.getBranchChunkIds(branchKey)),
    ));
    invertedIndex.clear();
    for (const chunkId of chunkIds) {
      const chunk = database.getChunk(chunkId);
      if (!chunk || chunk.sourceText === undefined) {
        throw new Error(
          `Structural keyword recovery cannot restore chunk ${chunkId} because its source text is missing. ` +
          `Run index_codebase with force=true to rebuild this structural index.`,
        );
      }
      invertedIndex.addChunk(chunkId, chunk.sourceText);
    }
  }

  private needsKeywordTokenizerUpgrade(invertedIndex: InvertedIndex, database: Database): boolean {
    if (invertedIndex.hasCurrentTokenizer()) return false;
    return this.getBranchCatalogKeys().some((branchKey) =>
      !invertedIndex.hasCurrentTokenizer(database.getBranchChunkIds(branchKey))
    );
  }

  private getScopedRoots(projectRoot = this.projectRoot): string[] {
    const roots = new Set<string>([this.getCanonicalPath(projectRoot)]);

    for (const kbRoot of this.config.knowledgeBases) {
      roots.add(this.getCanonicalPath(path.resolve(projectRoot, kbRoot)));
    }

    return Array.from(roots);
  }

  private getBranchCatalogKey(): string {
    return this.getBranchCatalogKeyFor(this.getBranchCatalogIdentity());
  }

  private getBranchCatalogIdentity(): string {
    return (this.catalogIdentityOverride
      ?? this.branchNameOverride
      ?? this.currentBranch)
      || "default";
  }

  private getBranchCatalogKeyFor(branchName: string): string {
    if (this.config.scope !== "global") {
      return branchName;
    }

    return `${this.projectIdentityHash}:${branchName}`;
  }

  private resolveBranchCatalogKey(branchName?: string): string {
    return branchName === undefined
      ? this.getBranchCatalogKey()
      : this.getBranchCatalogKeyFor(branchName);
  }

  private getBranchCommitMetadataKey(catalogIdentity = this.getBranchCatalogIdentity()): string {
    const branchKey = this.getBranchCatalogKeyFor(catalogIdentity);
    return `index.branchCommit.${hashContent(branchKey).slice(0, 24)}`;
  }

  private getBranchCommitMetadataKeyForCatalogKey(branchKey: string): string {
    return `index.branchCommit.${hashContent(branchKey).slice(0, 24)}`;
  }

  private getStoredBranchCommit(database: Database, catalogIdentity = this.getBranchCatalogIdentity()): string | null {
    return database.getMetadata(this.getBranchCommitMetadataKey(catalogIdentity));
  }

  private saveBranchCommit(database: Database, commit: string | null): void {
    const metadataKey = this.getBranchCommitMetadataKey();
    if (commit) {
      database.setMetadata(metadataKey, commit);
    } else {
      database.deleteMetadata(metadataKey);
    }
  }

  private deleteBranchCommitMetadata(database: Database, branchKeys: readonly string[]): void {
    for (const branchKey of new Set(branchKeys)) {
      database.deleteMetadata(this.getBranchCommitMetadataKeyForCatalogKey(branchKey));
    }
  }

  /**
   * Makes a branch's stored membership equal `target` by deleting and adding
   * only the rows that differ. Rewriting every row of a large branch costs far
   * more in deletes and commit I/O than a one-file refresh changes. Removing
   * symbols this way also drops the branch's call-edge targets for them.
   */
  private applyBranchMembershipDelta(
    stored: readonly string[],
    target: readonly string[],
    remove: (ids: string[]) => unknown,
    add: (ids: string[]) => unknown,
  ): void {
    const targetSet = new Set(target);
    const storedSet = new Set(stored);
    const removed = [...storedSet].filter((id) => !targetSet.has(id));
    const added = [...targetSet].filter((id) => !storedSet.has(id));
    if (removed.length > 0) remove(removed);
    if (added.length > 0) add(added);
  }

  private replaceBranchCatalog(
    store: VectorStore | null,
    invertedIndex: InvertedIndex,
    database: Database,
    branchCatalogKey: string,
    previousChunkIds: readonly string[],
    currentChunkIds: readonly string[],
    previousSymbolIds: readonly string[],
    currentSymbolIds: readonly string[],
  ): boolean {
    this.applyBranchMembershipDelta(
      database.getBranchChunkIds(branchCatalogKey),
      currentChunkIds,
      (removed) => database.deleteBranchChunksForBranch(branchCatalogKey, removed),
      (added) => database.addChunksToBranchBatch(branchCatalogKey, added),
    );
    this.applyBranchMembershipDelta(
      database.getBranchSymbolIds(branchCatalogKey),
      currentSymbolIds,
      (removed) => database.deleteBranchSymbolsForBranch(branchCatalogKey, removed),
      (added) => database.addSymbolsToBranchBatch(branchCatalogKey, added),
    );

    const currentChunkIdSet = new Set(currentChunkIds);
    const removedChunkCandidates = previousChunkIds.filter((chunkId) => !currentChunkIdSet.has(chunkId));
    const referencedChunkIds = new Set(database.getReferencedChunkIds(removedChunkCandidates));
    const removableChunkIds = removedChunkCandidates.filter((chunkId) => !referencedChunkIds.has(chunkId));
    if (removableChunkIds.length > 0) {
      if (store) this.rebuildVectorStoreExcludingChunkIds(store, database, removableChunkIds);
      for (const chunkId of removableChunkIds) {
        invertedIndex.removeChunk(chunkId);
      }
      database.deleteChunksByIds(removableChunkIds);
    }

    const currentSymbolIdSet = new Set(currentSymbolIds);
    const removedSymbolCandidates = previousSymbolIds.filter((symbolId) => !currentSymbolIdSet.has(symbolId));
    const referencedSymbolIds = new Set(database.getReferencedSymbolIds(removedSymbolCandidates));
    const removableSymbolIds = removedSymbolCandidates.filter((symbolId) => !referencedSymbolIds.has(symbolId));
    database.clearCallEdgeTargetsForSymbols(removableSymbolIds);
    database.gcOrphanSymbols();
    database.gcOrphanCallEdges();
    database.gcOrphanEmbeddings();

    return removableChunkIds.length > 0;
  }

  /**
   * Remove branch catalogs no checked-out worktree uses. Apply holds the index
   * lock and commits only after a fresh worktree read still finds them unused.
   */
  async pruneBranchCatalogs(
    options: { keys?: readonly string[]; apply?: boolean; signal?: AbortSignal } = {},
  ): Promise<BranchPruneResult> {
    const startedAt = Date.now();
    const readLiveKeys = async (): Promise<ReadonlySet<string>> => {
      const identities = await listWorktreeCatalogIdentities(this.projectRoot, { signal: options.signal });
      throwIfOperationAborted(options.signal);
      // A project root without its own .git (a subdirectory, a non-Git tree) indexes into
      // "default", which no worktree listing names; keep it and this checkout's own catalog.
      identities.add("default");
      identities.add(getBranchOrDefault(this.projectRoot));
      return new Set(Array.from(identities, (identity) => this.getBranchCatalogKeyFor(identity)));
    };
    const prune = async (apply: boolean, resumingPrune = false): Promise<BranchPruneResult> => {
      const liveKeys = await readLiveKeys();
      const dbPath = path.join(this.indexPath, "codebase.db");
      if (!existsSync(dbPath)) throw new Error(`No index database at ${dbPath}.`);
      const projectKeyPrefix = `${this.projectIdentityHash}:`;
      // Plan from a read-only open: a writable open of an older store installs the
      // call-edge GC queue, whose one-time sweep drops overlay rows no member holds,
      // so a catalog left only in the overlay would be missing from a later plan.
      const planning = Database.openReadOnly(dbPath);
      let plan: BranchPrunePlan;
      let committedPruneLeftOrphans: boolean;
      try {
        plan = planBranchPrune({
          database: planning,
          indexPath: this.indexPath,
          liveKeys,
          keys: options.keys,
          candidateKeyFilter: this.config.scope === "global"
            ? (key) => key.startsWith(projectKeyPrefix)
            : () => true,
        });
        // Only a prune that committed left orphans to collect. One that died before its
        // commit left a store whose first drain would sweep overlay-only catalogs away.
        committedPruneLeftOrphans = resumingPrune
          && planning.getMetadata(BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY) !== null;
      } finally {
        planning.close();
      }
      const result = (
        applied: Awaited<ReturnType<typeof applyBranchPrune>> | null,
        gc: BranchPruneResult["gc"] = null,
      ): BranchPruneResult => ({
        applied: applied?.applied === true,
        indexPath: this.indexPath,
        catalogCount: plan.catalogCount,
        liveCatalogCount: plan.liveCatalogCount,
        catalogs: applied?.applied ? applied.catalogs : plan.catalogs,
        refused: plan.refused,
        removed: applied?.applied ? applied.removed : null,
        gc: applied?.applied ? applied.gc : gc,
        elapsedMs: Date.now() - startedAt,
      });
      // A refused explicit key means the request was wrong: apply none of it, and
      // leave the store unopened for writing unless an interrupted prune needs it.
      const refused = plan.refused.length > 0;
      if (!apply || (refused && !committedPruneLeftOrphans)) return result(null);

      const database = new Database(dbPath);
      try {
        // The lease clears an interrupted prune's recovery marker once this run returns,
        // so even a refused request first finishes a committed prune's orphan collection.
        if (refused) return result(null, collectBranchPruneOrphans(database));

        // Git takes no index lock to check out a worktree, so the deletes commit
        // only if a fresh read after them still finds every catalog unused.
        for (let attempt = 1; ; attempt += 1) {
          const applied = await applyBranchPrune(database, plan, readLiveKeys);
          if (applied.applied) return result(applied);
          plan = withoutLiveCatalogs(plan, applied.liveKeys);
          if (options.keys) return result(null);
          if (attempt === 3) throw new Error("Worktrees kept changing while pruning; nothing was removed. Retry.");
        }
      } finally {
        database.close();
      }
    };

    if (!options.apply) return prune(false);
    return this.withIndexMutationLease("prune", async (recoveredOwners) => {
      // An interrupted prune is resumable: its deletes committed or rolled back, and this
      // run's orphan collection finishes them. Any other writer's recovery comes first.
      if (recoveredOwners.some((owner) => owner.operation !== "prune")) {
        throw new Error("An interrupted index writer left recovery pending. Run `ocbi index` before pruning.");
      }
      return prune(true, recoveredOwners.length > 0);
    }, options.signal);
  }

  private chunkMetadataFromData(chunk: ChunkData): ChunkMetadata {
    return {
      filePath: chunk.filePath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      chunkType: (chunk.nodeType ?? "other") as ChunkMetadata["chunkType"],
      name: chunk.name,
      language: chunk.language,
      hash: chunk.contentHash,
      documentLocation: chunk.documentKind === "pdf"
        ? {
            kind: "pdf",
            pageStart: chunk.pageStart ?? 1,
            pageEnd: chunk.pageEnd ?? chunk.pageStart ?? 1,
          }
        : undefined,
      sourceText: chunk.sourceText,
      blameSha: chunk.blameSha,
      blameAuthor: chunk.blameAuthor,
      blameAuthorEmail: chunk.blameAuthorEmail,
      blameCommittedAt: chunk.blameCommittedAt,
      blameSummary: chunk.blameSummary,
    };
  }

  private getLegacyBranchCatalogKey(): string {
    return this.currentBranch || "default";
  }

  private getLegacyMigrationMetadataKey(projectIdentityHash = this.projectIdentityHash): string {
    return `index.globalBranchMigration.${projectIdentityHash}`;
  }

  private getProjectEmbeddingStrategyMetadataKey(projectIdentityHash = this.projectIdentityHash): string {
    return `index.embeddingStrategyVersion.${projectIdentityHash}`;
  }

  private getProjectForceReembedMetadataKey(projectIdentityHash = this.projectIdentityHash): string {
    return `index.forceReembed.${projectIdentityHash}`;
  }

  /**
   * Gives a branch that has never been indexed the catalog, file-hash cache,
   * module dependency graph, and version metadata of the nearest indexed branch.
   * The regular hash comparison then reprocesses only what differs from that
   * branch, so the seed changes how much work a run does, never its result.
   */
  private async seedNewBranchFromAncestor(
    database: Database,
    branchCatalogKey: string,
    indexedCommit: string | null,
    isStructural: boolean,
    signal?: AbortSignal,
  ): Promise<Pick<IndexStats, "seededFrom" | "seedFallbackReason">> {
    const isNewBranch = database.getBranchChunkIds(branchCatalogKey).length === 0
      && database.getBranchSymbolIds(branchCatalogKey).length === 0
      && !existsSync(this.fileHashCachePath);
    if (!isNewBranch) return {};
    const ineligibleReason = this.config.scope !== "project" ? "global scope"
      : this.getPreparedBranchNamespace() !== null ? "namespaced branch catalog"
      : branchCatalogKey === "default" ? "no git branch"
      : isStructural ? "structural mode"
      : this.config.indexing.scipTypeScript.enabled ? "SCIP TypeScript enabled"
      : !this.indexCompatibility?.compatible ? "incompatible index"
      : !indexedCommit ? "no indexed commit"
      : null;
    if (ineligibleReason) return { seedFallbackReason: ineligibleReason };

    const ancestor = await this.findSeedAncestor(database, branchCatalogKey, indexedCommit!, signal);
    if (!ancestor) return { seedFallbackReason: "no usable indexed ancestor" };

    const targetMetadataKeys = BRANCH_SEED_METADATA_PREFIXES.map((prefix) =>
      this.getBranchMetadataKeyForCatalogKey(prefix, branchCatalogKey));
    try {
      database.copyBranchCatalog(ancestor, branchCatalogKey);
      BRANCH_SEED_METADATA_PREFIXES.forEach((prefix, index) => {
        const value = database.getMetadata(this.getBranchMetadataKeyForCatalogKey(prefix, ancestor));
        if (value !== null) database.setMetadata(targetMetadataKeys[index], value);
      });
      const hashCacheBytes = readFileSync(this.getProjectArtifactPathForCatalogKey("file-hashes.json", ancestor));
      const dependencyGraphPath = this.getProjectArtifactPathForCatalogKey("file-dependencies.json", ancestor);
      const dependencyGraphBytes = existsSync(dependencyGraphPath) ? readFileSync(dependencyGraphPath) : null;
      this.atomicPublishSync(this.fileHashCachePath, (tempPath) => writeFileSync(tempPath, hashCacheBytes));
      if (dependencyGraphBytes) {
        this.atomicPublishSync(this.fileDependencyGraphPath, (tempPath) => writeFileSync(tempPath, dependencyGraphBytes));
      }
      this.logger.info("Seeded new branch index from indexed ancestor", { branch: branchCatalogKey, ancestor });
      return { seededFrom: ancestor };
    } catch (error: unknown) {
      throwIfOperationAborted(signal);
      this.logger.warn("Seeding new branch index failed, building from scratch", {
        branch: branchCatalogKey,
        ancestor,
        error: getErrorMessage(error),
      });
      database.clearBranch(branchCatalogKey);
      database.clearBranchSymbols(branchCatalogKey);
      database.gcUnreachableBranchCallEdges(branchCatalogKey);
      for (const key of targetMetadataKeys) database.deleteMetadata(key);
      rmSync(this.fileHashCachePath, { force: true });
      rmSync(this.fileDependencyGraphPath, { force: true });
      return { seedFallbackReason: "seed copy failed" };
    }
  }

  /**
   * Picks the indexed branch with the fewest commits between it and HEAD.
   * Only branches whose state is complete and current are usable: versions
   * match this build, the hash cache exists, no embedding batches are pending,
   * and chunk and symbol IDs carry no branch namespace.
   */
  private async findSeedAncestor(
    database: Database,
    branchCatalogKey: string,
    indexedCommit: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const candidates: Array<{ key: string; commit: string }> = [];
    for (const key of [...database.getAllBranches()].sort()) {
      if (candidates.length >= MAX_SEED_ANCESTOR_CANDIDATES) break;
      if (key === branchCatalogKey || key === "default") continue;
      const commit = database.getMetadata(this.getBranchCommitMetadataKeyForCatalogKey(key));
      if (!commit || !isFullGitCommit(commit)) continue;
      if (!this.areBranchMigrationVersionsCurrent(database, key)) continue;
      if (!existsSync(this.getProjectArtifactPathForCatalogKey("file-hashes.json", key))) continue;
      const failedBatchesPath = this.getProjectArtifactPathForCatalogKey("failed-batches.json", key);
      if (existsSync(failedBatchesPath) && statSync(failedBatchesPath).size > 0) continue;
      if (!this.hasCallEdgeRecord(key)) continue;
      const namespaceSuffix = `_${hashContent(key).slice(0, 16)}`;
      if (database.getBranchChunkIds(key).some((chunkId) => chunkId.endsWith(namespaceSuffix))) continue;
      if (!this.hasUnnamespacedSymbols(database, key)) continue;
      candidates.push({ key, commit });
    }

    let best: { key: string; distance: number } | null = null;
    for (const { key, commit } of candidates) {
      throwIfOperationAborted(signal);
      let distance: number;
      try {
        const counts = await runGit(
          this.materializedProjectRoot,
          ["rev-list", "--left-right", "--count", `${commit}...${indexedCommit}`],
          { signal },
        );
        const [ahead, behind] = counts.split(/\s+/u).map(Number);
        distance = ahead + behind;
      } catch (error: unknown) {
        throwIfOperationAborted(signal);
        this.logger.debug("Skipping seed candidate without a reachable commit", { branch: key, error: getErrorMessage(error) });
        continue;
      }
      if (!Number.isFinite(distance)) continue;
      if (!best || distance < best.distance) best = { key, distance };
    }
    return best?.key ?? null;
  }

  /**
   * A seeded branch starts from the donor's shared call-edge rows, which a run
   * on any other branch may have rewritten since. Only a donor whose dependency
   * graph records its own edge fingerprints lets the first run detect that.
   */
  private hasCallEdgeRecord(branchCatalogKey: string): boolean {
    try {
      const hashCacheBytes = readFileSync(this.getProjectArtifactPathForCatalogKey("file-hashes.json", branchCatalogKey), "utf-8");
      const parsed: unknown = JSON.parse(
        readFileSync(this.getProjectArtifactPathForCatalogKey("file-dependencies.json", branchCatalogKey), "utf-8"),
      );
      if (typeof parsed !== "object" || parsed === null) return false;
      const record = parsed as Record<string, unknown>;
      return record.version === FILE_DEPENDENCY_GRAPH_VERSION
        && record.hashCacheFingerprint === hashContent(hashCacheBytes)
        && parseEdgeFingerprints(record.edgeFingerprints) !== null;
    } catch (error: unknown) {
      this.logger.debug("Skipping seed candidate without a call-edge record", { branch: branchCatalogKey, error: getErrorMessage(error) });
      return false;
    }
  }

  /**
   * Prepared and SCIP-enabled catalogs prefix symbol IDs with a branch
   * namespace. Recomputing the plain ID for a bounded sample of the branch's
   * symbols tells the two apart without a stored marker.
   */
  private hasUnnamespacedSymbols(database: Database, branchKey: string): boolean {
    const symbolIds = new Set(database.getBranchSymbolIds(branchKey));
    if (symbolIds.size === 0) return true;
    let hashes: Record<string, unknown>;
    try {
      hashes = JSON.parse(readFileSync(this.getProjectArtifactPathForCatalogKey("file-hashes.json", branchKey), "utf-8")) as Record<string, unknown>;
    } catch (error: unknown) {
      this.logger.debug("Skipping seed candidate with unreadable file hash cache", { branch: branchKey, error: getErrorMessage(error) });
      return false;
    }
    let checked = 0;
    for (const [filePath, sourceHash] of Object.entries(hashes)) {
      if (checked >= SEED_SYMBOL_NAMESPACE_SAMPLE) break;
      if (typeof sourceHash !== "string") return false;
      for (const symbol of database.getSymbolsByFile(filePath)) {
        if (!symbolIds.has(symbol.id)) continue;
        const plainId = `sym_${hashContent(
          symbol.filePath + ":" + symbol.name + ":" + symbol.kind + ":"
          + symbol.startLine + ":" + symbol.startCol + ":" + sourceHash,
        ).slice(0, 16)}`;
        if (plainId !== symbol.id) return false;
        checked += 1;
      }
    }
    return checked > 0;
  }

  private getProjectArtifactPathForCatalogKey(fileName: string, branchKey: string): string {
    const extension = path.extname(fileName);
    const baseName = fileName.slice(0, fileName.length - extension.length);
    return path.join(this.indexPath, `${baseName}.${hashContent(branchKey).slice(0, 16)}${extension}`);
  }

  private getBranchMetadataKeyForCatalogKey(prefix: string, branchKey: string): string {
    return `${prefix}.${hashContent(branchKey).slice(0, 24)}`;
  }

  private getProjectMigrationFinalizedMetadataKey(projectIdentityHash = this.projectIdentityHash): string {
    return `index.migrationFinalized.${projectIdentityHash}`;
  }

  private getBranchMigrationMetadataKey(
    prefix: string,
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    const branchKey = this.getBranchCatalogKeyFor(catalogIdentity);
    return `${prefix}.${hashContent(branchKey).slice(0, 24)}`;
  }

  private getCallGraphResolutionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.callGraphResolutionVersion", catalogIdentity);
  }

  private getLocalModuleResolutionConfigMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.localModuleResolutionConfigHash", catalogIdentity);
  }

  private getScipTypeScriptStateMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.scipTypeScriptState", catalogIdentity);
  }

  private getStoredScipTypeScriptFingerprint(database: Database): string | null {
    const storedState = database.getMetadata(this.getScipTypeScriptStateMetadataKey());
    if (!storedState?.startsWith("{")) return storedState;
    try {
      const parsedState = JSON.parse(storedState) as { stateFingerprint?: unknown };
      return typeof parsedState.stateFingerprint === "string" ? parsedState.stateFingerprint : storedState;
    } catch {
      return storedState;
    }
  }

  private getJavaScriptParserVersionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.parser.javascriptVersion", catalogIdentity);
  }

  private getSwiftParserVersionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.parser.swiftVersion", catalogIdentity);
  }

  private getMetalParserVersionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.parser.metalVersion", catalogIdentity);
  }

  private getMarkupParserVersionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.parser.markupVersion", catalogIdentity);
  }

  private getKotlinParserVersionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.parser.kotlinVersion", catalogIdentity);
  }

  private getRubyParserVersionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.parser.rubyVersion", catalogIdentity);
  }

  private getSymbolExtractorVersionMetadataKey(
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): string {
    return this.getBranchMigrationMetadataKey("index.symbolExtractorVersion", catalogIdentity);
  }

  private areBranchMigrationVersionsCurrent(
    database: Database,
    catalogIdentity = this.getBranchCatalogIdentity(),
  ): boolean {
    return database.getMetadata(this.getCallGraphResolutionMetadataKey(catalogIdentity))
      === CALL_GRAPH_RESOLUTION_VERSION
      && database.getMetadata(this.getJavaScriptParserVersionMetadataKey(catalogIdentity))
      === JAVASCRIPT_PARSER_VERSION
      && database.getMetadata(this.getSwiftParserVersionMetadataKey(catalogIdentity))
      === SWIFT_PARSER_VERSION
      && database.getMetadata(this.getMetalParserVersionMetadataKey(catalogIdentity))
      === METAL_PARSER_VERSION
      && database.getMetadata(this.getMarkupParserVersionMetadataKey(catalogIdentity))
      === MARKUP_PARSER_VERSION
      && database.getMetadata(this.getKotlinParserVersionMetadataKey(catalogIdentity))
      === KOTLIN_PARSER_VERSION
      && database.getMetadata(this.getRubyParserVersionMetadataKey(catalogIdentity))
      === RUBY_PARSER_VERSION
      && database.getMetadata(this.getSymbolExtractorVersionMetadataKey(catalogIdentity))
      === SYMBOL_EXTRACTOR_VERSION;
  }

  private hasProjectForceReembedPending(): boolean {
    return this.config.scope === "global" && this.database?.getMetadata(this.getProjectForceReembedMetadataKey()) === "true";
  }

  private hasScopedIndexedData(): boolean {
    if (!this.store || this.config.scope !== "global") {
      return false;
    }

    if (this.hasProjectForceReembedPending()) {
      return false;
    }

    const roots = this.getScopedRoots();

    if (Array.from(this.fileHashCache.keys()).some((filePath) => this.isFileInCurrentScope(filePath, roots))) {
      return true;
    }

    for (const batch of this.loadSerializedFailedBatches()) {
      if (batch.chunks.some((chunk) => {
        const filePath = getPendingChunkFilePath(chunk);
        return filePath !== null && this.isFileInCurrentScope(filePath, roots);
      })) {
        return true;
      }
    }

    if (!this.database) {
      return false;
    }

    if (this.getBranchCatalogKeys().some((branchKey) => {
      const branchChunkIds = this.database!.getBranchChunkIds(branchKey);
      if (branchChunkIds.length > 0) {
        return true;
      }

      return this.database!.getBranchSymbolIds(branchKey).length > 0;
    })) {
      return true;
    }

    const hasAnyBranchRows = this.database.getAllBranches().some((branchKey) => {
      const branchChunkIds = this.database!.getBranchChunkIds(branchKey);
      if (branchChunkIds.length > 0) {
        return true;
      }

      return this.database!.getBranchSymbolIds(branchKey).length > 0;
    });
    if (hasAnyBranchRows) {
      return false;
    }

    return this.store.getAllMetadata().some(({ metadata }) => this.isFileInCurrentScope(metadata.filePath, roots));
  }

  private loadStoredEmbeddingStrategyVersion(): string | null {
    if (!this.database) {
      return null;
    }

    if (this.hasProjectForceReembedPending()) {
      return null;
    }

    if (this.config.scope !== "global") {
      return this.database.getMetadata("index.embeddingStrategyVersion") ?? "1";
    }

    const projectVersion = this.database.getMetadata(this.getProjectEmbeddingStrategyMetadataKey());
    if (projectVersion) {
      return projectVersion;
    }

    const legacySharedVersion = this.database.getMetadata("index.embeddingStrategyVersion");
    if (legacySharedVersion && this.hasScopedIndexedData()) {
      return legacySharedVersion;
    }

    return null;
  }

  private getBranchCatalogKeys(): string[] {
    const primary = this.getBranchCatalogKey();
    if (this.config.scope !== "global") {
      return [primary];
    }

    if (this.database?.getMetadata(this.getLegacyMigrationMetadataKey()) === "done") {
      return [primary];
    }

    const legacy = this.getLegacyBranchCatalogKey();
    return primary === legacy ? [primary] : [primary, legacy];
  }

  private getBranchCatalogCleanupKeys(): string[] {
    const primary = this.getBranchCatalogKey();
    if (this.config.scope !== "global") {
      return [primary];
    }

    const legacy = this.getLegacyBranchCatalogKey();
    return primary === legacy ? [primary] : [primary, legacy];
  }

  private getProjectLocalScopedOwnershipIds(roots: string[], projectRoot = this.projectRoot): {
    chunkIds: Set<string>;
    symbolIds: Set<string>;
  } {
    const chunkIds = new Set<string>();
    const symbolIds = new Set<string>();
    if (!this.database) {
      return { chunkIds, symbolIds };
    }

    const projectLocalFilePaths = new Set<string>([
      ...Array.from(this.fileHashCache.keys()).filter(
        (filePath) => this.isFileInCurrentScope(filePath, roots) && this.isFileInProjectRoot(filePath, projectRoot)
      ),
      ...(this.store?.getAllMetadata() ?? [])
        .map(({ metadata }) => metadata.filePath)
        .filter(
          (filePath) => this.isFileInCurrentScope(filePath, roots) && this.isFileInProjectRoot(filePath, projectRoot)
        ),
    ]);

    for (const filePath of projectLocalFilePaths) {
      for (const chunk of this.database.getChunksByFile(filePath)) {
        chunkIds.add(chunk.chunkId);
      }

      for (const symbol of this.database.getSymbolsByFile(filePath)) {
        symbolIds.add(symbol.id);
      }
    }

    return { chunkIds, symbolIds };
  }

  private getProjectScopedBranchCatalogCleanupKeys(
    projectChunkIds: string[],
    projectSymbolIds: string[],
    projectRoot = this.projectRoot,
  ): string[] {
    if (this.config.scope !== "global") {
      return this.getBranchCatalogCleanupKeys();
    }

    const keys = new Set<string>();
    const projectChunkIdSet = new Set(projectChunkIds);
    const projectSymbolIdSet = new Set(projectSymbolIds);
    const projectIdentityHash = this.getProjectIdentityHash(projectRoot);

    for (const branchKey of this.database?.getAllBranches() ?? []) {
      if (branchKey.startsWith(`${projectIdentityHash}:`)) {
        keys.add(branchKey);
        continue;
      }

      const referencesProjectChunks = this.database?.getBranchChunkIds(branchKey).some((chunkId) => projectChunkIdSet.has(chunkId)) ?? false;
      const referencesProjectSymbols = this.database?.getBranchSymbolIds(branchKey).some((symbolId) => projectSymbolIdSet.has(symbolId)) ?? false;
      if (referencesProjectChunks || referencesProjectSymbols) {
        keys.add(branchKey);
      }
    }

    if (projectRoot === this.projectRoot) {
      for (const branchKey of this.getBranchCatalogCleanupKeys()) {
        keys.add(branchKey);
      }
    }

    return Array.from(keys);
  }

  private isFileInCurrentScope(filePath: string, roots: string[]): boolean {
    const canonicalFilePath = this.getCanonicalStoredFilePath(filePath);
    return roots.some((root) => isPathWithinRoot(canonicalFilePath, root));
  }

  private isFileInProjectRoot(filePath: string, projectRoot = this.projectRoot): boolean {
    return isPathWithinRoot(
      this.getCanonicalStoredFilePath(filePath),
      this.getCanonicalPath(projectRoot),
    );
  }

  private clearScopedFileHashCache(roots: string[]): void {
    for (const filePath of Array.from(this.fileHashCache.keys())) {
      if (this.isFileInCurrentScope(filePath, roots)) {
        this.fileHashCache.delete(filePath);
      }
    }
    this.saveFileHashCache();
  }

  private replaceScopedFileHashCache(currentFileHashes: Map<string, string>, roots: string[]): void {
    for (const filePath of Array.from(this.fileHashCache.keys())) {
      if (this.isFileInCurrentScope(filePath, roots)) {
        this.fileHashCache.delete(filePath);
      }
    }

    for (const [filePath, hash] of currentFileHashes) {
      this.fileHashCache.set(filePath, hash);
    }

    this.saveFileHashCache();
  }

  private clearScopedFailedBatches(roots: string[]): void {
    this.rewriteFailedBatchState((chunk) => {
      const filePath = getPendingChunkFilePath(chunk);
      return filePath === null || !this.isFileInCurrentScope(filePath, roots);
    });
  }

  private hasForeignScopedFileHashData(roots: string[]): boolean {
    return Array.from(this.fileHashCache.keys()).some((filePath) => !this.isFileInCurrentScope(filePath, roots));
  }

  private hasForeignScopedFailedBatches(roots: string[]): boolean {
    for (const batch of this.loadSerializedFailedBatches()) {
      if (batch.chunks.some((chunk) => {
        const filePath = getPendingChunkFilePath(chunk);
        return filePath === null || !this.isFileInCurrentScope(filePath, roots);
      })) {
        return true;
      }
    }
    return false;
  }

  private hasForeignScopedBranchData(
    projectRoot = this.projectRoot,
    roots = this.getScopedRoots(projectRoot),
  ): boolean {
    if (!this.database || this.config.scope !== "global") {
      return false;
    }

    const projectIdentityHash = this.getProjectIdentityHash(projectRoot);
    const { chunkIds: projectLocalChunkIds, symbolIds: projectLocalSymbolIds } = this.getProjectLocalScopedOwnershipIds(roots, projectRoot);

    return this.database.getAllBranches().some(
      (branchKey) => {
        const branchChunkIds = this.database!.getBranchChunkIds(branchKey);
        const branchSymbolIds = this.database!.getBranchSymbolIds(branchKey);
        const hasBranchData = branchChunkIds.length > 0 || branchSymbolIds.length > 0;
        if (!hasBranchData) {
          return false;
        }

        if (branchKey.startsWith(`${projectIdentityHash}:`)) {
          return false;
        }

        const referencesCurrentProjectChunks = branchChunkIds.some((chunkId) => projectLocalChunkIds.has(chunkId));
        const referencesCurrentProjectSymbols = branchSymbolIds.some((symbolId) => projectLocalSymbolIds.has(symbolId));
        return !(referencesCurrentProjectChunks || referencesCurrentProjectSymbols);
      }
    );
  }

  private clearSharedIndexProjectData(
    store: VectorStore,
    invertedIndex: InvertedIndex,
    database: Database,
    roots: string[],
    projectRoot = this.projectRoot,
  ): { removedChunkIds: string[]; hasForeignData: boolean } {
    const allMetadata = store.getAllMetadata();
    const scopedEntries = allMetadata.filter(({ metadata }) => this.isFileInCurrentScope(metadata.filePath, roots));
    const filePaths = new Set<string>([
      ...Array.from(this.fileHashCache.keys()).filter((filePath) => this.isFileInCurrentScope(filePath, roots)),
      ...scopedEntries.map(({ metadata }) => metadata.filePath),
    ]);

    const projectLocalFilePaths = new Set<string>(
      Array.from(filePaths).filter((filePath) => this.isFileInProjectRoot(filePath, projectRoot))
    );

    const removedChunkIds = new Set<string>(scopedEntries.map(({ key }) => key));
    for (const filePath of filePaths) {
      for (const chunk of database.getChunksByFile(filePath)) {
        removedChunkIds.add(chunk.chunkId);
      }
    }
    const removedChunkIdList = Array.from(removedChunkIds);

    const projectLocalChunkIds = new Set<string>(
      scopedEntries
        .filter(({ metadata }) => this.isFileInProjectRoot(metadata.filePath, projectRoot))
        .map(({ key }) => key)
    );
    for (const filePath of projectLocalFilePaths) {
      for (const chunk of database.getChunksByFile(filePath)) {
        projectLocalChunkIds.add(chunk.chunkId);
      }
    }

    const symbolIds: string[] = [];
    const projectLocalSymbolIds = new Set<string>();
    for (const filePath of filePaths) {
      for (const symbol of database.getSymbolsByFile(filePath)) {
        symbolIds.push(symbol.id);
        if (projectLocalFilePaths.has(filePath)) {
          projectLocalSymbolIds.add(symbol.id);
        }
      }
    }

    const branchCleanupKeys = this.getProjectScopedBranchCatalogCleanupKeys(
      Array.from(projectLocalChunkIds),
      Array.from(projectLocalSymbolIds),
      projectRoot,
    );
    for (const branchKey of branchCleanupKeys) {
      database.deleteBranchChunksForBranch(branchKey, removedChunkIdList);
    }
    const sharedChunkIds = new Set(database.getReferencedChunkIds(removedChunkIdList));
    const removableChunkIds = removedChunkIdList.filter((chunkId) => !sharedChunkIds.has(chunkId));

    if (removableChunkIds.length > 0) {
      this.rebuildVectorStoreExcludingChunkIds(store, database, removableChunkIds);
      for (const chunkId of removableChunkIds) {
        invertedIndex.removeChunk(chunkId);
      }
    }

    for (const branchKey of branchCleanupKeys) {
      database.deleteBranchSymbolsForBranch(branchKey, symbolIds);
    }
    this.deleteBranchCommitMetadata(database, branchCleanupKeys);
    const sharedSymbolIds = new Set(database.getReferencedSymbolIds(symbolIds));
    const removableSymbolIds = symbolIds.filter((symbolId) => !sharedSymbolIds.has(symbolId));

    database.clearCallEdgeTargetsForSymbols(removableSymbolIds);

    for (const filePath of filePaths) {
      const fileChunkIds = database.getChunksByFile(filePath).map((chunk) => chunk.chunkId);
      const fileSymbols = database.getSymbolsByFile(filePath);

      if (fileChunkIds.every((chunkId) => !sharedChunkIds.has(chunkId))) {
        database.deleteChunksByFile(filePath);
      }

      if (fileSymbols.every((symbol) => !sharedSymbolIds.has(symbol.id))) {
        database.deleteCallEdgesByFile(filePath);
        database.deleteSymbolsByFile(filePath);
      }
    }

    database.gcOrphanCallEdges();
    database.gcOrphanSymbols();
    database.gcOrphanEmbeddings();
    database.gcOrphanChunks();

    // Persist the keyword index before the vector store: a crash between the
    // two leaves the store as the conservative resume authority, so the next
    // run re-embeds and repopulates BM25 instead of skipping addChunk for
    // chunks whose vectors are already durable.
    this.saveInvertedIndex(invertedIndex);
    store.save();

    return {
      removedChunkIds: removedChunkIdList,
      hasForeignData: allMetadata.some(({ metadata }) => !this.isFileInCurrentScope(metadata.filePath, roots)),
    };
  }

  private getCurrentClearRecoveryState(): IndexLockClearRecoveryState {
    if (!this.configuredProviderInfo) {
      throw new Error("Cannot persist clear recovery state before the embedding provider is initialized");
    }
    const compatibility = this.checkCompatibility();
    const compatibilityDecision = compatibility.compatible
      ? "compatible"
      : compatibility.code === IncompatibilityCode.EMBEDDING_STRATEGY_MISMATCH
        ? "embedding-strategy-mismatch"
        : "incompatible";
    return {
      phase: "clearing",
      embeddingProvider: this.configuredProviderInfo.provider,
      embeddingModel: this.configuredProviderInfo.modelInfo.model,
      embeddingDimensions: this.configuredProviderInfo.modelInfo.dimensions,
      embeddingStrategyVersion: EMBEDDING_STRATEGY_VERSION,
      compatibilityDecision,
    };
  }

  private beginClearRecoveryState(): IndexLockClearRecoveryState {
    const recovery = this.getCurrentClearRecoveryState();
    setIndexLockClearRecoveryState(this.requireActiveLease(), recovery);
    return recovery;
  }

  private finishClearRecoveryState(): void {
    setIndexLockClearRecoveryState(this.requireActiveLease(), null);
  }

  private matchesClearRecoveryConfiguration(
    recovery: IndexLockClearRecoveryState,
    configuredProviderInfo: ConfiguredProviderInfo | null,
  ): boolean {
    return configuredProviderInfo !== null
      && recovery.embeddingProvider === configuredProviderInfo.provider
      && recovery.embeddingModel === configuredProviderInfo.modelInfo.model
      && recovery.embeddingDimensions === configuredProviderInfo.modelInfo.dimensions
      && recovery.embeddingStrategyVersion === EMBEDDING_STRATEGY_VERSION;
  }

  private hasUnknownLegacyForceIndexClear(owner: IndexLockOwner): boolean {
    return owner.operation === "force-index"
      && owner.clearRecovery === undefined
      && owner.recoveryProtocolVersion !== 1
      && existsSync(path.join(this.indexPath, "force-index-phase"));
  }

  /** Whether recovering this interrupted owner finishes a clear, which removes indexed data. */
  private recoveryFinishesClear(owner: IndexLockOwner): boolean {
    return owner.clearRecovery !== undefined
      || (owner.operation === "clear" && owner.recoveryProtocolVersion !== 1);
  }

  /**
   * Why no index run recovers this interrupted owner by itself, or null when
   * the next one does. The writer stops with it; the repair repeats it.
   */
  private getInterruptedRecoveryRefusal(
    owner: IndexLockOwner,
    providerInfo: ConfiguredProviderInfo | null = this.configuredProviderInfo,
  ): string | null {
    if (this.hasUnknownLegacyForceIndexClear(owner)) {
      return `Cannot automatically recover interrupted force-index ${owner.token}: ` +
        "the legacy clearing phase ownership is unknown. The recovery marker was retained for manual inspection.";
    }
    if (this.config.scope !== "global") {
      return this.canRecoverInterruptedProjectIndex() ? null : INHERITED_INDEX_RECOVERY_REFUSAL;
    }
    if (owner.operation === "clear" && owner.clearRecovery === undefined && owner.recoveryProtocolVersion !== 1) {
      return `Cannot automatically recover interrupted global clear ${owner.token}: ` +
        "the originating recovery state is unknown. The recovery marker was retained for manual inspection.";
    }
    if (owner.clearRecovery === undefined) return null;
    if (!owner.projectRoot || !owner.scopedRoots || owner.scopedRoots.length === 0) {
      return `Cannot automatically recover interrupted global clear ${owner.token}: ` +
        "the originating project scope is unknown. The recovery marker was retained for manual inspection.";
    }
    if (!this.matchesClearRecoveryConfiguration(owner.clearRecovery, providerInfo)) {
      return `Cannot automatically recover interrupted global clear ${owner.token}: ` +
        "the current embedding configuration does not match the originating lease. " +
        "The recovery marker was retained; retry from the originating project with matching settings.";
    }
    return null;
  }

  private async recoverFromInterruptedIndexingUnlocked(owners: readonly IndexLockOwner[]): Promise<void> {
    for (const owner of owners) {
      this.logger.warn("Detected interrupted indexing session, recovering...", {
        pid: owner.pid,
        hostname: owner.hostname,
        operation: owner.operation,
        startedAt: owner.startedAt,
        projectRoot: owner.projectRoot,
      });
    }

    if (this.config.scope === "global") {
      const clearScopes: Array<{
        projectRoot: string;
        scopedRoots: string[];
        compatibilityDecision: IndexLockClearRecoveryState["compatibilityDecision"];
      }> = [];
      for (const owner of owners) {
        const refusal = this.getInterruptedRecoveryRefusal(owner);
        if (refusal) throw new Error(refusal);
        if (owner.clearRecovery === undefined || !owner.projectRoot || !owner.scopedRoots) continue;
        clearScopes.push({
          projectRoot: owner.projectRoot,
          scopedRoots: owner.scopedRoots,
          compatibilityDecision: owner.clearRecovery.compatibilityDecision,
        });
      }
      if (clearScopes.length > 0) {
        // The scoped clear purges the file-hash cache entries of the
        // originating project: load the persisted cache first so the purge
        // is written back instead of being lost on an empty in-memory map.
        this.loadFileHashCache();
      }
      for (const { projectRoot, scopedRoots, compatibilityDecision } of clearScopes) {
        // Re-apply the clear decision against the originating project scope:
        // a global clear only wipes the whole shared index when no foreign
        // project data is present, otherwise it stays scoped to the project
        // that started the clear.
        this.clearGlobalIndexUnlocked(projectRoot, scopedRoots, compatibilityDecision);
      }
      await this.healthCheckUnlocked();
      this.logger.info(
        clearScopes.length > 0
          ? "Recovery complete, next index will rebuild all files"
          : "Recovery complete, next index will resume from the last checkpoint",
      );
      return;
    }

    this.logger.info("Recovery complete, next index will resume from the last checkpoint");
  }

  private *loadSerializedFailedBatches(): Generator<SerializedFailedBatch> {
    let warned = false;
    const warn = (error: unknown): void => {
      if (warned) return;
      warned = true;
      this.logger.warn("Failed to load failed batch state, skipping persisted retries", {
        failedBatchesPath: this.failedBatchesPath,
        error: getErrorMessage(error),
      });
    };

    try {
      for (const record of readFailedBatchRecords<unknown>(this.failedBatchesPath, {
        malformedLineAction: "skip",
        onMalformedLine: (error) => warn(error),
      })) {
        yield {
          chunks: record.chunks,
          error: record.error,
          attemptCount: record.attemptCount,
          lastAttempt: record.lastAttempt,
        };
      }
    } catch (error) {
      warn(error);
    }
  }

  private createFailedBatchWriteState(): FailedBatchWriteState {
    return {
      writer: createFailedBatchWriter<unknown>(this.failedBatchesPath),
      recordsWritten: 0,
    };
  }

  private writeFailedBatchRecord(
    state: FailedBatchWriteState,
    record: FailedBatchRecordInput<unknown>,
  ): void {
    state.writer.write(record);
    state.recordsWritten += record.chunks.length;
  }

  private finalizeFailedBatchWriteState(
    state: FailedBatchWriteState,
    resolvedChunkIds: ReadonlySet<string> = new Set(),
  ): void {
    if (state.recordsWritten > 0) {
      // Deduplicate by chunk ID and drop resolved retries. Process in reverse
      // so the last-written record (highest attemptCount) wins; the
      // checkpoint reconstruction loop and the retry phase can both
      // materialize the same pending retry.
      const seenChunkIds = new Set<string>();
      const retained: FailedBatchRecordInput<unknown>[] = [];
      const records = Array.from(readFailedBatchRecords<unknown>(state.writer.temporaryPath));
      for (let i = records.length - 1; i >= 0; i--) {
        const chunks = records[i].chunks.filter((rawChunk) => {
          const chunkId = getPendingChunkId(rawChunk);
          if (chunkId !== null) {
            if (resolvedChunkIds.has(chunkId)) return false;
            if (seenChunkIds.has(chunkId)) return false;
            seenChunkIds.add(chunkId);
          }
          return true;
        });
        if (chunks.length > 0) {
          retained.unshift({ ...records[i], chunks });
        }
      }
      state.writer.cleanup();
      if (retained.length > 0) {
        writeFailedBatchRecords(this.failedBatchesPath, retained);
      } else {
        writeFailedBatchRecords(this.failedBatchesPath, []);
        this.clearFailedBatchState();
      }
      return;
    }

    state.writer.commit();
    this.clearFailedBatchState();
  }

  private getCheckpointIntervalChunks(totalChunks: number): number {
    return Math.max(
      this.checkpointIntervalChunks ?? 2000,
      Math.floor(totalChunks / 10),
    );
  }

  private checkpointIndexRun(
    database: Database,
    store: VectorStore,
    invertedIndex: InvertedIndex,
    failedProcessing: FailedBatchProcessingState,
    resolvedRetryChunkIds: ReadonlySet<string>,
    currentFileHashes: Map<string, string>,
    committedFilePaths: Set<string>,
    scopedRoots: string[] | null,
    configuredProviderInfo: ConfiguredProviderInfo,
  ): void {
    if (!this.hasProjectForceReembedPending()) {
      this.saveIndexMetadata(configuredProviderInfo);
      this.indexCompatibility = { compatible: true };
    }
    database.commitWriteTransaction();
    database.beginWriteTransaction();
    // Persist the keyword index before the vector store: a crash between the
    // two leaves the store as the conservative resume authority, so the next
    // run re-embeds and repopulates BM25 instead of skipping addChunk for
    // chunks whose vectors are already durable.
    this.saveInvertedIndex(invertedIndex);
    store.save();
    if (
      failedProcessing.state.recordsWritten > 0
      || failedProcessing.latestById.size > 0
      || failedProcessing.discardedExistingRecords
    ) {
      // Persist the pending retries alongside the written records so a crash
      // after this checkpoint cannot lose them.
      for (const metadata of failedProcessing.latestById.values()) {
        const alreadyMaterialized = metadata.chunks.some((rawChunk) => {
          const chunkId = getPendingChunkId(rawChunk);
          return chunkId !== null && failedProcessing.materializedRetryIds.has(chunkId);
        });
        if (alreadyMaterialized) continue;
        this.writeFailedBatchRecord(failedProcessing.state, {
          chunks: metadata.chunks,
          attemptCount: metadata.attemptCount,
          error: metadata.error,
          lastAttempt: metadata.lastAttempt,
        });
        for (const rawChunk of metadata.chunks) {
          const chunkId = getPendingChunkId(rawChunk);
          if (chunkId !== null) {
            failedProcessing.materializedRetryIds.add(chunkId);
          }
        }
      }
      this.finalizeFailedBatchWriteState(failedProcessing.state, resolvedRetryChunkIds);
      failedProcessing.state = this.createFailedBatchWriteState();
      failedProcessing.discardedExistingRecords = false;
      // Preserve the committed records (including out-of-scope projects'
      // failed batches) so finalization never deletes them.
      for (const record of this.loadSerializedFailedBatches()) {
        for (const rawChunk of record.chunks) {
          const chunkId = getPendingChunkId(rawChunk);
          this.writeFailedBatchRecord(failedProcessing.state, { ...record, chunks: [rawChunk] });
          if (chunkId !== null) {
            failedProcessing.materializedRetryIds.add(chunkId);
          }
        }
      }
    }
    const partialHashes = new Map<string, string>();
    for (const filePath of committedFilePaths) {
      const hash = currentFileHashes.get(filePath);
      if (hash !== undefined) {
        partialHashes.set(filePath, hash);
      }
    }
    if (scopedRoots) {
      this.replaceScopedFileHashCache(partialHashes, scopedRoots);
    } else {
      this.fileHashCache = partialHashes;
      this.saveFileHashCache();
    }
  }

  private clearFailedBatchState(): void {
    if (existsSync(this.failedBatchesPath)) {
      try {
        unlinkSync(this.failedBatchesPath);
      } catch {
        // Ignore cleanup failures; stale diagnostics are best-effort only.
      }
    }
  }

  private rewriteFailedBatchState(shouldRetain: (chunk: unknown) => boolean): void {
    const state = this.createFailedBatchWriteState();
    try {
      for (const batch of this.loadSerializedFailedBatches()) {
        const retainedChunks = batch.chunks.filter(shouldRetain);
        if (retainedChunks.length > 0) {
          this.writeFailedBatchRecord(state, { ...batch, chunks: retainedChunks });
        }
      }
      this.finalizeFailedBatchWriteState(state);
    } catch (error) {
      state.writer.cleanup();
      throw error;
    }
  }

  private prepareFailedBatchProcessing(
    roots: string[] | null,
    shouldProcess: (filePath: string | null) => boolean,
  ): FailedBatchProcessingState {
    const state = this.createFailedBatchWriteState();
    const latestById = new Map<string, FailedChunkRecordMetadata>();
    let discardedExistingRecords = false;

    try {
      for (const batch of this.loadSerializedFailedBatches()) {
        for (const rawChunk of batch.chunks) {
          const filePath = getPendingChunkFilePath(rawChunk);
          const inScope = roots === null || (filePath !== null && this.isFileInCurrentScope(filePath, roots));
          if (!inScope) {
            this.writeFailedBatchRecord(state, { ...batch, chunks: [rawChunk] });
            continue;
          }
          if (!shouldProcess(filePath)) {
            discardedExistingRecords = true;
            continue;
          }

          const chunkId = getPendingChunkId(rawChunk);
          if (!chunkId) {
            discardedExistingRecords = true;
            continue;
          }
          const existing = latestById.get(chunkId);
          if (!existing || batch.attemptCount >= existing.attemptCount) {
            latestById.set(chunkId, {
              attemptCount: batch.attemptCount,
              error: batch.error,
              lastAttempt: batch.lastAttempt,
              chunks: [rawChunk],
            });
          }
        }
      }
      return {
        state,
        latestById,
        materializedRetryIds: new Set(),
        discardedExistingRecords,
      };
    } catch (error) {
      state.writer.cleanup();
      throw error;
    }
  }

  private *iterateLatestFailedChunks(
    latestById: ReadonlyMap<string, FailedChunkRecordMetadata>,
    roots: string[] | null,
    shouldProcess: (filePath: string | null) => boolean,
    maxChunkTokens?: number,
  ): Generator<RetryableFailedChunkRecord> {
    const yielded = new Set<string>();
    for (const batch of this.loadSerializedFailedBatches()) {
      for (const rawChunk of batch.chunks) {
        const chunkId = getPendingChunkId(rawChunk);
        if (!chunkId || yielded.has(chunkId)) {
          continue;
        }
        const latest = latestById.get(chunkId);
        if (
          !latest ||
          latest.attemptCount !== batch.attemptCount ||
          latest.error !== batch.error ||
          latest.lastAttempt !== batch.lastAttempt
        ) {
          continue;
        }

        const filePath = getPendingChunkFilePath(rawChunk);
        const inScope = roots === null || (filePath !== null && this.isFileInCurrentScope(filePath, roots));
        if (!inScope || !shouldProcess(filePath)) {
          continue;
        }

        const normalized = normalizeFailedBatch({ ...batch, chunks: [rawChunk] }, maxChunkTokens);
        const chunk = normalized?.chunks[0];
        if (!chunk) {
          continue;
        }
        yielded.add(chunkId);
        yield {
          chunk,
          attemptCount: batch.attemptCount,
        };
      }
    }
  }

  private restoreMissingChunkRows(database: Database, chunks: readonly PendingChunk[]): void {
    const missing: ChunkData[] = [];
    for (const chunk of chunks) {
      if (database.getChunk(chunk.id)) {
        continue;
      }
      missing.push({
        chunkId: chunk.id,
        contentHash: chunk.contentHash,
        filePath: chunk.metadata.filePath,
        startLine: chunk.metadata.startLine,
        endLine: chunk.metadata.endLine,
        nodeType: chunk.metadata.chunkType,
        name: chunk.metadata.name,
        language: chunk.metadata.language,
        documentKind: chunk.metadata.documentLocation?.kind,
        pageStart: chunk.metadata.documentLocation?.pageStart,
        pageEnd: chunk.metadata.documentLocation?.pageEnd,
        sourceText: chunk.metadata.sourceText,
        blameSha: chunk.metadata.blameSha,
        blameAuthor: chunk.metadata.blameAuthor,
        blameAuthorEmail: chunk.metadata.blameAuthorEmail,
        blameCommittedAt: chunk.metadata.blameCommittedAt,
        blameSummary: chunk.metadata.blameSummary,
      });
    }
    if (missing.length > 0) {
      database.upsertChunksBatch(missing);
    }
  }

  private getProviderRateLimits(provider: string): {
    concurrency: number;
    intervalMs: number;
    minRetryMs: number;
    maxRetryMs: number;
  } {
    switch (provider) {
      case "openai":
        return { concurrency: 3, intervalMs: 500, minRetryMs: 1000, maxRetryMs: 30000 };
      case "google":
        return { concurrency: 5, intervalMs: 200, minRetryMs: 1000, maxRetryMs: 30000 };
      case "ollama":
        return { concurrency: 5, intervalMs: 0, minRetryMs: 500, maxRetryMs: 5000 };
      case "custom": {
        // Custom providers allow user-configurable concurrency and request interval.
        // Defaults are conservative (3 concurrent, 1s interval) for cloud endpoints;
        // users running local servers should set concurrency higher and intervalMs to 0.
        const customConfig = this.config.customProvider;
        return {
          concurrency: customConfig?.concurrency ?? 3,
          intervalMs: customConfig?.requestIntervalMs ?? 1000,
          minRetryMs: 1000,
          maxRetryMs: 30000,
        };
      }
      default:
        return { concurrency: 3, intervalMs: 1000, minRetryMs: 1000, maxRetryMs: 30000 };
    }
  }

  private async processPendingChunkBatch(
    chunks: PendingChunk[],
    options: {
      store: VectorStore;
      provider: EmbeddingProviderInterface;
      invertedIndex: InvertedIndex;
      database: Database;
      configuredProviderInfo: ConfiguredProviderInfo;
      queue: PQueue;
      providerRateLimits: ReturnType<Indexer["getProviderRateLimits"]>;
      rateLimitState: EmbeddingRateLimitState;
      failedState: FailedBatchWriteState;
      attemptCounts: Map<string, number>;
      forceReembed: boolean;
      reuseCachedEmbeddings: boolean;
      incrementRepeatedFailures: boolean;
      // When true (recovery path), embed previously-failed chunks one per request
      // so a permanently-failing chunk is isolated instead of failing its batch.
      forceSingleItemBatches?: boolean;
      onSucceeded?: (chunks: PendingChunk[]) => void;
      onProgress?: (progress: Readonly<PendingChunkBatchResult>) => void;
      signal?: AbortSignal;
      setPhase?: (phase: string) => void | Promise<void>;
      heartbeat?: () => void | Promise<void>;
      onProviderError?: (error: ProviderRequestError) => void;
    },
  ): Promise<PendingChunkBatchResult> {
    chunks = deduplicateLastById(chunks);
    const result: PendingChunkBatchResult = {
      indexedChunks: 0,
      failedChunks: 0,
      tokensUsed: 0,
      failedChunkIds: new Set<string>(),
    };
    if (chunks.length === 0) {
      return result;
    }
    throwIfOperationAborted(options.signal);

    const chunksNeedingEmbedding: PendingChunk[] = [];
    let cachedChunkCount = 0;
    if (options.reuseCachedEmbeddings && !options.forceReembed) {
      const missingHashes = new Set(options.database.getMissingEmbeddings(chunks.map((chunk) => chunk.contentHash)));
      for (const chunk of chunks) {
        if (missingHashes.has(chunk.contentHash)) {
          chunksNeedingEmbedding.push(chunk);
          continue;
        }

        const embeddingBuffer = options.database.getEmbedding(chunk.contentHash);
        if (!embeddingBuffer) {
          chunksNeedingEmbedding.push(chunk);
          continue;
        }

        options.store.add(chunk.id, Array.from(bufferToFloat32Array(embeddingBuffer)), chunk.metadata);
        options.invertedIndex.removeChunk(chunk.id);
        options.invertedIndex.addChunk(chunk.id, chunk.content);
        options.onSucceeded?.([chunk]);
        result.indexedChunks += 1;
        cachedChunkCount += 1;
      }
    } else {
      chunksNeedingEmbedding.push(...chunks);
    }

    this.logger.cache("info", "Embedding cache lookup", {
      needsEmbedding: chunksNeedingEmbedding.length,
      fromCache: cachedChunkCount,
    });
    if (cachedChunkCount > 0) {
      this.logger.recordChunksFromCache(cachedChunkCount);
      options.onProgress?.(result);
    }

    if (chunksNeedingEmbedding.length === 0) {
      return result;
    }

    const pendingChunksById = new Map(chunksNeedingEmbedding.map((chunk) => [chunk.id, chunk]));
    const embeddingPartsByChunk = new Map<string, Array<{ vector: number[]; tokenCount: number } | undefined>>();
    const completedVectorsByChunkId = new Map<string, number[]>();
    const completedChunkIds = new Set<string>();
    const batchOptions = getDynamicBatchOptions(options.configuredProviderInfo, this.config.embedding?.batch, this.config.embeddingFallback);
    // On the recovery path, embed previously-failed chunks one per request so a
    // permanently-failing chunk is isolated instead of failing its whole batch.
    // Scoped to ollama (whose default batch size groups chunks); other providers
    // keep their existing recovery batching.
    if (options.forceSingleItemBatches && options.configuredProviderInfo.provider === "ollama") {
      batchOptions.maxBatchItems = 1;
    }
    const requestBatches = createPendingEmbeddingRequestBatches(chunksNeedingEmbedding, batchOptions);
    let fatalError: unknown;

    for (const requestBatch of requestBatches) {
      throwIfOperationAborted(options.signal);
      try {
        await raceWithOperationSignal(
          options.queue.onSizeLessThan(Math.max(1, options.providerRateLimits.concurrency)),
          options.signal,
        );
      } catch (error: unknown) {
        await options.queue.onIdle();
        throwIfOperationAborted(options.signal);
        throw error;
      }
      const task = options.queue.add(async () => {
        throwIfOperationAborted(options.signal);
        if (options.rateLimitState.backoffMs > 0) {
          await raceWithOperationSignal(
            new Promise(resolve => setTimeout(resolve, options.rateLimitState.backoffMs)),
            options.signal,
          );
        }

        try {
          const embeddingResult = await raceWithOperationSignal(
            pRetry(
              async () => {
                const texts = requestBatch.map((request) => request.text);
                throwIfOperationAborted(options.signal);
                return options.provider.embedBatch(texts, {
                  signal: options.signal,
                  setPhase: options.setPhase,
                  heartbeat: options.heartbeat,
                });
              },
              {
                signal: options.signal,
                retries: this.config.indexing.retries,
                minTimeout: Math.max(this.config.indexing.retryDelayMs, options.providerRateLimits.minRetryMs),
                maxTimeout: options.providerRateLimits.maxRetryMs,
                factor: 2,
                shouldRetry: ({ error }) => shouldRetryEmbeddingRequest(error),
                onFailedAttempt: (attempt) => {
                  if (isOperationInterruption(attempt.error)) return;
                  const message = getErrorMessage(attempt.error);
                  if (isRateLimitError(attempt.error)) {
                    options.rateLimitState.backoffMs = Math.min(
                      options.providerRateLimits.maxRetryMs,
                      (options.rateLimitState.backoffMs || options.providerRateLimits.minRetryMs) * 2,
                    );
                    this.logger.embedding("warn", "Rate limited, backing off", {
                      attempt: attempt.attemptNumber,
                      retriesLeft: attempt.retriesLeft,
                      backoffMs: options.rateLimitState.backoffMs,
                    });
                  } else {
                    this.logger.embedding("error", "Embedding batch failed", {
                      attempt: attempt.attemptNumber,
                      error: message,
                    });
                  }
                },
              },
            ),
            options.signal,
          );

          if (options.rateLimitState.backoffMs > 0) {
            options.rateLimitState.backoffMs = Math.max(0, options.rateLimitState.backoffMs - 2000);
          }

          const touchedChunkIds = new Set<string>();
          requestBatch.forEach((request, index) => {
            if (result.failedChunkIds.has(request.chunk.id) || completedChunkIds.has(request.chunk.id)) {
              return;
            }

            const vector = embeddingResult.embeddings[index];
            if (!vector) {
              throw new Error(`Embedding API returned too few vectors for chunk ${request.chunk.id}`);
            }

            const parts = embeddingPartsByChunk.get(request.chunk.id) ?? [];
            parts[request.partIndex] = {
              vector,
              tokenCount: request.tokenCount,
            };
            embeddingPartsByChunk.set(request.chunk.id, parts);
            touchedChunkIds.add(request.chunk.id);
          });

          const pooledResults: Array<{ chunk: PendingChunk; vector: number[] }> = [];
          for (const chunkId of touchedChunkIds) {
            if (result.failedChunkIds.has(chunkId) || completedChunkIds.has(chunkId)) {
              continue;
            }
            const chunk = pendingChunksById.get(chunkId);
            if (!chunk) {
              continue;
            }
            const parts = embeddingPartsByChunk.get(chunk.id) ?? [];
            if (!hasAllEmbeddingParts(parts, chunk.texts.length)) {
              continue;
            }

            const orderedParts = parts as Array<{ vector: number[]; tokenCount: number }>;
            pooledResults.push({
              chunk,
              vector: poolEmbeddingVectors(
                orderedParts.map((part) => part.vector),
                orderedParts.map((part) => part.tokenCount),
              ),
            });
          }

          if (pooledResults.length > 0) {
            options.database.upsertEmbeddingsBatch(pooledResults.map(({ chunk, vector }) => ({
              contentHash: chunk.contentHash,
              embedding: float32ArrayToBuffer(vector),
              chunkText: chunk.storageText,
              model: options.configuredProviderInfo.modelInfo.model,
            })));

            const succeededChunks = pooledResults.map(({ chunk }) => chunk);
            for (const { chunk, vector } of pooledResults) {
              completedVectorsByChunkId.set(chunk.id, vector);
            }
            for (const chunk of succeededChunks) {
              completedChunkIds.add(chunk.id);
              embeddingPartsByChunk.delete(chunk.id);
            }

          }

          result.tokensUsed += embeddingResult.totalTokensUsed;
          this.logger.recordEmbeddingApiCall(embeddingResult.totalTokensUsed);
          this.logger.embedding("debug", "Embedded batch", {
            batchSize: pooledResults.length,
            requestCount: requestBatch.length,
            tokens: embeddingResult.totalTokensUsed,
          });
        } catch (error) {
          if (isOperationInterruption(error)) throw error;
          throwIfOperationAborted(options.signal);
          if (error instanceof ProviderRequestError) {
            options.onProviderError?.(error);
          }
          const failedChunks = getUniquePendingChunksFromRequests(requestBatch)
            .filter((chunk) => !completedChunkIds.has(chunk.id))
            .filter((chunk) => options.incrementRepeatedFailures || !result.failedChunkIds.has(chunk.id));
          const failureMessage = getErrorMessage(error);
          const failureTimestamp = new Date().toISOString();

          for (const chunk of failedChunks) {
            if (!result.failedChunkIds.has(chunk.id)) {
              result.failedChunkIds.add(chunk.id);
              result.failedChunks += 1;
            }
            embeddingPartsByChunk.delete(chunk.id);
            const attemptCount = (options.attemptCounts.get(chunk.id) ?? 0) + 1;
            options.attemptCounts.set(chunk.id, attemptCount);
            this.writeFailedBatchRecord(options.failedState, {
              chunks: [chunk],
              error: failureMessage,
              attemptCount,
              lastAttempt: failureTimestamp,
            });
          }

          this.logger.recordEmbeddingError();
          this.logger.embedding("error", "Failed to embed batch after retries", {
            batchSize: failedChunks.length,
            requestCount: requestBatch.length,
            error: failureMessage,
          });
        }

        options.onProgress?.(result);
      }, { signal: options.signal });
      void task.catch((error: unknown) => {
        fatalError ??= error;
      });
    }

    await options.queue.onIdle();
    throwIfOperationAborted(options.signal);
    if (fatalError !== undefined) {
      throw fatalError;
    }

    const orderedSucceededChunks = chunksNeedingEmbedding.filter((chunk) => completedVectorsByChunkId.has(chunk.id));
    if (orderedSucceededChunks.length > 0) {
      try {
        options.store.addBatch(orderedSucceededChunks.map((chunk) => ({
          id: chunk.id,
          vector: completedVectorsByChunkId.get(chunk.id)!,
          metadata: chunk.metadata,
        })));
        for (const chunk of orderedSucceededChunks) {
          options.invertedIndex.removeChunk(chunk.id);
          options.invertedIndex.addChunk(chunk.id, chunk.content);
        }
        options.onSucceeded?.(orderedSucceededChunks);
        result.indexedChunks += orderedSucceededChunks.length;
        this.logger.recordChunksEmbedded(orderedSucceededChunks.length);
      } catch (error) {
        const failureMessage = getErrorMessage(error);
        const failureTimestamp = new Date().toISOString();
        for (const chunk of orderedSucceededChunks) {
          options.store.remove(chunk.id);
          options.invertedIndex.removeChunk(chunk.id);
          result.failedChunkIds.add(chunk.id);
          result.failedChunks += 1;
          const attemptCount = (options.attemptCounts.get(chunk.id) ?? 0) + 1;
          options.attemptCounts.set(chunk.id, attemptCount);
          this.writeFailedBatchRecord(options.failedState, {
            chunks: [chunk],
            error: failureMessage,
            attemptCount,
            lastAttempt: failureTimestamp,
          });
        }
        this.logger.recordEmbeddingError();
        this.logger.embedding("error", "Failed to publish embedded chunks", {
          batchSize: orderedSucceededChunks.length,
          error: failureMessage,
        });
      }
      options.onProgress?.(result);
    }
    return result;
  }

  private async rerankCandidatesWithApi(
    query: string,
    candidates: RankedCandidate[],
    options?: {
      definitionIntent?: boolean;
      hasIdentifierHints?: boolean;
      signal?: AbortSignal;
      setPhase?: (phase: string) => void | Promise<void>;
      heartbeat?: () => void | Promise<void>;
    }
  ): Promise<RankedCandidate[]> {
    const reranker = this.config.reranker;
    if (!reranker || !reranker.enabled || candidates.length <= 1) {
      return candidates;
    }

    const queryIntent = analyzeQueryIntent(query);
    const preferSourcePaths = queryIntent.preferSourcePaths;
    const docIntent = queryIntent.primary === "docs";

    if (options?.definitionIntent === true) {
      return candidates;
    }

    if (options?.hasIdentifierHints === true && preferSourcePaths && !docIntent) {
      return candidates;
    }

    const topN = Math.min(reranker.topN, candidates.length);
    const markupContentCache: MarkupChunkContentCache = new Map();
    const head = candidates.slice(0, topN);
    const tail = candidates.slice(topN);
    const grouped = new Map<ExternalRerankBand, RankedCandidate[]>([
      ["implementation", []],
      ["documentation", []],
      ["test", []],
      ["config", []],
      ["other", []],
    ]);

    for (const candidate of head) {
      const band = classifyExternalRerankBand(candidate, queryIntent);
      grouped.get(band)?.push(candidate);
    }

    const orderedBands: ExternalRerankBand[] = preferSourcePaths
      ? ["implementation", "other", "config", "documentation", "test"]
      : queryIntent.primary === "docs"
        ? ["documentation", "implementation", "config", "other", "test"]
        : queryIntent.primary === "test"
          ? ["test", "implementation", "other", "documentation", "config"]
          : queryIntent.primary === "config"
            ? ["config", "implementation", "other", "documentation", "test"]
            : ["implementation", "other", "config", "documentation", "test"];

    try {
      const rerankedHead: RankedCandidate[] = [];
      for (const band of orderedBands) {
        throwIfOperationAborted(options?.signal);
        const bandCandidates = grouped.get(band) ?? [];
        if (bandCandidates.length <= 1) {
          rerankedHead.push(...bandCandidates);
          continue;
        }

        const documents = await Promise.all(
          bandCandidates.map(async (candidate) => ({
            id: candidate.id,
            text: await this.createRerankerDocumentText(candidate, markupContentCache),
          }))
        );
        const rankedIds = await this.callExternalReranker(
          query,
          documents,
          reranker,
          options?.signal,
          options?.setPhase,
        );
        if (rankedIds.length === 0) {
          rerankedHead.push(...bandCandidates);
          continue;
        }

        const order = new Map(rankedIds.map((id, index) => [id, index]));
        const bandReranked = [...bandCandidates].sort((a, b) => {
          const aRank = order.get(a.id) ?? Number.MAX_SAFE_INTEGER;
          const bRank = order.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          if (aRank !== bRank) {
            return aRank - bRank;
          }
          if (b.score !== a.score) {
            return b.score - a.score;
          }
          return a.id.localeCompare(b.id);
        });
        const shouldDiversifyBand = !options?.hasIdentifierHints;
        rerankedHead.push(...diversifyCandidatesByFile(bandReranked, shouldDiversifyBand));
      }

      this.logger.search("debug", "Applied external reranker", {
        provider: reranker.provider,
        model: reranker.model,
        candidateCount: head.length,
        bands: orderedBands,
      });

      return [...rerankedHead, ...tail];
    } catch (error) {
      if (isOperationInterruption(error)) throw error;
      throwIfOperationAborted(options?.signal);
      this.logger.search("warn", "External reranker failed; using deterministic order", {
        provider: reranker.provider,
        model: reranker.model,
        error: getErrorMessage(error),
      });
      return candidates;
    }
  }

  private async callExternalReranker(
    query: string,
    documents: RerankDocumentPayload[],
    reranker: RerankerConfig,
    signal?: AbortSignal,
    setPhase?: (phase: string) => void | Promise<void>,
  ): Promise<string[]> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (reranker.apiKey) {
      headers.Authorization = `Bearer ${reranker.apiKey}`;
    }

    const requestSignal = createProviderRequestSignal(signal, reranker.timeoutMs);
    try {
      await setPhase?.("reranking");
      throwIfOperationAborted(signal);
      return await raceWithOperationSignal((async () => {
        const response = await fetch(`${reranker.baseUrl}/rerank`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: reranker.model,
            query,
            documents: documents.map((document) => document.text),
            top_n: documents.length,
            return_documents: false,
          }),
          signal: requestSignal.signal,
        });

        if (!response.ok) {
          await response.text();
          throw new ProviderRequestError({
            statusCode: response.status,
            message: `Reranking provider returned HTTP ${response.status}.`,
          });
        }

        let body: { results?: Array<{ index?: number; relevance_score?: number }> };
        try {
          body = await response.json() as typeof body;
        } catch (error) {
          if (isOperationInterruption(error)) throw error;
          throw new ProviderRequestError({
            kind: "malformed_response",
            retryable: true,
            message: "Reranking provider returned malformed JSON.",
          });
        }
        if (!Array.isArray(body.results)) {
          throw new ProviderRequestError({
            kind: "malformed_response",
            retryable: true,
            message: "Reranking provider returned an invalid response.",
          });
        }

        return body.results
          .map((result) => {
            const index = typeof result.index === "number" ? result.index : -1;
            return documents[index]?.id;
          })
          .filter((id): id is string => typeof id === "string");
      })(), requestSignal.signal);
    } catch (error) {
      throwIfOperationAborted(requestSignal.signal);
      if (error instanceof ProviderRequestError) throw error;
      throw new ProviderRequestError({ retryable: true });
    } finally {
      requestSignal.dispose();
    }
  }

  private async readChunkContent(
    metadata: ChunkMetadata,
    filePath: string,
    contextLines: number,
    markupContentCache: MarkupChunkContentCache,
  ): Promise<{ content: string; startLine: number; endLine: number }> {
    if (isMarkupFilePath(filePath)) {
      let pending = markupContentCache.get(filePath);
      if (!pending) {
        pending = fsPromises.readFile(filePath, "utf-8").then((content) => {
          const [parsed] = parseFiles(
            [{ path: filePath, content }],
            this.config.indexing.linesPerChunk,
            this.config.indexing.maxChunksPerFile,
          );
          if (!parsed || parsed.parseFailed) {
            throw new Error("Markup could not be parsed for retrieval");
          }
          return new Map(parsed.chunks.map((chunk) => [
            `${chunk.startLine}:${chunk.endLine}:${generateChunkHash(chunk)}`,
            chunk.content,
          ]));
        });
        markupContentCache.set(filePath, pending);
      }
      const chunks = await pending;
      const content = chunks.get(`${metadata.startLine}:${metadata.endLine}:${metadata.hash}`);
      if (content === undefined) {
        throw new Error("Indexed markup chunk no longer matches the source; reindex the file");
      }
      // Source coordinates identify the chunk, but raw context lines can contain
      // hidden text or geometry. Only the parser's semantic content is exposed.
      return { content, startLine: metadata.startLine, endLine: metadata.endLine };
    }

    const source = await fsPromises.readFile(filePath, "utf-8");
    const hasTerminalNewline = source.endsWith("\n");
    const lines = source.split("\n");
    if (hasTerminalNewline) lines.pop();
    const startLine = Math.max(1, metadata.startLine - contextLines);
    const endLine = Math.min(lines.length, metadata.endLine + contextLines);
    const content = lines.slice(startLine - 1, endLine).join("\n");
    return {
      content: hasTerminalNewline && endLine === lines.length ? `${content}\n` : content,
      startLine,
      endLine,
    };
  }

  private async createRerankerDocumentText(
    candidate: RankedCandidate,
    markupContentCache: MarkupChunkContentCache,
  ): Promise<string> {
    const parts = [
      `path: ${candidate.metadata.filePath}`,
      `chunk_type: ${candidate.metadata.chunkType}`,
      `language: ${candidate.metadata.language}`,
      candidate.metadata.documentLocation
        ? `pages: ${candidate.metadata.documentLocation.pageStart}-${candidate.metadata.documentLocation.pageEnd}`
        : `lines: ${candidate.metadata.startLine}-${candidate.metadata.endLine}`,
    ];

    if (candidate.metadata.name) {
      parts.push(`name: ${candidate.metadata.name}`);
    }

    const intent = isLikelyImplementationPath(candidate.metadata.filePath) ? "implementation" : "doc_or_test";
    parts.push(`intent_hint: ${intent}`);

    if (candidate.metadata.documentLocation) {
      const snippet = candidate.metadata.sourceText?.trim() ?? "";
      parts.push("snippet:");
      parts.push(snippet.length > 0 ? snippet : "[empty]");
    } else {
      try {
        const { content } = await this.readChunkContent(
          candidate.metadata,
          this.toMaterializedFilePath(candidate.metadata.filePath),
          0,
          markupContentCache,
        );
        const snippet = content.trim();
        parts.push("snippet:");
        parts.push(snippet.length > 0 ? snippet : "[empty]");
      } catch {
        parts.push("snippet:");
        parts.push("[unavailable]");
      }
    }

    return parts.join("\n");
  }

  async initialize(): Promise<void> {
    if (this.initializationPromise) {
      await this.initializationPromise;
    }
    if (this.isInitializedFor("reader")) {
      return;
    }
    await this.initializeOnce("reader", [], { skipAutoGc: true });
  }

  private async initializeOnce(
    mode: Exclude<InitializationMode, "none">,
    recoveredOwners: readonly IndexLockOwner[],
    options: { skipAutoGc?: boolean },
  ): Promise<void> {
    if (this.initializationPromise) {
      await this.initializationPromise;
      if (this.isInitializedFor(mode)) {
        return;
      }
      return this.initializeOnce(mode, recoveredOwners, options);
    }

    if (this.isInitializedFor(mode)) {
      return;
    }

    const initialization = this.initializeUnlocked(mode, recoveredOwners, options)
      .catch((error) => {
        this.resetLoadedIndexState();
        throw error;
      })
      .finally(() => {
        if (this.initializationPromise === initialization) {
          this.initializationPromise = null;
        }
      });
    this.initializationPromise = initialization;
    await initialization;
  }

  private isInitializedFor(mode: Exclude<InitializationMode, "none">): boolean {
    const hasStructuralState = Boolean(this.invertedIndex && this.database);
    const hasHybridState = Boolean(
      this.store && this.provider && this.invertedIndex && this.configuredProviderInfo && this.database,
    );
    const hasState = this.config.indexing.mode === "structural" ? hasStructuralState : hasHybridState;
    if (!hasState) {
      return false;
    }
    return mode === "reader"
      ? this.initializationMode !== "none"
      : this.initializationMode === "writer";
  }

  private recordReadIssue(
    component: IndexReadIssue["component"],
    message: string,
    error?: unknown,
    integrity?: IndexIntegrityIssue,
  ): void {
    this.readIssues.push(this.createReadIssue(component, message, integrity));
    this.readerArtifactRetryAfter.set(component, Date.now() + READER_ARTIFACT_RETRY_INTERVAL_MS);
    this.logger.warn(message, error === undefined ? undefined : { error: getErrorMessage(error) });
  }

  private createReadIssue(
    component: IndexReadIssue["component"],
    message: string,
    integrity?: IndexIntegrityIssue,
  ): IndexReadIssue {
    return {
      component,
      message,
      blocking: component !== "keyword" || this.config.indexing.mode === "structural",
      ...(integrity ? { integrity } : {}),
    };
  }

  /** The command that rebuilds this store's vector index from its stored embeddings. */
  private getVectorRepairCommand(): string {
    return ["ocbi", "repair", "--host", this.host, "--project", this.projectRoot].map(quoteShellWord).join(" ");
  }

  /**
   * The `ocbi index` command that rebuilds the whole store from `projectRoot`.
   * It carries the override where that checkout's own config refuses forced
   * rebuilds, and says when to add it where that config cannot be read.
   */
  private getForceRebuildCommand(projectRoot: string): string {
    let allowed: boolean | null;
    try {
      allowed = parseConfig(loadMergedConfig(projectRoot, this.host, { strict: true })).indexing.allowForceRebuild;
    } catch (error) {
      this.logger.debug("Could not read the force rebuild policy of a checkout", { projectRoot, error: getErrorMessage(error) });
      allowed = null;
    }
    // The stricter of what this process loaded and what is on disk applies to its own checkout.
    if (projectRoot === this.projectRoot && !this.config.indexing.allowForceRebuild) allowed = false;
    const command = (flags: string[]): string =>
      ["ocbi", "index", ...flags, "--host", this.host, "--project", projectRoot].map(quoteShellWord).join(" ");
    if (allowed === null) {
      return `\`${command(["--force"])}\`, with \`${FORCE_REBUILD_OVERRIDE_FLAG}\` after \`--force\` if that checkout's config sets indexing.allowForceRebuild to false`;
    }
    return `\`${command(allowed ? ["--force"] : ["--force", FORCE_REBUILD_OVERRIDE_FLAG])}\``;
  }

  /**
   * How to replace the whole store when its vector index cannot be rebuilt from
   * what the database holds. A forced rebuild is refused on a secondary checkout,
   * builds a separate index from a worktree that inherits one, and on a global
   * store does not get past a broken vector index, so each gets its own words.
   */
  private getFullRebuildGuidance(): string {
    if (this.config.scope === "global") {
      return "This store is shared by every project in global scope, and a forced rebuild from one project does not replace its vector index. " +
        `Remove or restore the store ${this.indexPath} by hand while no host is using it, then index each project again.`;
    }
    const elsewhere = `\`ocbi index --force\` (with \`${FORCE_REBUILD_OVERRIDE_FLAG}\` if indexing.allowForceRebuild is false there)`;
    const secondaryRoute = this.getRoutedSecondaryCheckout();
    if (secondaryRoute) {
      return secondaryRoute.primaryPath
        ? `Rebuild the store, which re-embeds every file, from its primary checkout: ${this.getForceRebuildCommand(secondaryRoute.primaryPath)}.`
        : `Rebuild the store, which re-embeds every file, with ${elsewhere} from ${this.describeSharedStoreRepairCheckout(secondaryRoute)}.`;
    }
    if (!this.isProjectOwnedIndexPath()) {
      return "This worktree reads an index that another checkout owns. " +
        `Rebuild the store, which re-embeds every file, with ${elsewhere} from the checkout that owns it.`;
    }
    return `Rebuild the store, which re-embeds every file: ${this.getForceRebuildCommand(this.projectRoot)}.`;
  }

  private createVectorIntegrityIssue(publication: VectorPublication, failure: VectorIntegrityFailure): IndexIntegrityIssue {
    return {
      storePath: this.indexPath,
      artifact: failure.artifact,
      reason: failure.reason,
      artifactPath: failure.path,
      identity: publication.identity,
      detail: failure.detail,
      repairCommand: this.getVectorRepairCommand(),
    };
  }

  /** Names the store, the broken file and the recovery step of a broken vector publication. */
  private getVectorIntegrityMessage(issue: IndexIntegrityIssue): string {
    const artifact = issue.artifact === "pointer"
      ? "publication pointer"
      : issue.artifact === "metadata" ? "vector metadata file" : "vectors file";
    return `The vector index of the store ${issue.storePath} is broken: ${artifact} ${issue.artifactPath} (${issue.reason}). ` +
      `${issue.detail}. Retrying or running index_codebase does not repair it. ` +
      `Run \`${issue.repairCommand}\` in a terminal: it rebuilds the vector index from the embeddings stored in the store's database ` +
      "without re-embedding, and says so when the store needs a full rebuild instead.";
  }

  /** A read failure that is not a broken publication: a missing fingerprint, an active writer, an I/O error. */
  private getVectorReadIssueMessage(error?: unknown): string {
    const cause = error === undefined ? "" : ` (${getErrorMessage(error)})`;
    const repair = `If no index run is active and it stays unreadable, run \`${this.getVectorRepairCommand()}\` in a terminal ` +
      "to rebuild the vector index from the stored embeddings without re-embedding.";
    const secondaryRoute = this.getRoutedSecondaryCheckout();
    if (this.config.scope === "global" || secondaryRoute || !this.isProjectOwnedIndexPath()) {
      return `Vector index of the shared store ${this.indexPath} could not be read${cause}. ` +
        `If an index run is active, retry when it finishes. ${repair} Nothing here resets a shared store automatically.`;
    }
    return `Vector index of the store ${this.indexPath} could not be read${cause}. ` +
      `Run index_codebase normally (no force) after any active index run finishes: it publishes a fingerprinted vector index. ${repair}`;
  }

  /**
   * Remembers a load's integrity failure for every reader of the store, unless
   * the publication was replaced during the load: then it was not this one that failed.
   */
  private rememberVectorIntegrityFailure(
    storePath: string,
    publication: VectorPublication,
    error: VectorIntegrityError,
  ): IndexIntegrityIssue | null {
    if (inspectVectorPublication(storePath).identity !== publication.identity) return null;
    const record = recordVectorIntegrityFailure(storePath, publication, {
      artifact: error.artifact,
      reason: error.reason,
      path: error.artifactPath,
      detail: error.detail,
    });
    return this.createVectorIntegrityIssue(publication, record);
  }

  /**
   * Loads the published vector index for a reader. A publication already known
   * to be broken is reported from its record, without reading it again.
   */
  private loadVectorStoreForReader(
    storePath: string,
    dimensions: number,
    publication: VectorPublication = inspectVectorPublication(storePath),
  ): { store: VectorStore } | { store: null; message: string; error?: unknown; integrity?: IndexIntegrityIssue } {
    const known = getKnownVectorIntegrityFailure(storePath, publication);
    if (known) {
      const integrity = this.createVectorIntegrityIssue(publication, known);
      return { store: null, message: this.getVectorIntegrityMessage(integrity), integrity };
    }
    const store = new VectorStore(storePath, dimensions);
    try {
      store.loadStrict();
    } catch (error) {
      const integrity = error instanceof VectorIntegrityError
        ? this.rememberVectorIntegrityFailure(storePath, publication, error)
        : null;
      return integrity
        ? { store: null, message: this.getVectorIntegrityMessage(integrity), error, integrity }
        : { store: null, message: this.getVectorReadIssueMessage(error), error };
    }
    clearVectorIntegrityFailure(storePath);
    return { store };
  }

  /**
   * Loads the published vector index for a writer. A broken publication stops
   * the run with the repair to use; only the repair itself goes on with an empty store.
   */
  private loadVectorStoreForWriter(store: VectorStore, storePath: string): void {
    const publication = inspectVectorPublication(storePath);
    if (publication.layout === "absent") return;
    // The repair reads the publication itself, so a wrong record cannot keep a sound store broken.
    const known = this.vectorRepair ? null : getKnownVectorIntegrityFailure(storePath, publication);
    let integrity = known ? this.createVectorIntegrityIssue(publication, known) : null;
    let cause: unknown;
    if (!integrity) {
      try {
        store.load();
        clearVectorIntegrityFailure(storePath);
        return;
      } catch (error) {
        if (!(error instanceof VectorIntegrityError)) throw error;
        integrity = this.rememberVectorIntegrityFailure(storePath, publication, error);
        if (!integrity) throw error;
        cause = error;
      }
    }
    if (this.vectorRepair) {
      this.vectorRepair.broken = integrity;
      store.reset();
      return;
    }
    throw new IndexIntegrityError(this.getVectorIntegrityMessage(integrity), integrity, { cause });
  }

  private getKeywordReadIssueMessage(): string {
    if (this.config.indexing.mode === "structural") {
      return "Structural keyword index could not be read. Search is unavailable until index_codebase rebuilds the structural BM25 publication.";
    }
    if (this.config.scope === "global") {
      return "Shared keyword index could not be read; semantic search remains available. Restore or repair the shared keyword artifact; automatic reset is disabled for global scope.";
    }
    const secondaryRoute = this.getRoutedSecondaryCheckout();
    if (secondaryRoute) {
      return "Keyword index could not be read from the shared repository store; semantic search remains available. " +
        "This secondary checkout does not repair the shared store; " +
        `run index_codebase with force=true from ${this.describeSharedStoreRepairCheckout(secondaryRoute)}.`;
    }
    if (!this.isProjectOwnedIndexPath()) {
      return "Keyword index could not be read from an inherited project index; semantic search remains available. Restore or repair it from the checkout that owns the index; do not rebuild it from this worktree.";
    }
    return "Keyword index could not be read; semantic search remains available. Restore a readable published keyword index, or run index_codebase with force=true after the active writer finishes.";
  }

  private getDatabaseReadIssueMessage(): string {
    if (this.config.scope === "global") {
      return "Shared index database could not be read. Restore or repair the shared SQLite database; automatic reset is disabled for global scope.";
    }
    const secondaryRoute = this.getRoutedSecondaryCheckout();
    if (secondaryRoute) {
      return `Index database could not be read from the shared repository store. This secondary checkout does not repair the shared store; ` +
        `run index_codebase with force=true from ${this.describeSharedStoreRepairCheckout(secondaryRoute)}.`;
    }
    if (!this.isProjectOwnedIndexPath()) {
      return "Index database could not be read from an inherited project index. Restore or repair it from the checkout that owns the index; do not migrate or rebuild it from this worktree.";
    }
    return "Index database could not be read. Run index_codebase normally to apply a compatible schema upgrade after the active writer finishes. If status reports a legacy absolute-path storage mismatch, use force=true for that separate rebuild; otherwise repair the database if migration fails.";
  }

  private getReaderFileFingerprint(filePath: string, identityOnly = false): string {
    try {
      const stats = statSync(filePath);
      if (identityOnly) {
        return `${stats.dev}:${stats.ino}`;
      }
      return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    } catch (error) {
      return `unavailable:${getErrorMessage(error)}`;
    }
  }

  private captureReaderArtifactFingerprint(): ReaderArtifactFingerprint {
    const storePath = path.join(this.indexPath, "vectors");
    const databasePath = this.readOnlyDatabasePathOverride ?? path.join(this.indexPath, "codebase.db");
    const publication = inspectVectorPublication(storePath);
    return {
      // A generation never changes once published, so its identity is enough. The legacy
      // pair is rewritten in place and needs the files' own fingerprints.
      vectors: publication.layout === "legacy"
        ? `${this.getReaderFileFingerprint(storePath)}|${this.getReaderFileFingerprint(`${storePath}.meta.json`)}`
        : publication.identity,
      keyword: this.getReaderFileFingerprint(path.join(this.indexPath, "inverted-index.json")),
      structuralGeneration: this.getReaderFileFingerprint(this.getStructuralGenerationPath()),
      database: `${this.getReaderFileFingerprint(databasePath)}|${this.getReaderFileFingerprint(`${databasePath}-wal`)}`,
      databaseIdentity: this.getReaderFileFingerprint(databasePath, true),
    };
  }

  private refreshReaderArtifacts(): void {
    if (this.initializationMode !== "reader") {
      return;
    }
    const isStructural = this.config.indexing.mode === "structural";
    if (!isStructural && !this.configuredProviderInfo) {
      return;
    }
    const configuredProviderInfo = this.configuredProviderInfo;

    const previousFingerprint = this.readerArtifactFingerprint;
    const currentFingerprint = this.captureReaderArtifactFingerprint();
    const issues = new Map(this.readIssues.map((issue) => [issue.component, issue]));
    const retryDue = (component: IndexReadIssue["component"]): boolean =>
      issues.has(component) && Date.now() >= (this.readerArtifactRetryAfter.get(component) ?? 0);
    const vectorsChanged = !previousFingerprint || currentFingerprint.vectors !== previousFingerprint.vectors;
    const keywordChanged = !previousFingerprint || currentFingerprint.keyword !== previousFingerprint.keyword;
    const structuralGenerationChanged = !previousFingerprint ||
      currentFingerprint.structuralGeneration !== previousFingerprint.structuralGeneration;
    const databaseChanged = !previousFingerprint || currentFingerprint.database !== previousFingerprint.database;
    const databaseReplaced = !previousFingerprint || currentFingerprint.databaseIdentity !== previousFingerprint.databaseIdentity;
    if (
      previousFingerprint &&
      !vectorsChanged &&
      !keywordChanged &&
      !structuralGenerationChanged &&
      !databaseChanged &&
      !Array.from(issues.keys()).some(retryDue)
    ) {
      return;
    }

    const setIssue = (
      component: IndexReadIssue["component"],
      message: string,
      error?: unknown,
      integrity?: IndexIntegrityIssue,
    ): void => {
      if (!issues.has(component)) {
        this.logger.warn(message, error === undefined ? undefined : { error: getErrorMessage(error) });
      }
      issues.set(component, this.createReadIssue(component, message, integrity));
      this.readerArtifactRetryAfter.set(component, Date.now() + READER_ARTIFACT_RETRY_INTERVAL_MS);
    };

    const storePath = path.join(this.indexPath, "vectors");
    const invertedIndexPath = path.join(this.indexPath, "inverted-index.json");
    const dbPath = this.readOnlyDatabasePathOverride ?? path.join(this.indexPath, "codebase.db");

    if (
      !isStructural && (
      vectorsChanged ||
      retryDue("vectors")
      )
    ) {
      const publication = inspectVectorPublication(storePath);
      if (publication.layout !== "absent") {
        const loaded = this.loadVectorStoreForReader(storePath, configuredProviderInfo!.modelInfo.dimensions, publication);
        if (loaded.store) {
          this.store = loaded.store;
          issues.delete("vectors");
          this.readerArtifactRetryAfter.delete("vectors");
        } else {
          setIssue("vectors", loaded.message, loaded.error, loaded.integrity);
        }
      } else if (issues.has("vectors")) {
        setIssue("vectors", this.getVectorReadIssueMessage());
      }
    }

    const shouldRefreshStructuralDatabase = isStructural && (
      databaseReplaced || databaseChanged || structuralGenerationChanged || retryDue("database") || retryDue("keyword")
    );
    if (shouldRefreshStructuralDatabase) {
      if (existsSync(dbPath)) {
        try {
          const database = Database.openReadOnly(dbPath);
          if (this.database) this.retiredDatabases.push(this.database);
          this.database = database;
          issues.delete("database");
          this.readerArtifactRetryAfter.delete("database");
        } catch (error) {
          setIssue("database", this.getDatabaseReadIssueMessage(), error);
        }
      } else {
        setIssue("database", this.getDatabaseReadIssueMessage());
      }
    }

    if (
      keywordChanged || structuralGenerationChanged || (isStructural && databaseChanged) || retryDue("keyword") ||
      (!existsSync(invertedIndexPath) && (isStructural
        ? (this.database?.getIndexPresence().hasChunks ?? false)
        : (this.store?.count() ?? 0) > 0))
    ) {
      if (existsSync(invertedIndexPath)) {
        try {
          const invertedIndex = new InvertedIndex(invertedIndexPath);
          invertedIndex.load();
          if (isStructural) {
            const hasChunks = this.database?.getIndexPresence().hasChunks ?? false;
            const storedGeneration = this.database?.getMetadata("index.structuralGeneration") ?? null;
            const publishedGeneration = this.readStructuralPublishedGeneration();
            if (hasChunks && invertedIndex.getDocumentCount() === 0) {
              throw new Error("Structural keyword index is empty for the committed chunk catalog.");
            }
            if (hasChunks && storedGeneration !== publishedGeneration) {
              throw new Error("Structural keyword publication generation does not match SQLite.");
            }
          }
          this.invertedIndex = invertedIndex;
          issues.delete("keyword");
          this.readerArtifactRetryAfter.delete("keyword");
        } catch (error) {
          if (isStructural) this.invertedIndex = new InvertedIndex(invertedIndexPath);
          setIssue("keyword", this.getKeywordReadIssueMessage(), error);
        }
      } else if ((isStructural
        ? (this.database?.getIndexPresence().hasChunks ?? false)
        : (this.store?.count() ?? 0) > 0) || issues.has("keyword")) {
        if (isStructural) this.invertedIndex = new InvertedIndex(invertedIndexPath);
        setIssue("keyword", this.getKeywordReadIssueMessage());
      }
    }

    if (
      !isStructural && (
      databaseReplaced ||
      (databaseChanged && issues.has("database")) ||
      retryDue("database")
      )
    ) {
      if (existsSync(dbPath)) {
        try {
          const database = Database.openReadOnly(dbPath);
          if (this.database) {
            this.retiredDatabases.push(this.database);
          }
          this.database = database;
          issues.delete("database");
          this.readerArtifactRetryAfter.delete("database");
        } catch (error) {
          setIssue("database", this.getDatabaseReadIssueMessage(), error);
        }
      } else if ((this.store?.count() ?? 0) > 0 || issues.has("database")) {
        setIssue("database", this.getDatabaseReadIssueMessage());
      }
    }

    if (!issues.has("database")) {
      try {
        this.indexCompatibility = isStructural
          ? { compatible: true }
          : this.validateIndexCompatibility(this.configuredProviderInfo!);
      } catch (error) {
        setIssue("database", this.getDatabaseReadIssueMessage(), error);
      }
    }

    this.readIssues = Array.from(issues.values());
    this.readerArtifactFingerprint = currentFingerprint;
  }

  private refreshInactiveWriterArtifacts(): boolean {
    if (this.initializationMode !== "writer" || this.activeIndexLease) {
      return true;
    }

    const previousFingerprint = this.writerArtifactFingerprint;
    const currentFingerprint = this.captureReaderArtifactFingerprint();
    const retryDue = this.readIssues.some((issue) =>
      Date.now() >= (this.readerArtifactRetryAfter.get(issue.component) ?? 0)
    );
    const artifactsChanged = !previousFingerprint ||
      currentFingerprint.vectors !== previousFingerprint.vectors ||
      currentFingerprint.keyword !== previousFingerprint.keyword ||
      currentFingerprint.structuralGeneration !== previousFingerprint.structuralGeneration ||
      currentFingerprint.database !== previousFingerprint.database ||
      currentFingerprint.databaseIdentity !== previousFingerprint.databaseIdentity;
    if (!artifactsChanged && !retryDue) {
      return true;
    }
    if (
      !previousFingerprint ||
      currentFingerprint.databaseIdentity !== previousFingerprint.databaseIdentity
    ) {
      return false;
    }

    this.initializationMode = "reader";
    this.readerArtifactFingerprint = previousFingerprint;
    try {
      this.refreshReaderArtifacts();
      this.writerArtifactFingerprint = this.readerArtifactFingerprint ?? currentFingerprint;
    } finally {
      this.readerArtifactFingerprint = null;
      this.initializationMode = "writer";
    }
    return true;
  }

  private async initializeUnlocked(
    mode: Exclude<InitializationMode, "none">,
    recoveredOwners: readonly IndexLockOwner[] = [],
    options: { skipAutoGc?: boolean } = {},
  ): Promise<void> {
    if (mode === "writer") {
      this.requireActiveLease();
    }
    this.readIssues = [];
    this.readerArtifactRetryAfter.clear();

    if (this.config.indexing.mode === "structural") {
      await this.initializeStructuralUnlocked(mode, recoveredOwners, options);
      return;
    }

    this.configuredProviderInfo = await resolveConfiguredEmbeddingProvider(this.config);

    if (!this.configuredProviderInfo) {
      throw new Error(
        "No embedding provider available. Configure OpenAI, Google, Ollama, or a custom OpenAI-compatible endpoint."
      );
    }

    this.logger.info("Initializing indexer", {
      provider: this.configuredProviderInfo.provider,
      model: this.configuredProviderInfo.modelInfo.model,
      scope: this.config.scope,
      rerankerEnabled: this.config.reranker?.enabled ?? false,
    });

    this.provider = createEmbeddingProvider(this.configuredProviderInfo, this.config.embeddingFallback, (error) => {
      reportEmbeddingFallback(error);
      this.logger.warn("Using fallback embeddings after a primary request failed", {
        statusCode: error.statusCode,
        timedOut: error.timedOut,
      });
    });

    const dimensions = this.configuredProviderInfo.modelInfo.dimensions;
    const storePath = path.join(this.indexPath, "vectors");
    const invertedIndexPath = path.join(this.indexPath, "inverted-index.json");
    const dbPath = path.join(this.indexPath, "codebase.db");
    const readerDbPath = this.readOnlyDatabasePathOverride ?? dbPath;
    let dbIsNew = !existsSync(dbPath);
    const readerArtifactFingerprint = mode === "reader"
      ? this.captureReaderArtifactFingerprint()
      : null;

    if (mode === "writer") {
      await fsPromises.mkdir(this.indexPath, { recursive: true });

      // Interrupted recovery remains entirely under the writer lease.
      if (recoveredOwners.length > 0 && this.config.scope === "project" && !this.canRecoverInterruptedProjectIndex()) {
        throw new Error(INHERITED_INDEX_RECOVERY_REFUSAL);
      }
      for (const recoveredOwner of recoveredOwners) {
        recoverLeaseArtifacts(this.indexPath, recoveredOwner, [
          storePath,
          `${storePath}.meta.json`,
        ]);
      }
      if (recoveredOwners.length > 0 && this.config.scope === "project") {
        for (const recoveredOwner of recoveredOwners) {
          const refusal = this.getInterruptedRecoveryRefusal(recoveredOwner);
          if (refusal) throw new Error(refusal);
        }
        if (recoveredOwners.some((owner) => this.recoveryFinishesClear(owner))) {
          await this.resetLocalIndexArtifacts();
        }
      }

      this.store = new VectorStore(storePath, dimensions);
      this.loadVectorStoreForWriter(this.store, storePath);

      this.invertedIndex = new InvertedIndex(invertedIndexPath);
      try {
        this.invertedIndex.load();
      } catch (error) {
        if (isUnsupportedKeywordIndexVersion(error)) throw error;
        // The repair writes the vector index only: a keyword index that does not load stays for the next index run.
        if (existsSync(invertedIndexPath) && !this.vectorRepair?.keepArtifacts) {
          const secondaryRoute = this.getRoutedSecondaryCheckout();
          if (secondaryRoute) {
            throw new Error(
              this.getSharedStoreRepairRefusal(secondaryRoute, "keyword index", invertedIndexPath, error),
              { cause: error },
            );
          }
          await fsPromises.unlink(invertedIndexPath);
        }
        this.invertedIndex = new InvertedIndex(invertedIndexPath);
      }

      try {
        this.database = new Database(dbPath);
      } catch (error) {
        if (this.vectorRepair?.keepArtifacts && isSqliteCorruptionError(error)) {
          throw new VectorRepairBlockedError(
            `The index database ${dbPath} is corrupt (${getErrorMessage(error)}), so the repair stopped before the store was reset. ` +
            (this.vectorRepair.broken ? this.getFullRebuildGuidance() : this.getDatabaseReadIssueMessage()),
            { cause: error },
          );
        }
        if (!(await this.tryResetCorruptedIndex("initializing index database", error))) {
          throw error;
        }

        this.store = new VectorStore(storePath, dimensions);
        this.invertedIndex = new InvertedIndex(invertedIndexPath);
        this.database = new Database(dbPath);
        dbIsNew = true;
      }
    } else {
      this.store = new VectorStore(storePath, dimensions);
      const publication = inspectVectorPublication(storePath);
      if (publication.layout !== "absent") {
        const loaded = this.loadVectorStoreForReader(storePath, dimensions, publication);
        if (loaded.store) {
          this.store = loaded.store;
        } else {
          this.recordReadIssue("vectors", loaded.message, loaded.error, loaded.integrity);
        }
      }

      this.invertedIndex = new InvertedIndex(invertedIndexPath);
      if (existsSync(invertedIndexPath)) {
        try {
          this.invertedIndex.load();
        } catch (error) {
          this.recordReadIssue(
            "keyword",
            this.getKeywordReadIssueMessage(),
            error,
          );
          this.invertedIndex = new InvertedIndex(invertedIndexPath);
        }
      } else if (this.store.count() > 0) {
        this.recordReadIssue("keyword", this.getKeywordReadIssueMessage());
      }

      if (existsSync(readerDbPath)) {
        try {
          this.database = Database.openReadOnly(readerDbPath);
        } catch (error) {
          this.recordReadIssue(
            "database",
            this.getDatabaseReadIssueMessage(),
            error,
          );
          this.database = Database.createEmptyReadOnly();
        }
      } else {
        this.database = Database.createEmptyReadOnly();
        if (this.store.count() > 0) {
          this.recordReadIssue(
            "database",
            `Index database is missing for the published vectors. ${this.getDatabaseReadIssueMessage()}`,
          );
        }
      }
    }

    if (isGitRepo(this.materializedProjectRoot)) {
      this.currentBranch = this.branchNameOverride ?? getBranchOrDefault(this.materializedProjectRoot);
      this.baseBranch = getBaseBranch(this.materializedProjectRoot);
      this.logger.branch("info", "Detected git repository", {
        currentBranch: this.currentBranch,
        baseBranch: this.baseBranch,
      });
    } else {
      this.currentBranch = "default";
      this.baseBranch = "default";
      this.logger.branch("debug", "Not a git repository, using default branch");
    }
    this.refreshRuntimeArtifactPaths();

    if (mode === "writer" && recoveredOwners.length > 0) {
      await this.recoverFromInterruptedIndexingUnlocked(recoveredOwners);
    }

    if (mode === "writer" && dbIsNew && this.store.count() > 0) {
      this.migrateFromLegacyIndex();
    }

    this.loadFileHashCache();

    this.indexCompatibility = this.validateIndexCompatibility(this.configuredProviderInfo);
    if (!this.indexCompatibility.compatible) {
      this.logger.warn("Index compatibility issue detected", {
        reason: this.indexCompatibility.reason,
        storedMetadata: this.indexCompatibility.storedMetadata,
        configuredProviderInfo: this.configuredProviderInfo,
      });
    }

    if (mode === "writer" && this.config.indexing.autoGc && !options.skipAutoGc) {
      await this.maybeRunAutoGc();
    }

    this.initializationMode = mode;
    this.readerArtifactFingerprint = readerArtifactFingerprint;
  }

  private async initializeStructuralUnlocked(
    mode: Exclude<InitializationMode, "none">,
    recoveredOwners: readonly IndexLockOwner[],
    options: { skipAutoGc?: boolean },
  ): Promise<void> {
    const invertedIndexPath = path.join(this.indexPath, "inverted-index.json");
    const dbPath = path.join(this.indexPath, "codebase.db");
    const readerDbPath = this.readOnlyDatabasePathOverride ?? dbPath;

    this.store = null;
    this.provider = null;
    this.configuredProviderInfo = null;
    this.logger.info("Initializing structural indexer", {
      mode: "structural",
      scope: this.config.scope,
      rerankerEnabled: this.config.reranker?.enabled ?? false,
    });

    if (mode === "writer") {
      await fsPromises.mkdir(this.indexPath, { recursive: true });
      for (const recoveredOwner of recoveredOwners) {
        recoverLeaseArtifacts(this.indexPath, recoveredOwner, []);
      }
      this.invertedIndex = new InvertedIndex(invertedIndexPath);
      try {
        if (existsSync(invertedIndexPath)) {
          JSON.parse(readFileSync(invertedIndexPath, "utf-8"));
        }
        this.invertedIndex.load();
      } catch (error) {
        if (isUnsupportedKeywordIndexVersion(error)) throw error;
        if (existsSync(invertedIndexPath)) {
          const secondaryRoute = this.getRoutedSecondaryCheckout();
          if (secondaryRoute) {
            throw new Error(
              this.getSharedStoreRepairRefusal(secondaryRoute, "structural keyword index", invertedIndexPath, error),
              { cause: error },
            );
          }
        }
        this.structuralKeywordRebuildRequired = existsSync(invertedIndexPath);
        this.logger.warn("Structural keyword index is unreadable; rebuilding it from source files", {
          error: getErrorMessage(error),
        });
        if (existsSync(invertedIndexPath)) await fsPromises.unlink(invertedIndexPath);
        this.invertedIndex = new InvertedIndex(invertedIndexPath);
      }
      this.database = new Database(dbPath);
      const storedGeneration = this.database.getMetadata("index.structuralGeneration");
      const publishedGeneration = this.readStructuralPublishedGeneration();
      const hasStructuralChunks = this.database.getIndexPresence().hasChunks;
      if (
        (!existsSync(invertedIndexPath) || this.invertedIndex.getDocumentCount() === 0)
        && hasStructuralChunks
      ) {
        this.structuralKeywordRebuildRequired = true;
      }
      if (storedGeneration !== publishedGeneration && hasStructuralChunks) {
        this.structuralKeywordRebuildRequired = true;
      }
      if (!this.invertedIndex.hasCurrentTokenizer()) {
        this.structuralKeywordRebuildRequired = true;
      }
      if (this.structuralKeywordRebuildRequired) {
        this.logger.info("Rebuilding structural keyword index from the persisted chunk catalog", {
          chunks: this.database.getChunkCount(),
        });
        this.rebuildStructuralKeywordFromCatalog(this.invertedIndex, this.database);
        this.structuralKeywordRebuildRequired = false;
      }
    } else {
      this.invertedIndex = new InvertedIndex(invertedIndexPath);
      if (existsSync(invertedIndexPath)) {
        try {
          JSON.parse(readFileSync(invertedIndexPath, "utf-8"));
          this.invertedIndex.load();
        } catch (error) {
          this.recordReadIssue("keyword", this.getKeywordReadIssueMessage(), error);
          this.invertedIndex = new InvertedIndex(invertedIndexPath);
        }
      }
      if (existsSync(readerDbPath)) {
        try {
          this.database = Database.openReadOnly(readerDbPath);
        } catch (error) {
          this.recordReadIssue("database", this.getDatabaseReadIssueMessage(), error);
          this.database = Database.createEmptyReadOnly();
        }
      } else {
        this.database = Database.createEmptyReadOnly();
      }
      const storedGeneration = this.database.getMetadata("index.structuralGeneration");
      const publishedGeneration = this.readStructuralPublishedGeneration();
      const hasStructuralChunks = this.database.getIndexPresence().hasChunks;
      if (hasStructuralChunks && (!existsSync(invertedIndexPath) || this.invertedIndex.getDocumentCount() === 0)) {
        this.recordReadIssue(
          "keyword",
          "Structural keyword index is missing or empty for the committed chunk catalog. Run index_codebase to recover it.",
        );
      } else if (storedGeneration !== publishedGeneration && hasStructuralChunks) {
        this.recordReadIssue(
          "keyword",
          "Structural keyword publication does not match the committed chunk catalog. Run index_codebase to recover it.",
        );
      }
    }

    if (isGitRepo(this.materializedProjectRoot)) {
      this.currentBranch = this.branchNameOverride ?? getBranchOrDefault(this.materializedProjectRoot);
      this.baseBranch = getBaseBranch(this.materializedProjectRoot);
    } else {
      this.currentBranch = "default";
      this.baseBranch = "default";
    }
    this.refreshRuntimeArtifactPaths();
    this.loadFileHashCache();
    this.indexCompatibility = { compatible: true };
    if (mode === "writer" && this.config.indexing.autoGc && !options.skipAutoGc) {
      await this.maybeRunAutoGc();
    }
    this.initializationMode = mode;
    this.readerArtifactFingerprint = mode === "reader" ? this.captureReaderArtifactFingerprint() : null;
  }

  private async maybeRunAutoGc(): Promise<void> {
    if (!this.database) return;

    const lastGcTimestamp = this.database.getMetadata("lastGcTimestamp");
    const now = Date.now();
    const intervalMs = this.config.indexing.gcIntervalDays * 24 * 60 * 60 * 1000;

    let shouldRunGc = false;
    if (!lastGcTimestamp) {
      // Never run GC before, run it now
      shouldRunGc = true;
    } else {
      const lastGcTime = parseInt(lastGcTimestamp, 10);
      if (!isNaN(lastGcTime) && now - lastGcTime > intervalMs) {
        shouldRunGc = true;
      }
    }

    if (shouldRunGc) {
      const result = await this.healthCheckUnlocked();
      if (result.warning) {
        this.database.setMetadata(STARTUP_WARNING_METADATA_KEY, result.warning);
      } else {
        this.database.deleteMetadata(STARTUP_WARNING_METADATA_KEY);
      }
      this.database.setMetadata("lastGcTimestamp", now.toString());
    }
  }

  private async maybeRunOrphanGc(): Promise<CorruptedIndexResetResult | null> {
    if (!this.database) return null;

    const counts = this.database.getOrphanGcCounts();
    if (!counts) return null;

    const orphanCount = counts.embeddingCount - counts.chunkCount;
    if (orphanCount > this.config.indexing.gcOrphanThreshold) {
      try {
        this.database.gcOrphanEmbeddings();
        this.database.gcOrphanChunks();
      } catch (error) {
        if (await this.tryResetCorruptedIndex("running automatic orphan garbage collection", error)) {
          return {
            resetCorruptedIndex: true,
            warning: this.getCorruptedIndexWarning(path.join(this.indexPath, "codebase.db")),
          };
        }
        throw error;
      }
      this.database.setMetadata("lastGcTimestamp", Date.now().toString());
    }

    return null;
  }

  private rebuildVectorStoreExcludingChunkIds(
    store: VectorStore,
    database: Database,
    excludedChunkIds: Iterable<string>
  ): void {
    const excludedSet = new Set(excludedChunkIds);
    if (excludedSet.size === 0) {
      return;
    }

    const retainedEntries = store
      .getAllMetadata()
      .filter(({ key }) => !excludedSet.has(key));

    let rebuiltCount = 0;
    let skippedCount = 0;

    try {
      // Only the in-memory store is emptied: the published vector index stays
      // current until the save below replaces it with one rename.
      store.reset();

      for (const { key, metadata } of retainedEntries) {
        const chunk = database.getChunk(key);
        if (!chunk) {
          skippedCount += 1;
          continue;
        }

        const embeddingBuffer = database.getEmbedding(chunk.contentHash);
        if (!embeddingBuffer) {
          skippedCount += 1;
          continue;
        }

        const vector = bufferToFloat32Array(embeddingBuffer);
        store.add(key, Array.from(vector), metadata);
        rebuiltCount += 1;
      }

      store.save();

      this.logger.gc("info", "Rebuilt vector store to avoid native remove", {
        excludedChunks: excludedSet.size,
        rebuiltChunks: rebuiltCount,
        skippedChunks: skippedCount,
      });
    } catch (error) {
      // The failed rebuild published nothing; go back to what is on disk.
      store.load();
      throw error;
    }
  }

  private getCorruptedIndexWarning(dbPath: string): string {
    if (this.config.scope === "global") {
      return `Detected a corrupted shared global SQLite index at ${dbPath}. Automatic repair is disabled for global scope because it may delete other projects' index data. Remove or repair the shared index manually, then rerun index_codebase with force=true.`;
    }

    return `Detected a corrupted local SQLite index at ${dbPath} and reset the local index. Run index_codebase to rebuild search data.`;
  }

  private async removeProjectRuntimeStateArtifacts(): Promise<void> {
    if (!existsSync(this.indexPath)) return;

    const names = await fsPromises.readdir(this.indexPath);
    const runtimeStatePattern = /^(?:file-hashes|file-dependencies|failed-batches)(?:\.[a-f0-9]{16})?\.json$/;
    await Promise.all(
      names
        .filter((name) => runtimeStatePattern.test(name))
        .map((name) => fsPromises.rm(path.join(this.indexPath, name), { force: true })),
    );
  }

  private async resetLocalIndexArtifacts(): Promise<void> {
    this.store = null;
    this.invertedIndex = null;
    this.database?.close();
    this.database = null;
    this.indexCompatibility = null;
    this.initializationMode = "none";
    this.readIssues = [];
    this.readerArtifactFingerprint = null;
    this.writerArtifactFingerprint = null;
    this.readerArtifactRetryAfter.clear();
    this.fileHashCache.clear();

    const resetPaths = [
      path.join(this.indexPath, "codebase.db"),
      path.join(this.indexPath, "codebase.db-shm"),
      path.join(this.indexPath, "codebase.db-wal"),
      path.join(this.indexPath, "vectors.usearch"),
      path.join(this.indexPath, "inverted-index.json"),
    ];

    const storePath = path.join(this.indexPath, "vectors");
    if (this.config.indexing.mode !== "structural" && this.configuredProviderInfo) {
      // The vector index is emptied by publishing an empty generation, before anything else is
      // removed: a reset that fails or stops here has changed nothing, and the publication it
      // replaces stays on disk as the previous one.
      new VectorStore(storePath, this.configuredProviderInfo.modelInfo.dimensions).save();
    } else {
      // No vector index is read here. What an earlier mode left goes in the order the store
      // removes a publication, which never leaves half of one.
      new VectorStore(storePath, 1).clear();
    }
    clearVectorIntegrityFailure(storePath);
    await Promise.all(resetPaths.map((targetPath) => fsPromises.rm(targetPath, { recursive: true, force: true })));
    await this.removeProjectRuntimeStateArtifacts();
    await fsPromises.mkdir(this.indexPath, { recursive: true });
  }

  private async tryResetCorruptedIndex(stage: string, error: unknown): Promise<boolean> {
    if (!isSqliteCorruptionError(error)) {
      return false;
    }

    const dbPath = path.join(this.indexPath, "codebase.db");
    const warning = this.getCorruptedIndexWarning(dbPath);
    const errorMessage = getErrorMessage(error);

    if (this.config.scope === "global") {
      this.logger.error("Detected corrupted shared global index database", {
        stage,
        dbPath,
        error: errorMessage,
      });
      throw new Error(`${warning} Original SQLite error: ${errorMessage}`);
    }

    const secondaryRoute = this.getRoutedSecondaryCheckout();
    if (secondaryRoute) {
      this.logger.error("Detected corrupted shared repository index database on a secondary checkout", {
        stage,
        dbPath,
        error: errorMessage,
      });
      throw new Error(
        this.getSharedStoreRepairRefusal(secondaryRoute, "SQLite database", dbPath, error),
        { cause: error },
      );
    }

    this.logger.warn("Detected corrupted local index database, resetting local index", {
      stage,
      dbPath,
      error: errorMessage,
    });

    await this.resetLocalIndexArtifacts();
    return true;
  }

  private migrateFromLegacyIndex(): void {
    if (!this.store || !this.database) return;

    const allMetadata = this.store.getAllMetadata();
    const chunkIds: string[] = [];
    const chunkDataBatch: ChunkData[] = [];

    for (const { key, metadata } of allMetadata) {
      const chunkData: ChunkData = {
        chunkId: key,
        contentHash: metadata.hash,
        filePath: metadata.filePath,
        startLine: metadata.startLine,
        endLine: metadata.endLine,
        nodeType: metadata.chunkType,
        name: metadata.name,
        language: metadata.language,
        documentKind: metadata.documentLocation?.kind,
        pageStart: metadata.documentLocation?.pageStart,
        pageEnd: metadata.documentLocation?.pageEnd,
        sourceText: metadata.sourceText,
      };
      chunkDataBatch.push(chunkData);
      chunkIds.push(key);
    }

    if (chunkDataBatch.length > 0) {
      this.database.upsertChunksBatch(chunkDataBatch);
    }
    this.database.addChunksToBranchBatch(this.getBranchCatalogKey(), chunkIds);
  }

  private getExpectedPathStorageVersion(): string {
    return this.config.scope === "project"
      ? PROJECT_PATH_STORAGE_VERSION
      : GLOBAL_PATH_STORAGE_VERSION;
  }

  private hasStoredIndexData(): boolean {
    if ((this.store?.count() ?? 0) > 0 || this.fileHashCache.size > 0) return true;
    const presence = this.database?.getIndexPresence();
    return (presence?.hasChunks ?? false) || (presence?.hasSymbols ?? false);
  }

  private loadIndexMetadata(): IndexMetadata | null {
    if (!this.database) return null;

    const version = this.database.getMetadata("index.version");
    if (!version) return null;

    return {
      indexVersion: version,
      pathStorageVersion: this.database.getMetadata("index.pathStorageVersion") ?? GLOBAL_PATH_STORAGE_VERSION,
      embeddingProvider: this.database.getMetadata("index.embeddingProvider") ?? "",
      embeddingModel: this.database.getMetadata("index.embeddingModel") ?? "",
      embeddingDimensions: parseInt(this.database.getMetadata("index.embeddingDimensions") ?? "0", 10),
      embeddingStrategyVersion: this.loadStoredEmbeddingStrategyVersion() ?? EMBEDDING_STRATEGY_VERSION,
      createdAt: this.database.getMetadata("index.createdAt") ?? "",
      updatedAt: this.database.getMetadata("index.updatedAt") ?? "",
    };
  }

  private saveIndexMetadata(provider: ConfiguredProviderInfo): void {
    if (!this.database) return;

    const now = new Date().toISOString();
    const existingCreatedAt = this.database.getMetadata("index.createdAt");
    const completeProjectEmbeddingStrategyReset = !this.hasProjectForceReembedPending();

    this.database.setMetadata("index.version", INDEX_METADATA_VERSION);
    this.database.setMetadata("index.pathStorageVersion", this.getExpectedPathStorageVersion());
    this.database.setMetadata("index.embeddingProvider", provider.provider);
    this.database.setMetadata("index.embeddingModel", provider.modelInfo.model);
    this.database.setMetadata("index.embeddingDimensions", provider.modelInfo.dimensions.toString());
    this.database.setMetadata(this.getCallGraphResolutionMetadataKey(), CALL_GRAPH_RESOLUTION_VERSION);
    if (this.localModuleResolutionConfigHash !== null) {
      this.database.setMetadata(
        this.getLocalModuleResolutionConfigMetadataKey(),
        this.localModuleResolutionConfigHash,
      );
    }
    this.saveScipTypeScriptMetadata();
    if (this.config.scope === "global") {
      if (completeProjectEmbeddingStrategyReset) {
        this.database.setMetadata(this.getProjectEmbeddingStrategyMetadataKey(), EMBEDDING_STRATEGY_VERSION);
      }
      this.database.setMetadata(this.getLegacyMigrationMetadataKey(), "done");
      if (completeProjectEmbeddingStrategyReset) {
        this.database.deleteMetadata(this.getProjectForceReembedMetadataKey());
      }
    } else {
      this.database.setMetadata("index.embeddingStrategyVersion", EMBEDDING_STRATEGY_VERSION);
    }
    this.database.setMetadata("index.updatedAt", now);

    if (!existingCreatedAt) {
      this.database.setMetadata("index.createdAt", now);
    }
  }

  private saveStructuralIndexMetadata(): void {
    if (!this.database) return;
    const now = new Date().toISOString();
    const existingCreatedAt = this.database.getMetadata("index.createdAt");
    this.database.setMetadata("index.version", INDEX_METADATA_VERSION);
    this.database.setMetadata("index.pathStorageVersion", this.getExpectedPathStorageVersion());
    this.database.setMetadata(this.getCallGraphResolutionMetadataKey(), CALL_GRAPH_RESOLUTION_VERSION);
    if (this.localModuleResolutionConfigHash !== null) {
      this.database.setMetadata(
        this.getLocalModuleResolutionConfigMetadataKey(),
        this.localModuleResolutionConfigHash,
      );
    }
    this.saveScipTypeScriptMetadata();
    this.database.setMetadata("index.updatedAt", now);
    if (!existingCreatedAt) this.database.setMetadata("index.createdAt", now);
  }

  private saveScipTypeScriptMetadata(): void {
    if (!this.database || this.scipTypeScriptState === null) return;
    this.database.setMetadata(
      this.getScipTypeScriptStateMetadataKey(),
      JSON.stringify({
        adapterVersion: this.scipTypeScriptState.adapterVersion,
        stateFingerprint: this.scipTypeScriptState.fingerprint,
        outcome: this.scipTypeScriptState.outcome,
        freshness: this.scipTypeScriptState.freshness,
        indexPath: this.scipTypeScriptState.indexPath ?? null,
        indexSha256: this.scipTypeScriptState.indexSha256 ?? null,
        indexSize: this.scipTypeScriptState.indexSize ?? null,
        indexMtimeMs: this.scipTypeScriptState.indexMtimeMs ?? null,
        generatorName: this.scipTypeScriptState.generatorName ?? null,
        generatorVersion: this.scipTypeScriptState.generatorVersion ?? null,
        matchedEdges: this.scipTypeScriptState.matchedEdges,
        unmatchedOccurrences: this.scipTypeScriptState.unmatchedOccurrences,
        ambiguousDefinitions: this.scipTypeScriptState.ambiguousDefinitions,
        disagreements: this.scipTypeScriptState.disagreements,
      }),
    );
  }

  private validateIndexCompatibility(provider: ConfiguredProviderInfo): IndexCompatibility {
    const storedMetadata = this.loadIndexMetadata();

    const storedPathStorageVersion = this.database?.getMetadata("index.pathStorageVersion")
      ?? GLOBAL_PATH_STORAGE_VERSION;
    const expectedPathStorageVersion = this.getExpectedPathStorageVersion();
    if (this.hasStoredIndexData() && storedPathStorageVersion !== expectedPathStorageVersion) {
      return {
        compatible: false,
        code: IncompatibilityCode.PATH_STORAGE_MISMATCH,
        reason: `Path storage format mismatch: index uses v${storedPathStorageVersion} checkout-absolute paths, but this project requires portable v${expectedPathStorageVersion} paths. Run index_codebase with force=true to rebuild the shared project index once.`,
        storedMetadata: storedMetadata ?? undefined,
      };
    }

    if (!storedMetadata) {
      return { compatible: true };
    }

    const currentProvider = provider.provider;
    const currentModel = provider.modelInfo.model;
    const currentDimensions = provider.modelInfo.dimensions;

    if (storedMetadata.embeddingDimensions !== currentDimensions) {
      return {
        compatible: false,
        code: IncompatibilityCode.DIMENSION_MISMATCH,
        reason: `Dimension mismatch: index has ${storedMetadata.embeddingDimensions}D vectors (${storedMetadata.embeddingProvider}/${storedMetadata.embeddingModel}), but current provider uses ${currentDimensions}D (${currentProvider}/${currentModel}). Run index_codebase with force=true to rebuild.`,
        storedMetadata,
      };
    }

    if (storedMetadata.embeddingModel !== currentModel) {
      return {
        compatible: false,
        code: IncompatibilityCode.MODEL_MISMATCH,
        reason: `Model mismatch: index was built with "${storedMetadata.embeddingModel}", but current model is "${currentModel}". Embeddings are incompatible. Run index_codebase with force=true to rebuild.`,
        storedMetadata,
      };
    }

    if (storedMetadata.embeddingStrategyVersion !== EMBEDDING_STRATEGY_VERSION) {
      return {
        compatible: false,
        code: IncompatibilityCode.EMBEDDING_STRATEGY_MISMATCH,
        reason: `Embedding strategy mismatch: index was built with embedding strategy v${storedMetadata.embeddingStrategyVersion}, but the current code requires v${EMBEDDING_STRATEGY_VERSION}. Run index_codebase with force=true to rebuild cached embeddings.`,
        storedMetadata,
      };
    }

    if (storedMetadata.embeddingProvider !== currentProvider) {
      this.logger.warn("Provider changed", {
        storedProvider: storedMetadata.embeddingProvider,
        currentProvider,
      });
    }

    return {
      compatible: true,
      storedMetadata,
    };
  }

  checkCompatibility(): IndexCompatibility {
    if (!this.indexCompatibility) {
      if (!this.configuredProviderInfo) {
        throw new Error('No embedding provider info, you must initialize the indexer first.');
      }

      this.indexCompatibility = this.validateIndexCompatibility(this.configuredProviderInfo);
    }
    return this.indexCompatibility;
  }

  private async ensureInitialized(): Promise<LoadedIndexState & {
    readIssues: readonly IndexReadIssue[];
    compatibility: IndexCompatibility;
  }> {
    this.refreshBranchInfo();
    let initializedReader = false;
    while (true) {
      if (this.initializationPromise) {
        await this.initializationPromise;
      }
      if (!this.isInitializedFor("reader")) {
        await this.initialize();
        initializedReader = true;
        continue;
      }
      if (
        this.initializationMode === "writer" &&
        !this.activeIndexLease &&
        !initializedReader
      ) {
        if (!this.refreshInactiveWriterArtifacts()) {
          this.resetLoadedIndexState(true);
          await this.initialize();
          initializedReader = true;
          continue;
        }
      }
      if (
        this.initializationMode === "reader" &&
        !initializedReader
      ) {
        this.refreshReaderArtifacts();
      }
      const state = this.requireLoadedIndexState();
      return {
        ...state,
        readIssues: [...this.readIssues],
        compatibility: this.indexCompatibility ?? (state.configuredProviderInfo
          ? this.validateIndexCompatibility(state.configuredProviderInfo)
          : { compatible: true }),
      };
    }
  }

  private async ensureInitializedUnlocked(recoveredOwners: readonly IndexLockOwner[] = []): Promise<LoadedIndexState> {
    this.requireActiveLease();

    if (this.initializationPromise) {
      await this.initializationPromise;
    }

    let needsWriterInitialization = recoveredOwners.length > 0 || !this.isInitializedFor("writer");
    if (!needsWriterInitialization && this.config.indexing.mode === "structural") {
      try {
        this.requireLoadedIndexState().invertedIndex.validateSnapshotVersion();
        needsWriterInitialization = this.readIssues.some((issue) => issue.component === "keyword");
      } catch (error) {
        if (isUnsupportedKeywordIndexVersion(error)) throw error;
        needsWriterInitialization = true;
      }
    }
    if (needsWriterInitialization) {
      const retireReaderDatabase = this.initializationMode === "reader";
      this.resetLoadedIndexState(retireReaderDatabase);
      await this.initializeOnce("writer", recoveredOwners, { skipAutoGc: true });
    } else {
      this.refreshLoadedIndexState();
    }
    if (this.config.indexing.autoGc) {
      await this.maybeRunAutoGc();
    }
    return this.requireLoadedIndexState();
  }

  private requireReadableComponents(
    readIssues: readonly IndexReadIssue[],
    ...components: IndexReadIssue["component"][]
  ): void {
    const componentSet = new Set(components);
    const issues = readIssues.filter((issue) => issue.blocking && componentSet.has(issue.component));
    if (issues.length > 0) {
      const message = issues.map((issue) => issue.message).join(" ");
      const integrity = issues.find((issue) => issue.integrity)?.integrity;
      throw integrity ? new IndexIntegrityError(message, integrity) : new Error(message);
    }
  }

  private requireLoadedIndexState(): LoadedIndexState {
    const requiresEmbeddings = this.config.indexing.mode === "hybrid";
    if (
      !this.invertedIndex || !this.database ||
      (requiresEmbeddings && (!this.store || !this.provider || !this.configuredProviderInfo))
    ) {
      throw new Error("Index state is not initialized");
    }
    if (this.config.indexing.mode === "structural") {
      return {
        mode: "structural",
        store: null,
        provider: null,
        configuredProviderInfo: null,
        invertedIndex: this.invertedIndex,
        database: this.database,
      };
    }
    return {
      mode: "hybrid",
      store: this.store!,
      provider: this.provider!,
      configuredProviderInfo: this.configuredProviderInfo!,
      invertedIndex: this.invertedIndex,
      database: this.database,
    };
  }

  async estimateCost(options: IndexOperationOptions = {}): Promise<CostEstimate> {
    throwIfOperationAborted(options.signal);
    const { configuredProviderInfo } = await this.ensureInitialized();

    const includePatterns = [...this.config.include, ...this.config.additionalInclude];
    const { files } = await collectFiles(
      this.materializedProjectRoot,
      includePatterns,
      this.config.exclude,
      this.config.indexing.maxFileSize,
      this.getMaterializedKnowledgeBases(),
      {
        maxDepth: this.config.indexing.maxDepth,
        maxFilesPerDirectory: this.config.indexing.maxFilesPerDirectory,
        includeExcluded: this.config.indexing.includeExcluded,
        protectedPaths: [
          this.indexPathOverride ?? resolveProjectIndexPath(this.projectRoot, this.config.scope, this.host),
          this.indexPath,
        ],
        signal: options.signal,
        heartbeat: options.heartbeat,
      },
      this.config.indexing.includeIgnored ?? [],
    );

    return createCostEstimate(files, requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
  }

  // Dry-run counterpart to index()/forceIndex(): parse the real file set and sum
  // estimateTokens over the embedding text of every indexable chunk, without
  // calling the embedding provider or writing to the index. Read-only and
  // lock-free (mirrors estimateCost). The token sum is the exact value "Tokens
  // used" climbs to for a force index (cache bypassed); for an incremental it is
  // an upper bound because cached chunks are counted here but not re-embedded.
  // Used by index_codebase(dryRun:true) to give a stable, monotonic progress
  // denominator that matches the live "Tokens used" basis.
  async dryRunCost(options: IndexOperationOptions = {}): Promise<DryRunEstimate> {
    throwIfOperationAborted(options.signal);
    const { configuredProviderInfo } = await this.ensureInitialized();
    const maxChunkTokens = getSafeEmbeddingChunkTokenLimit(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
    const includePatterns = [...this.config.include, ...this.config.additionalInclude];
    const { files } = await collectFiles(
      this.materializedProjectRoot,
      includePatterns,
      this.config.exclude,
      this.config.indexing.maxFileSize,
      this.getMaterializedKnowledgeBases(),
      {
        maxDepth: this.config.indexing.maxDepth,
        maxFilesPerDirectory: this.config.indexing.maxFilesPerDirectory,
        includeExcluded: this.config.indexing.includeExcluded,
        protectedPaths: [
          this.indexPathOverride ?? resolveProjectIndexPath(this.projectRoot, this.config.scope, this.host),
          this.indexPath,
        ],
        signal: options.signal,
        heartbeat: options.heartbeat,
      },
      this.config.indexing.includeIgnored ?? [],
    );

    let filesCount = 0;
    let chunksCount = 0;
    let tokensToEmbed = 0;
    // Parse in the same ordered batches as index() (fileBatchLimits) so the
    // memory profile matches a real run. For each file: read, parse, apply the
    // same fallback-to-text + maxChunksPerFile cap + selectIndexableChunks path,
    // then sum estimateTokens over the embedding text (createEmbeddingTexts)
    // — the identical basis the provider reports as "Tokens used".
    for (const batch of iterateOrderedFileBatches(files, (f) => f.size, this.fileBatchLimits)) {
      throwIfOperationAborted(options.signal);
      const loadedEntries = await Promise.all(batch.map(async (f) => {
        try {
          const storedPath = this.toStoredFilePath(f.path);
          const bytes = await fsPromises.readFile(f.path);
          return { path: storedPath, bytes };
        } catch (error) {
          if (isOperationInterruption(error)) throw error;
          // Unreadable file: index() records a parse failure and skips it.
          return null;
        }
      }));
      const readable = loadedEntries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      const sourceEntries = readable.filter((entry) => path.extname(entry.path).toLowerCase() !== ".pdf");
      const preparedSources = await prepareDocuments(
        sourceEntries,
        this.config.indexing.linesPerChunk,
        options.signal,
        this.config.indexing.maxChunksPerFile,
      );
      const sourceContentByPath = new Map(sourceEntries.map((entry) => [entry.path, Buffer.from(entry.bytes).toString("utf-8")]));
      const preparedPdfs = (await Promise.all(readable
        .filter((entry) => path.extname(entry.path).toLowerCase() === ".pdf")
        .map(async (entry) => {
          try {
            return await prepareDocument(
              entry.path,
              entry.bytes,
              this.config.indexing.linesPerChunk,
              options.signal,
              this.config.indexing.maxChunksPerFile,
            );
          } catch (error) {
            if (isOperationInterruption(error)) throw error;
            return null;
          }
        }))).filter((document): document is NonNullable<typeof document> => document !== null);
      const preparedFiles = [...preparedSources, ...preparedPdfs];
      filesCount += preparedFiles.length;
      for (const parsed of preparedFiles) {
        let chunksToProcess = parsed.chunks;
        if (
          parsed.kind === "source" &&
          this.config.indexing.fallbackToTextOnMaxChunks &&
          !isMarkupFilePath(parsed.path) &&
          chunksToProcess.length > this.config.indexing.maxChunksPerFile
        ) {
          chunksToProcess = parseFileAsText(
            parsed.path,
            sourceContentByPath.get(parsed.path) ?? "",
            this.config.indexing.linesPerChunk,
          );
        }
        chunksToProcess = selectIndexableChunks(
          chunksToProcess,
          this.config.indexing.maxChunksPerFile,
          this.config.indexing.semanticOnly,
        );
        for (const chunk of chunksToProcess) {
          const texts = createEmbeddingTexts(chunk, parsed.path, maxChunkTokens);
          // Count one per source chunk (matches stats.indexedChunks); a chunk may
          // split into multiple embedding texts, which are summed into tokensToEmbed.
          chunksCount += 1;
          for (const text of texts) {
            tokensToEmbed += estimateTokens(text);
          }
        }
      }
    }

    return { filesCount, chunksCount, tokensToEmbed };
  }

  async index(onProgress?: ProgressCallback, options: IndexOperationOptions = {}): Promise<IndexStats> {
    throwIfOperationAborted(options.signal);
    return this.withIndexMutationLease("index", async (recoveredOwners) => {
      throwIfOperationAborted(options.signal);
      return this.indexUnlocked(
        onProgress,
        recoveredOwners,
        false,
        options.signal,
        options.setPhase,
        options.heartbeat,
        options.onProviderError,
      );
    }, options.signal);
  }

  private getLocalModuleResolutionState(files: readonly { path: string }[]): LocalModuleResolutionState {
    const loadedFileTexts = new Map<string, string | undefined>();
    const loadFileText = (configPath: string): string | undefined => {
      if (loadedFileTexts.has(configPath)) return loadedFileTexts.get(configPath);
      let text: string | undefined;
      try {
        text = readFileSync(path.join(this.materializedProjectRoot, ...configPath.split("/")), "utf-8");
      } catch {
        text = undefined;
      }
      loadedFileTexts.set(configPath, text);
      return text;
    };
    const pathAliasCache = new TsConfigPathAliasCache(loadFileText);
    const importerPaths = files.flatMap((file) => {
      if (!isPathWithinRoot(file.path, this.materializedProjectRoot)) return [];
      const relativePath = path.relative(this.materializedProjectRoot, file.path).split(path.sep).join("/");
      return isJavaScriptFamilyFilePath(relativePath) ? [relativePath] : [];
    });
    const workspaceManifestPaths = getLocalWorkspacePackageManifestPaths(importerPaths, loadFileText);
    const workspacePackages = getLocalWorkspacePackages(importerPaths, loadFileText);
    const tsconfig = pathAliasCache.getConfigState(importerPaths);
    // Kept only to recognize an index written before resolver inputs were digested:
    // identical raw text proves nothing changed, so such an index is adopted as it is.
    const rawTextConfigHash = (): string => hashContent(JSON.stringify({
      tsconfig,
      packageManifests: workspaceManifestPaths.map((manifestPath) => [
        manifestPath,
        loadFileText(manifestPath) ?? null,
      ] as const),
    }));
    // The snapshot above must precede this: it reads configs no importer resolves through.
    const resolutionConfig = computeResolutionConfigState({
      importerPaths,
      loadFileText,
      pathAliasCache,
      workspacePackages,
      hash: hashContent,
      packageManifestMaxBytes: PACKAGE_MANIFEST_MAX_BYTES,
    });

    return {
      configHash: resolutionConfig.configHash,
      rawTextConfigHash,
      resolutionConfig,
      pathAliasCache,
      workspacePackages,
    };
  }

  /** Whether the index was last resolved under the resolver inputs now on disk. */
  private isStoredResolutionConfigCurrent(storedHash: string | null, state: LocalModuleResolutionState): boolean {
    if (storedHash === null) return false;
    if (storedHash === state.configHash) return true;
    return isRawTextResolutionConfigHash(storedHash) && storedHash === state.rawTextConfigHash();
  }

  async indexBranchIfMissing(
    branch: string,
    commit: string,
    onProgress?: ProgressCallback,
    options: IndexOperationOptions = {},
  ): Promise<BranchIndexResult> {
    throwIfOperationAborted(options.signal);
    if (!isFullGitCommit(commit)) {
      throw new Error(`Branch commit is invalid: ${JSON.stringify(commit)}`);
    }
    const normalizedCommit = commit.toLowerCase();
    if (this.expectedCommitOverride && normalizedCommit !== this.expectedCommitOverride) {
      throw new Error(
        `Prepared branch commit ${normalizedCommit} does not match authoritative commit ${this.expectedCommitOverride}.`,
      );
    }
    if (branch !== this.currentBranch && this.initializationMode !== "none") {
      throw new Error(
        `Prepared Indexer branch mismatch: expected ${JSON.stringify(branch)}, got ${JSON.stringify(this.currentBranch)}.`,
      );
    }

    return this.withIndexMutationLease("index", async (recoveredOwners) => {
      throwIfOperationAborted(options.signal);
      const { database } = await this.ensureInitializedUnlocked(recoveredOwners);
      throwIfOperationAborted(options.signal);
      if (branch !== this.currentBranch) {
        throw new Error(
          `Prepared Indexer branch mismatch: expected ${JSON.stringify(branch)}, got ${JSON.stringify(this.currentBranch)}.`,
        );
      }
      const branchKey = this.getBranchCatalogKey();
      const alreadyIndexed = database.getBranchChunkIds(branchKey).length > 0
        && database.getBranchSymbolIds(branchKey).length > 0;
      const migrationsCurrent = this.areBranchMigrationVersionsCurrent(database);
      if (alreadyIndexed && migrationsCurrent && this.getStoredBranchCommit(database) === normalizedCommit) {
        return { prepared: false };
      }

      const stats = await this.indexUnlocked(
        onProgress,
        [],
        true,
        options.signal,
        options.setPhase,
        options.heartbeat,
        options.onProviderError,
      );
      return { prepared: true, stats };
    }, options.signal);
  }

  private async indexUnlocked(
    onProgress?: ProgressCallback,
    recoveredOwners: readonly IndexLockOwner[] = [],
    stateReady = false,
    signal?: AbortSignal,
    setPhase?: (phase: string) => void | Promise<void>,
    heartbeat?: () => void | Promise<void>,
    onProviderError?: (error: ProviderRequestError) => void,
  ): Promise<IndexStats> {
    throwIfOperationAborted(signal);
    const { store, provider, invertedIndex, database, configuredProviderInfo } = stateReady
      ? this.requireLoadedIndexState()
      : await this.ensureInitializedUnlocked(recoveredOwners);
    const isStructural = this.config.indexing.mode === "structural";
    const structuralGeneration = isStructural
      ? hashContent(`${Date.now()}:${Math.random()}:${this.getBranchCatalogKey()}`)
      : null;
    throwIfOperationAborted(signal);
    const materializedCommit = isGitRepo(this.materializedProjectRoot)
      ? await resolveLocalGitCommit(this.materializedProjectRoot, "HEAD", signal)
      : null;
    if (this.expectedCommitOverride && materializedCommit !== this.expectedCommitOverride) {
      throw new Error(
        `Materialized repository HEAD ${materializedCommit ?? "did not resolve"}; expected ${this.expectedCommitOverride}.`,
      );
    }
    const indexedCommit = this.expectedCommitOverride ?? materializedCommit;
    const scopedRoots = this.config.scope === "global" ? this.getScopedRoots() : null;
    const branchCatalogKey = this.getBranchCatalogKey();
    const seedOutcome = await this.seedNewBranchFromAncestor(database, branchCatalogKey, indexedCommit, isStructural, signal);
    const previousBranchChunkIds = database.getBranchChunkIds(branchCatalogKey);
    const previousBranchChunkIdSet = new Set(previousBranchChunkIds);
    const previousBranchSymbolIds = database.getBranchSymbolIds(branchCatalogKey);
    const previousBranchSymbolIdSet = new Set(previousBranchSymbolIds);
    const restrictExistingChunksToBranch = this.branchNameOverride !== undefined
      || previousBranchChunkIds.length > 0
      || database.getAllBranches().length > 0;
    const forceScopedReembed = !isStructural && scopedRoots !== null && database.getMetadata(this.getProjectForceReembedMetadataKey()) === "true";
    const failedForcedChunkIds = new Set<string>();

    if (!isStructural && !this.indexCompatibility?.compatible) {
      throw new Error(
        `${this.indexCompatibility?.reason} ` +
        `Run index_codebase with force=true to rebuild the index.`,
      );
    }

    this.logger.recordIndexingStart();
    this.logger.info("Starting indexing", { projectRoot: this.projectRoot });

    const startTime = Date.now();
    const stats: IndexStats = {
      mode: this.config.indexing.mode,
      totalFiles: 0,
      totalChunks: 0,
      indexedChunks: 0,
      failedChunks: 0,
      tokensUsed: 0,
      durationMs: 0,
      existingChunks: 0,
      removedChunks: 0,
      skippedFiles: [],
      parseFailures: [],
      ...seedOutcome,
    };

    onProgress?.({
      phase: "scanning",
      filesProcessed: 0,
      totalFiles: 0,
      chunksProcessed: 0,
      totalChunks: 0,
    });

    this.loadFileHashCache();
    const rebuildStructuralKeyword = isStructural && this.structuralKeywordRebuildRequired;
    // A run can adopt existing chunks that are not yet in this catalog (a new
    // branch, knowledge-base files shared with other branches), so every legacy
    // chunk it meets is retokenized, not only the catalog's own.
    let legacyKeywordChunkIds: ReadonlySet<string> | undefined;
    let upgradeKeywordTokenizer = false;
    if (!invertedIndex.hasCurrentTokenizer()) {
      const legacyChunkIds = new Set(invertedIndex.outdatedTokenizerChunkIds());
      legacyKeywordChunkIds = legacyChunkIds;
      upgradeKeywordTokenizer = this.getBranchCatalogKeys().some((key) =>
        database.getBranchChunkIds(key).some((chunkId) => legacyChunkIds.has(chunkId))
      );
    }
    let keywordTokenizerUpdated = false;

    const javaScriptParserMetadataKey = this.getJavaScriptParserVersionMetadataKey();
    const reparseCachedJavaScriptFiles = database.getMetadata(javaScriptParserMetadataKey) !== JAVASCRIPT_PARSER_VERSION;

    const swiftParserMetadataKey = this.getSwiftParserVersionMetadataKey();
    const reparseCachedSwiftFiles = database.getMetadata(swiftParserMetadataKey) !== SWIFT_PARSER_VERSION;
    const metalParserMetadataKey = this.getMetalParserVersionMetadataKey();
    const reparseCachedMetalFiles = database.getMetadata(metalParserMetadataKey) !== METAL_PARSER_VERSION;
    const markupParserMetadataKey = this.getMarkupParserVersionMetadataKey();
    const reparseCachedMarkupFiles = database.getMetadata(markupParserMetadataKey) !== MARKUP_PARSER_VERSION;
    const kotlinParserMetadataKey = this.getKotlinParserVersionMetadataKey();
    const reparseCachedKotlinFiles = database.getMetadata(kotlinParserMetadataKey) !== KOTLIN_PARSER_VERSION;
    const rubyParserMetadataKey = this.getRubyParserVersionMetadataKey();
    const reparseCachedRubyFiles = database.getMetadata(rubyParserMetadataKey) !== RUBY_PARSER_VERSION;
    const symbolExtractorMetadataKey = this.getSymbolExtractorVersionMetadataKey();
    const refreshCachedSymbols = database.getMetadata(symbolExtractorMetadataKey) !== SYMBOL_EXTRACTOR_VERSION;
    if (
      reparseCachedSwiftFiles &&
      Array.from(this.fileHashCache.keys()).some((filePath) => path.extname(filePath).toLowerCase() === ".swift")
    ) {
      this.logger.info("Reindexing cached Swift files for parser support");
    }
    if (
      reparseCachedMetalFiles &&
      Array.from(this.fileHashCache.keys()).some((filePath) => path.extname(filePath).toLowerCase() === ".metal")
    ) {
      this.logger.info("Reindexing cached Metal files for parser support");
    }
    if (
      reparseCachedMarkupFiles &&
      Array.from(this.fileHashCache.keys()).some(isMarkupFilePath)
    ) {
      this.logger.info("Reindexing cached XML and SVG files for semantic markup support");
    }

    const includePatterns = [...this.config.include, ...this.config.additionalInclude];
    const { files, skipped } = await collectFiles(
      this.materializedProjectRoot,
      includePatterns,
      this.config.exclude,
      this.config.indexing.maxFileSize,
      this.getMaterializedKnowledgeBases(),
      {
        maxDepth: this.config.indexing.maxDepth,
        maxFilesPerDirectory: this.config.indexing.maxFilesPerDirectory,
        includeExcluded: this.config.indexing.includeExcluded,
        protectedPaths: [
          this.indexPathOverride ?? resolveProjectIndexPath(this.projectRoot, this.config.scope, this.host),
          this.indexPath,
        ],
        signal,
        heartbeat,
      },
      this.config.indexing.includeIgnored ?? [],
    );
    throwIfOperationAborted(signal);

    stats.totalFiles = files.length;
    stats.skippedFiles = skipped.map((entry) => ({
      ...entry,
      path: this.toCanonicalFilePath(entry.path),
    }));

    this.logger.recordFilesScanned(files.length);
    this.logger.cache("debug", "Scanning files for changes", {
      totalFiles: files.length,
      skippedFiles: skipped.length,
    });

    const localModuleResolutionState = this.getLocalModuleResolutionState(files);
    this.localModuleResolutionConfigHash = localModuleResolutionState.configHash;
    const scipConfig = this.config.indexing.scipTypeScript;
    this.scipTypeScriptState = await prepareScipTypeScriptEnrichment({
      ...scipConfig,
      materializedProjectRoot: this.materializedProjectRoot,
      relevantFiles: files,
      signal,
    });
    const storedScipState = database.getMetadata(this.getScipTypeScriptStateMetadataKey());
    const storedScipFingerprint = this.getStoredScipTypeScriptFingerprint(database);
    const currentScipState = this.scipTypeScriptState.fingerprint;
    const scipStateChanged = (scipConfig.enabled || storedScipState !== null)
      && storedScipFingerprint !== currentScipState;
    if (this.scipTypeScriptState.outcome !== "disabled" && this.scipTypeScriptState.outcome !== "ready") {
      this.logger.warn("SCIP TypeScript enrichment unavailable; using ordinary call graph", {
        outcome: this.scipTypeScriptState.outcome,
        message: this.scipTypeScriptState.message,
      });
    }

    const changedFileDescriptors: ChangedFileDescriptor[] = [];
    const changedFilePathSet = new Set<string>();
    const allFileDescriptors = new Map<string, ChangedFileDescriptor>();
    const unchangedFilePaths = new Set<string>();
    const currentFileHashes = new Map<string, string>();
    const currentStoredFilePaths = new Set(files.map((file) => this.toStoredFilePath(file.path)));
    // A pre-branch-overlay writer may have rewritten shared call-edge targets
    // this branch relies on; re-resolve the callers' files branch-scoped.
    const staleCallEdgeFilePaths = new Map<string, string>();
    for (const filePath of database.getStaleCallEdgeFilePaths(branchCatalogKey)) {
      staleCallEdgeFilePaths.set(this.toStoredFilePath(filePath), filePath);
    }
    const needsCallGraphResolutionMigration =
      database.getMetadata(this.getCallGraphResolutionMetadataKey()) !== CALL_GRAPH_RESOLUTION_VERSION;
    const storedResolutionConfigHash = database.getMetadata(this.getLocalModuleResolutionConfigMetadataKey());
    const resolutionConfigChanged =
      !this.isStoredResolutionConfigCurrent(storedResolutionConfigHash, localModuleResolutionState);
    // Unchanged JS/Python files keep their edges unless a module they resolved
    // through changed, appeared, or disappeared. Files without a trusted record
    // fall back to reprocessing their whole language family.
    const dependencyGraphEligible = scopedRoots === null && this.scipTypeScriptState.outcome === "disabled";
    const previousDependencyEntries = dependencyGraphEligible ? this.fileDependencyEntries : null;
    // A changed resolver input re-resolves only the files that read it, provided the
    // dependency record describes exactly the inputs the stored edges were resolved under.
    const resolutionConfigChange = resolutionConfigChanged
      && previousDependencyEntries
      && this.fileDependencyResolutionConfig?.configHash === storedResolutionConfigHash
      ? createResolutionConfigChange(this.fileDependencyResolutionConfig, localModuleResolutionState.resolutionConfig)
      : null;
    const localModuleResolutionConfigChanged = resolutionConfigChanged && !resolutionConfigChange;
    let javaScriptGraphSourcesChanged = Array.from(this.fileHashCache.keys()).some((filePath) =>
      (!scopedRoots || this.isFileInCurrentScope(filePath, scopedRoots))
      && isJavaScriptFamilyFilePath(filePath)
      && !currentStoredFilePaths.has(filePath)
    );
    let pythonGraphSourcesChanged = Array.from(this.fileHashCache.keys()).some((filePath) =>
      (!scopedRoots || this.isFileInCurrentScope(filePath, scopedRoots))
      && isPythonFilePath(filePath)
      && !currentStoredFilePaths.has(filePath)
    );
    const changedGoPackageDirectories = new Set(
      Array.from(this.fileHashCache.keys()).flatMap((filePath) =>
        (!scopedRoots || this.isFileInCurrentScope(filePath, scopedRoots))
          && isGoFilePath(filePath)
          && !currentStoredFilePaths.has(filePath)
          ? [path.posix.dirname(filePath.split(path.sep).join("/"))]
          : []
      ),
    );

    const classifyFileChange = (descriptor: ChangedFileDescriptor): void => {
      const storedPath = descriptor.storedPath;
      const cachedHashMatches = this.fileHashCache.get(storedPath) === descriptor.hash;
      if (!cachedHashMatches && isJavaScriptFamilyFilePath(storedPath)) {
        javaScriptGraphSourcesChanged = true;
      }
      if (!cachedHashMatches && isGoFilePath(storedPath)) {
        changedGoPackageDirectories.add(path.posix.dirname(storedPath.split(path.sep).join("/")));
      }
      if (!cachedHashMatches && isPythonFilePath(storedPath)) {
        pythonGraphSourcesChanged = true;
      }
      // Knowledge-base reuse is recorded per resolver-input digest, so a file outside the
      // project is re-recorded under the new digest instead of dropping out of reuse.
      const refreshesKnowledgeBaseReuse = resolutionConfigChange !== null
        && isJavaScriptFamilyFilePath(storedPath)
        && knowledgeBaseReuse?.rootFor(storedPath) !== undefined;
      const needsCallGraphRefresh = cachedHashMatches
        && (
          staleCallEdgeFilePaths.has(storedPath)
          || refreshesKnowledgeBaseReuse
          || (
            (needsCallGraphResolutionMigration || localModuleResolutionConfigChanged || scipStateChanged)
            && (
              isJavaScriptFamilyFilePath(storedPath)
              || database.getChunksByFile(storedPath).some((chunk) =>
                chunk.language === "php" || chunk.language === "c" || chunk.language === "cpp"
              )
            )
          )
          || (needsCallGraphResolutionMigration && (isGoFilePath(storedPath) || isPythonFilePath(storedPath)))
        );
      const requiresJavaScriptParserUpgrade =
        reparseCachedJavaScriptFiles && isJavaScriptFamilyFilePath(storedPath);
      const requiresSwiftParserUpgrade =
        reparseCachedSwiftFiles && path.extname(storedPath).toLowerCase() === ".swift";
      const requiresMetalParserUpgrade =
        reparseCachedMetalFiles && path.extname(storedPath).toLowerCase() === ".metal";
      const requiresMarkupParserUpgrade =
        reparseCachedMarkupFiles && isMarkupFilePath(storedPath);
      const requiresKotlinParserUpgrade =
        reparseCachedKotlinFiles && isKotlinFilePath(storedPath);
      const requiresRubyParserUpgrade =
        reparseCachedRubyFiles && path.extname(storedPath).toLowerCase() === ".rb";
      const inMigrationScope =
        forceScopedReembed && scopedRoots !== null && this.isFileInCurrentScope(storedPath, scopedRoots);

      if (
        cachedHashMatches
        && !inMigrationScope
        && !needsCallGraphRefresh
        && !requiresJavaScriptParserUpgrade
        && !requiresSwiftParserUpgrade
        && !requiresMetalParserUpgrade
        && !requiresMarkupParserUpgrade
        && !requiresKotlinParserUpgrade
        && !requiresRubyParserUpgrade
        && !refreshCachedSymbols
        && !upgradeKeywordTokenizer
      ) {
        unchangedFilePaths.add(storedPath);
      } else {
        changedFileDescriptors.push(descriptor);
        changedFilePathSet.add(storedPath);
      }
    };
    const knowledgeBaseReuse = this.prepareKnowledgeBaseReuse({
      isStructural,
      scopedRoots,
      scipActive: scipConfig.enabled || recordsScipTypeScriptEnrichment(storedScipState),
      upgradeKeywordTokenizer,
      localModuleResolutionConfigHash: localModuleResolutionState.configHash,
    });
    // Call-edge rows carry no branch, so identical files on two branches share
    // them and the last branch indexed decides their targets. Files whose rows
    // no longer match what this branch recorded are re-resolved. An existing
    // index without a trusted record re-resolves every file that owns edges
    // once, so another branch's targets are never adopted as the baseline.
    const recordedEdgeFingerprints = previousDependencyEntries
      ? this.fileEdgeFingerprints
      : dependencyGraphEligible && this.fileHashCache.size > 0
        ? new Map<string, string>()
        : null;
    // Reuse certifies a knowledge-base file's content, not this branch's call
    // edges. A file with evidence that its edges went stale is classified
    // normally, which also keeps its whole root from being reused.
    const callEdgeRepairFilePaths = new Set(staleCallEdgeFilePaths.keys());
    if (knowledgeBaseReuse && recordedEdgeFingerprints) {
      const currentEdgeFingerprints = database.getCallEdgeFingerprintsForBranch(branchCatalogKey);
      for (const filePath of new Set([...recordedEdgeFingerprints.keys(), ...currentEdgeFingerprints.keys()])) {
        if (recordedEdgeFingerprints.get(filePath) === currentEdgeFingerprints.get(filePath)) continue;
        callEdgeRepairFilePaths.add(this.toStoredFilePath(filePath));
      }
    }
    const knowledgeBaseReuseCandidates: KnowledgeBaseReuseCandidate[] = [];
    const knowledgeBaseProcessedPaths = new Set<string>();

    for (const [fileIndex, file] of files.entries()) {
      throwIfOperationAborted(signal);
      if (fileIndex > 0 && fileIndex % 128 === 0) {
        await heartbeat?.();
        throwIfOperationAborted(signal);
      }
      const storedPath = this.toStoredFilePath(file.path);
      let currentHash: string;
      try {
        const sourceHash = hashFile(file.path);
        currentHash = path.extname(storedPath).toLowerCase() === ".pdf"
          ? hashContent(`${sourceHash}:${PDF_EXTRACTION_VERSION}`)
          : sourceHash;
      } catch (error) {
        throwIfOperationAborted(signal);
        // A file that is unreadable at the OS level (e.g., an LSM denial that
        // returns EPERM despite readable mode bits, or a permissions error)
        // must not abort the whole index. The hash step opens the file; a bare
        // throw here previously tore down the entire run. Skip the file and
        // continue so the remaining files index.
        stats.skippedFiles.push({ path: this.toCanonicalFilePath(file.path), reason: "unreadable" });
        this.logger.warn("Skipped unreadable file during indexing", {
          path: file.path,
          error: getErrorMessage(error),
        });
        continue;
      }
      currentFileHashes.set(storedPath, currentHash);
      const descriptor: ChangedFileDescriptor = {
        storedPath,
        materializedPath: file.path,
        hash: currentHash,
        sourceBytes: file.size,
      };
      allFileDescriptors.set(storedPath, descriptor);

      if (knowledgeBaseReuse?.isCandidate(storedPath, currentHash) && !callEdgeRepairFilePaths.has(storedPath)) {
        knowledgeBaseReuseCandidates.push({
          storedPath,
          hash: currentHash,
          fingerprint: knowledgeBaseReuse.fingerprintFor(storedPath),
        });
        continue;
      }
      classifyFileChange(descriptor);
    }

    const knowledgeBaseRoots = knowledgeBaseReuse
      ? computeKnowledgeBaseRoots(currentFileHashes, knowledgeBaseReuse.rootFor, hashContent)
      : null;
    const reusedKnowledgeBaseFiles = knowledgeBaseReuse && knowledgeBaseRoots && knowledgeBaseReuseCandidates.length > 0
      ? selectReusableKnowledgeBaseFiles({
          candidates: knowledgeBaseReuseCandidates,
          cache: knowledgeBaseReuse.cache,
          database,
          roots: knowledgeBaseRoots,
          hasStoredChunks: (chunkIds) => {
            const vectorChunkIds = requireLoadedCapability(store, "vector store").getMetadataBatch(chunkIds).keys();
            return new Set([...vectorChunkIds].filter((chunkId) =>
              invertedIndex.hasChunk(chunkId) && !legacyKeywordChunkIds?.has(chunkId)));
          },
        })
      : new Map<string, KnowledgeBaseReuseEntry>();
    for (const candidate of knowledgeBaseReuseCandidates) {
      if (reusedKnowledgeBaseFiles.has(candidate.storedPath)) {
        unchangedFilePaths.add(candidate.storedPath);
        continue;
      }
      const descriptor = allFileDescriptors.get(candidate.storedPath);
      if (descriptor) classifyFileChange(descriptor);
    }
    const reusedKnowledgeBaseSymbolIds = new Set(
      [...reusedKnowledgeBaseFiles.values()].flatMap((entry) => entry.symbolIds),
    );
    if (knowledgeBaseReuseCandidates.length > 0) {
      this.logger.cache("info", "Knowledge-base reuse results", {
        reused: reusedKnowledgeBaseFiles.size,
        candidates: knowledgeBaseReuseCandidates.length,
      });
    }

    const moduleFormats = new Map<string, Promise<"module" | "commonjs" | "unknown">>();
    const settledModuleFormats = new Map<string, string>();
    const readBoundedManifest = async (directory: string): Promise<string | undefined | null> => {
      const manifestPath = path.join(directory, "package.json");
      let realManifest: string;
      try {
        const realDirectory = await fsPromises.realpath(directory);
        if (!isPathWithinRoot(realDirectory, this.materializedProjectRoot)) return null;
        realManifest = await fsPromises.realpath(manifestPath);
      } catch (error) {
        if (isOperationInterruption(error)) throw error;
        return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")
          ? undefined
          : null;
      }
      if (!isPathWithinRoot(realManifest, this.materializedProjectRoot)) return null;
      const stats = await fsPromises.lstat(realManifest).catch((error: unknown) => {
        if (isOperationInterruption(error)) throw error;
        return undefined;
      });
      if (!stats || !stats.isFile() || stats.size > PACKAGE_MANIFEST_MAX_BYTES) return null;
      const handle = await fsPromises.open(realManifest, "r").catch((error: unknown) => {
        if (isOperationInterruption(error)) throw error;
        return undefined;
      });
      if (!handle) return null;
      let content: string | null = null;
      let interruption: unknown;
      try {
        const openedStats = await handle.stat();
        throwIfOperationAborted(signal);
        if (openedStats.isFile() && openedStats.size <= PACKAGE_MANIFEST_MAX_BYTES
          && openedStats.dev === stats.dev && openedStats.ino === stats.ino) {
          // One spare byte proves EOF and rejects growth beyond the observed size.
          const buffer = Buffer.alloc(openedStats.size + 1);
          let offset = 0;
          while (true) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            throwIfOperationAborted(signal);
            if (bytesRead === 0) {
              content = buffer.subarray(0, offset).toString("utf8");
              break;
            }
            offset += bytesRead;
            if (offset > openedStats.size) break;
          }
        }
      } catch (error: unknown) {
        if (isOperationInterruption(error)) interruption = error;
      } finally {
        try {
          await handle.close();
        } catch (error: unknown) {
          if (interruption === undefined && isOperationInterruption(error)) interruption = error;
        }
      }
      if (interruption !== undefined) throw interruption;
      return content;
    };
    const moduleFormatForFile = async (filePath: string): Promise<"module" | "commonjs" | "unknown"> => {
      const cached = moduleFormats.get(filePath);
      if (cached) return cached;
      const lookup = (async () => {
        const materializedPath = this.toMaterializedFilePath(filePath);
        if (!isPathWithinRoot(materializedPath, this.materializedProjectRoot)) return "unknown" as const;
        let directory = path.dirname(materializedPath);
        while (isPathWithinRoot(directory, this.materializedProjectRoot)) {
          throwIfOperationAborted(signal);
          const content = await readBoundedManifest(directory);
          if (content === null) return "unknown" as const;
          if (content !== undefined) return declaredPackageFormat(content);
          const parent = path.dirname(directory);
          if (parent === directory) break;
          directory = parent;
        }
        // The ownership boundary prevents proving the nearest enclosing format.
        return "unknown" as const;
      })();
      moduleFormats.set(filePath, lookup);
      settledModuleFormats.delete(filePath);
      void lookup.then((format) => { settledModuleFormats.set(filePath, format); }, () => undefined);
      return lookup;
    };
    const affectedDependencyKeys = new Set<string>();
    let moduleFormatChanged = false;
    if (previousDependencyEntries) {
      for (const filePath of new Set([...this.fileHashCache.keys(), ...currentFileHashes.keys()])) {
        if (this.fileHashCache.get(filePath) === currentFileHashes.get(filePath)) continue;
        for (const key of moduleDependencyKeysForPath(filePath.split(path.sep).join("/"))) {
          affectedDependencyKeys.add(key);
        }
      }
      // Package manifests are not indexed sources, so a format flip is detected
      // by re-answering every format question a recorded resolution depended on.
      for (const [filePath, previousFormat] of this.fileDependencyModuleFormats) {
        if (await moduleFormatForFile(filePath) === previousFormat) continue;
        affectedDependencyKeys.add(`${MODULE_FORMAT_DEPENDENCY_PREFIX}${filePath}`);
        moduleFormatChanged = true;
      }
    }
    if (javaScriptGraphSourcesChanged || pythonGraphSourcesChanged || moduleFormatChanged || resolutionConfigChange) {
      let processedDescriptors = 0;
      for (const [storedPath, descriptor] of allFileDescriptors) {
        if (processedDescriptors > 0 && processedDescriptors % 256 === 0) {
          await heartbeat?.();
          throwIfOperationAborted(signal);
        }
        processedDescriptors += 1;
        if (
          !((javaScriptGraphSourcesChanged || moduleFormatChanged || resolutionConfigChange)
            && isJavaScriptFamilyFilePath(storedPath))
          && !(pythonGraphSourcesChanged && isPythonFilePath(storedPath))
        ) continue;
        if (changedFilePathSet.has(storedPath) || reusedKnowledgeBaseFiles.has(storedPath)) continue;
        const dependencyKeys = previousDependencyEntries?.get(storedPath.split(path.sep).join("/"));
        if (
          dependencyKeys
          && !dependencyKeys.some((key) => affectedDependencyKeys.has(key))
          && !(isJavaScriptFamilyFilePath(storedPath) && resolutionConfigChange?.affects(dependencyKeys))
        ) continue;
        unchangedFilePaths.delete(storedPath);
        changedFileDescriptors.push(descriptor);
        changedFilePathSet.add(storedPath);
      }
    }

    if (recordedEdgeFingerprints) {
      const currentEdgeFingerprints = database.getCallEdgeFingerprintsForBranch(branchCatalogKey);
      for (const filePath of new Set([...recordedEdgeFingerprints.keys(), ...currentEdgeFingerprints.keys()])) {
        if (recordedEdgeFingerprints.get(filePath) === currentEdgeFingerprints.get(filePath)) continue;
        const storedPath = this.toStoredFilePath(filePath);
        const descriptor = allFileDescriptors.get(storedPath);
        if (!descriptor || changedFilePathSet.has(storedPath) || reusedKnowledgeBaseFiles.has(storedPath)) continue;
        this.logger.debug("Re-resolving call edges rewritten by another branch", { filePath: storedPath });
        unchangedFilePaths.delete(storedPath);
        changedFileDescriptors.push(descriptor);
        changedFilePathSet.add(storedPath);
      }
    }

    if (changedGoPackageDirectories.size > 0) {
      let processedDescriptors = 0;
      for (const [storedPath, descriptor] of allFileDescriptors) {
        if (processedDescriptors > 0 && processedDescriptors % 256 === 0) {
          await heartbeat?.();
          throwIfOperationAborted(signal);
        }
        processedDescriptors += 1;
        const normalizedStoredPath = storedPath.split(path.sep).join("/");
        if (
          !isGoFilePath(normalizedStoredPath)
          || !changedGoPackageDirectories.has(path.posix.dirname(normalizedStoredPath))
          || changedFilePathSet.has(storedPath)
          || reusedKnowledgeBaseFiles.has(storedPath)
        ) {
          continue;
        }
        unchangedFilePaths.delete(storedPath);
        changedFileDescriptors.push(descriptor);
        changedFilePathSet.add(storedPath);
      }
    }

    let processedCacheEntries = 0;
    for (const storedPath of allFileDescriptors.keys()) {
      if (processedCacheEntries > 0 && processedCacheEntries % 256 === 0) {
        await heartbeat?.();
        throwIfOperationAborted(signal);
      }
      processedCacheEntries += 1;
      if (changedFilePathSet.has(storedPath)) {
        this.logger.recordCacheMiss();
      } else {
        this.logger.recordCacheHit();
      }
    }

    this.logger.cache("info", "File hash cache results", {
      unchanged: unchangedFilePaths.size,
      changed: changedFileDescriptors.length,
    });
    stats.reprocessedFiles = changedFileDescriptors.length;
    stats.callExtractionFiles = 0;

    onProgress?.({
      phase: "parsing",
      filesProcessed: unchangedFilePaths.size,
      totalFiles: files.length,
      chunksProcessed: 0,
      totalChunks: 0,
    });

    const existingChunks = new Map<string, string>();
    const existingChunksByFile = new Map<string, Set<string>>();
    const existingMetadataById = new Map<string, ChunkMetadata>();
    let processedMetadata = 0;
    const storedMetadataEntries = isStructural
      ? previousBranchChunkIds.flatMap((chunkId) => {
          const chunk = database.getChunk(chunkId);
          return chunk ? [{ key: chunkId, metadata: this.chunkMetadataFromData(chunk) }] : [];
        })
      : requireLoadedCapability(store, "vector store").getAllMetadata();
    for (const { key, metadata } of storedMetadataEntries) {
      if (processedMetadata > 0 && processedMetadata % 256 === 0) {
        await heartbeat?.();
        throwIfOperationAborted(signal);
      }
      processedMetadata += 1;
      if (scopedRoots && !this.isFileInCurrentScope(metadata.filePath, scopedRoots)) {
        continue;
      }
      if (restrictExistingChunksToBranch && !previousBranchChunkIdSet.has(key)) {
        // Different knowledge-base versions can share a path in the vector store.
        // Only a reuse record or a fresh parse can identify a matching foreign chunk.
        const unchangedWithoutRecord = unchangedFilePaths.has(metadata.filePath)
          && !reusedKnowledgeBaseFiles.has(metadata.filePath);
        if (unchangedWithoutRecord || this.isFileInProjectRoot(metadata.filePath)) {
          continue;
        }
      }
      if (forceScopedReembed && scopedRoots && this.isFileInCurrentScope(metadata.filePath, scopedRoots)) {
        continue;
      }
      existingChunks.set(key, metadata.hash);
      existingMetadataById.set(key, metadata);
      const fileChunks = existingChunksByFile.get(metadata.filePath) ?? new Set<string>();
      fileChunks.add(key);
      existingChunksByFile.set(metadata.filePath, fileChunks);
    }

    const currentChunkIds = new Set<string>();
    const allSymbolIds = new Set<string>();
    const failedChunkIds = new Set<string>();
    const retryableChunksWithExistingData = new Set<string>();
    const gitBlameEnabled = this.config.indexing.gitBlame.enabled && isGitRepo(this.materializedProjectRoot);
    let backfilledBlameMetadata = false;

    for (const filePath of unchangedFilePaths) {
      const fileChunks = existingChunksByFile.get(filePath);
      const reusedEntry = reusedKnowledgeBaseFiles.get(filePath);
      if (reusedEntry) {
        // Other branches may hold other versions of this knowledge-base file; only the
        // recorded chunks belong to this content, and only previous-branch chunks can be removed.
        const reusedChunkIds = new Set(reusedEntry.chunkIds);
        for (const chunkId of reusedChunkIds) currentChunkIds.add(chunkId);
        for (const chunkId of fileChunks ?? []) {
          if (!reusedChunkIds.has(chunkId) && !previousBranchChunkIdSet.has(chunkId)) {
            existingChunks.delete(chunkId);
          }
        }
        continue;
      }
      if (fileChunks) {
        for (const chunkId of fileChunks) {
          currentChunkIds.add(chunkId);
        }
      }
    }

    const shouldRetryFailedPath = (filePath: string | null): boolean =>
      filePath !== null
      && !this.isStoredPathExcluded(filePath)
      && currentFileHashes.has(filePath)
      && unchangedFilePaths.has(filePath);
    const failedProcessing = this.prepareFailedBatchProcessing(scopedRoots, shouldRetryFailedPath);
    const maxChunkTokens = isStructural ? Number.MAX_SAFE_INTEGER : getSafeEmbeddingChunkTokenLimit(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
    const providerRateLimits = isStructural
      ? { concurrency: 1, intervalMs: 0, minRetryMs: 0, maxRetryMs: 0 }
      : this.getProviderRateLimits(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration").provider);
    const queue = new PQueue({
      concurrency: providerRateLimits.concurrency,
      interval: providerRateLimits.intervalMs,
      intervalCap: providerRateLimits.concurrency,
    });
    const rateLimitState: EmbeddingRateLimitState = { backoffMs: 0 };
    const sourceDescriptorsByPath = new Map(
      [...allFileDescriptors.values()].map((descriptor) => [
        descriptor.storedPath.split(path.sep).join("/"),
        descriptor,
      ]),
    );
    const capturedFileDependencies = new Map<string, string[]>();
    const buildFileDependencyEntries = (): {
      entries: Map<string, string[]>;
      moduleFormats: Map<string, string>;
      edgeFingerprints: Map<string, string>;
      resolutionConfig: ResolutionConfigState;
    } | undefined => {
      if (!dependencyGraphEligible) return undefined;
      const entries = new Map<string, string[]>();
      for (const storedPath of currentFileHashes.keys()) {
        if (!isJavaScriptFamilyFilePath(storedPath) && !isPythonFilePath(storedPath)) continue;
        const posixPath = storedPath.split(path.sep).join("/");
        const keys = capturedFileDependencies.get(posixPath)
          ?? (changedFilePathSet.has(storedPath) ? undefined : previousDependencyEntries?.get(posixPath));
        if (keys) entries.set(posixPath, keys);
      }
      const moduleFormats = new Map<string, string>();
      for (const keys of entries.values()) {
        for (const key of keys) {
          if (!key.startsWith(MODULE_FORMAT_DEPENDENCY_PREFIX)) continue;
          const filePath = key.slice(MODULE_FORMAT_DEPENDENCY_PREFIX.length);
          const format = settledModuleFormats.get(filePath);
          // An unanswered format question cannot be rechecked later, so the
          // whole record is withheld and the next run uses the family rule.
          if (format === undefined) return undefined;
          moduleFormats.set(filePath, format);
        }
      }
      // Recorded after the commit so the next run can tell whether a run on
      // another branch rewrote any of this branch's shared call-edge rows.
      return {
        entries,
        moduleFormats,
        edgeFingerprints: database.getCallEdgeFingerprintsForBranch(branchCatalogKey),
        resolutionConfig: localModuleResolutionState.resolutionConfig,
      };
    };
    const localModuleResolver = new LocalModuleCallResolver({
      filePaths: [...sourceDescriptorsByPath.keys()],
      moduleFormatForFile,
      loadModule: async (filePath) => {
        throwIfOperationAborted(signal);
        const descriptor = sourceDescriptorsByPath.get(filePath);
        if (!descriptor) return undefined;
        const content = await fsPromises.readFile(descriptor.materializedPath, "utf-8");
        throwIfOperationAborted(signal);
        if (unchangedFilePaths.has(descriptor.storedPath)) {
          const symbols = database.getSymbolsByFile(descriptor.storedPath).filter((symbol) =>
            reusedKnowledgeBaseFiles.has(descriptor.storedPath)
              ? reusedKnowledgeBaseSymbolIds.has(symbol.id)
              : !restrictExistingChunksToBranch || previousBranchSymbolIdSet.has(symbol.id)
          );
          return { content, symbols };
        }

        const parsed = parseFiles(
          [{ path: descriptor.storedPath, content }],
          this.config.indexing.linesPerChunk,
          this.config.indexing.maxChunksPerFile,
          false,
          true,
        )[0];
        return {
          content,
          symbols: parsed ? this.buildCallGraphSymbols(parsed, descriptor.hash) : [],
          moduleSyntax: parsed?.moduleSyntax,
        };
      },
      pathAliasesForImporter: (filePath) => {
        if (path.isAbsolute(filePath)) {
          const materializedPath = this.toMaterializedFilePath(filePath);
          if (!isPathWithinRoot(materializedPath, this.materializedProjectRoot)) return undefined;
          const relativePath = path.relative(this.materializedProjectRoot, materializedPath).split(path.sep).join("/");
          return localModuleResolutionState.pathAliasCache.getPathAliasesForImporter(relativePath);
        }
        return localModuleResolutionState.pathAliasCache.getPathAliasesForImporter(filePath);
      },
      workspacePackages: localModuleResolutionState.workspacePackages,
    });
    let writeTransactionActive = false;

    try {
      database.beginWriteTransaction();
      writeTransactionActive = true;

      const blameChunkDataBatch: ChunkData[] = [];
      if (gitBlameEnabled) {
        const backfillItems: Array<{ id: string; vector: number[]; metadata: ChunkMetadata }> = [];
        for (const chunkId of currentChunkIds) {
          const metadata = existingMetadataById.get(chunkId);
          if (!metadata || metadata.documentLocation || hasBlameMetadata(metadata)) {
            continue;
          }
          const chunk = database.getChunk(chunkId);
          if (!chunk) {
            continue;
          }

          const blame = await getChunkGitBlame(
            this.materializedProjectRoot,
            this.toMaterializedFilePath(chunk.filePath),
            chunk.startLine,
            chunk.endLine,
            signal,
          );
          await heartbeat?.();
          throwIfOperationAborted(signal);
          const blameMetadata = metadataFromBlame(blame);
          if (!blameMetadata.blameSha) {
            continue;
          }

          blameChunkDataBatch.push({
            ...chunk,
            blameSha: blameMetadata.blameSha,
            blameAuthor: blameMetadata.blameAuthor,
            blameAuthorEmail: blameMetadata.blameAuthorEmail,
            blameCommittedAt: blameMetadata.blameCommittedAt,
            blameSummary: blameMetadata.blameSummary,
          });
          const embeddingBuffer = database.getEmbedding(chunk.contentHash);
          if (embeddingBuffer) {
            backfillItems.push({
              id: chunkId,
              vector: Array.from(bufferToFloat32Array(embeddingBuffer)),
              metadata: { ...metadata, ...blameMetadata },
            });
          }
        }

        if (blameChunkDataBatch.length > 0) {
          database.upsertChunksBatch(blameChunkDataBatch);
        }
        if (!isStructural && backfillItems.length > 0) {
          requireLoadedCapability(store, "vector store").addBatch(backfillItems);
          backfilledBlameMetadata = true;
        }
      }

      for (const filePath of unchangedFilePaths) {
        const reusedEntry = reusedKnowledgeBaseFiles.get(filePath);
        if (reusedEntry) {
          for (const symbolId of reusedEntry.symbolIds) allSymbolIds.add(symbolId);
          continue;
        }
        for (const symbol of database.getSymbolsByFile(filePath)) {
          if (!restrictExistingChunksToBranch || previousBranchSymbolIdSet.has(symbol.id)) {
            allSymbolIds.add(symbol.id);
          }
        }
      }

      let processedChangedFiles = 0;
      let lastCheckpointChunks = 0;
      const committedFilePaths = new Set<string>(unchangedFilePaths);
      const resolvedRetryChunkIds = new Set<string>();
      for (const descriptorBatch of iterateOrderedFileBatches(
        changedFileDescriptors,
        (descriptor) => descriptor.sourceBytes,
        this.fileBatchLimits,
      )) {
        throwIfOperationAborted(signal);
        const parseStartTime = performance.now();
        const loadedEntries = await Promise.all(descriptorBatch.map(async (descriptor) => {
          try {
            const bytes = await fsPromises.readFile(descriptor.materializedPath);
            return { descriptor, bytes };
          } catch (error) {
            if (isOperationInterruption(error)) throw error;
            currentFileHashes.delete(descriptor.storedPath);
            stats.parseFailures.push(`${descriptor.storedPath}: ${getErrorMessage(error)}`);
            return null;
          }
        }));
        const readableEntries = loadedEntries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        const sourceEntries = readableEntries.filter(({ descriptor }) => path.extname(descriptor.storedPath).toLowerCase() !== ".pdf");
        const preparedSources = await prepareDocuments(
          sourceEntries.map(({ descriptor, bytes }) => ({ path: descriptor.storedPath, bytes })),
          this.config.indexing.linesPerChunk,
          signal,
          this.config.indexing.maxChunksPerFile,
          true,
        );
        const preparedByPath = new Map(preparedSources.map((prepared) => [prepared.path, prepared]));
        const preparedEntries = (await Promise.all(readableEntries.map(async ({ descriptor, bytes }) => {
          try {
            const prepared = path.extname(descriptor.storedPath).toLowerCase() === ".pdf"
              ? await prepareDocument(
                descriptor.storedPath,
                bytes,
                this.config.indexing.linesPerChunk,
                signal,
                this.config.indexing.maxChunksPerFile,
              )
              : preparedByPath.get(descriptor.storedPath);
            if (!prepared) return null;
            return { prepared, descriptor, sourceContent: prepared.kind === "source" ? Buffer.from(bytes).toString("utf-8") : "" };
          } catch (error) {
            if (isOperationInterruption(error)) throw error;
            const diagnostic = error instanceof PdfExtractionError
              ? `[${error.details.code}] ${error.message}`
              : getErrorMessage(error);
            stats.parseFailures.push(`${descriptor.storedPath}: ${diagnostic}`);
            return null;
          }
        }))).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        throwIfOperationAborted(signal);
        const parsedFiles = preparedEntries;
        const parseMs = performance.now() - parseStartTime;
        this.logger.recordFilesParsed(parsedFiles.length);
        this.logger.recordParseDuration(parseMs);
        this.logger.debug("Parsed changed file batch", {
          parsedCount: parsedFiles.length,
          parseMs: parseMs.toFixed(2),
        });

        const chunkDataBatch: ChunkData[] = [];
        const pendingChunks: PendingChunk[] = [];
        const symbolBatch: SymbolData[] = [];
        const symbolBatchIds = new Set<string>();
        const edgeBatch: CallEdgeData[] = [];

        for (const entry of parsedFiles) {
          const parsed = entry.prepared;
          const descriptor = entry.descriptor;
          const sourceContent = entry.sourceContent;

          if (
            parsed.parseFailed === true
            || (parsed.chunks.length === 0 && !isMarkupFilePath(parsed.path))
          ) {
            stats.parseFailures.push(path.isAbsolute(parsed.path)
              ? path.relative(this.projectRoot, parsed.path)
              : parsed.path);
            if (parsed.parseFailed !== true && entry.prepared.kind === "source" && sourceContent.trim() === "") {
              knowledgeBaseProcessedPaths.add(descriptor.storedPath);
            }
          } else {
            knowledgeBaseProcessedPaths.add(descriptor.storedPath);
          }

          let chunksToProcess = parsed.chunks;
          if (
            parsed.kind === "source" &&
            this.config.indexing.fallbackToTextOnMaxChunks &&
            !isMarkupFilePath(parsed.path) &&
            chunksToProcess.length > this.config.indexing.maxChunksPerFile
          ) {
            chunksToProcess = parseFileAsText(parsed.path, sourceContent, this.config.indexing.linesPerChunk);
          }
          chunksToProcess = selectIndexableChunks(
            chunksToProcess,
            this.config.indexing.maxChunksPerFile,
            this.config.indexing.semanticOnly,
          );

          const chunksWithIds = deduplicateLastById(chunksToProcess.map((chunk) => ({
            id: this.getPreparedChunkId(chunk.documentLocation
              ? generatePreparedChunkId(parsed.path, chunk, hashContent)
              : generateChunkId(parsed.path, chunk)),
            chunk,
          })));

          for (const { id, chunk } of chunksWithIds) {
            const contentHash = generateChunkHash(chunk);
            const existingContentHash = existingChunks.get(id);
            const existingChunk = gitBlameEnabled ? database.getChunk(id) : null;
            const blame = gitBlameEnabled && !chunk.documentLocation && existingContentHash !== contentHash
              ? await getChunkGitBlame(
                  this.materializedProjectRoot,
                  descriptor.materializedPath,
                  chunk.startLine,
                  chunk.endLine,
                  signal,
                )
              : blameFromChunkData(existingChunk);
            if (gitBlameEnabled && !chunk.documentLocation && existingContentHash !== contentHash) {
              await heartbeat?.();
              throwIfOperationAborted(signal);
            }
            const blameMetadata = metadataFromBlame(blame);
            currentChunkIds.add(id);

            chunkDataBatch.push({
              chunkId: id,
              contentHash,
              filePath: parsed.path,
              startLine: chunk.startLine,
              endLine: chunk.endLine,
              nodeType: chunk.chunkType,
              name: chunk.name,
              language: chunk.language,
              documentKind: chunk.documentLocation?.kind,
              pageStart: chunk.documentLocation?.pageStart,
              pageEnd: chunk.documentLocation?.pageEnd,
              sourceText: isStructural || chunk.documentLocation ? chunk.content : undefined,
              blameSha: blameMetadata.blameSha,
              blameAuthor: blameMetadata.blameAuthor,
              blameAuthorEmail: blameMetadata.blameAuthorEmail,
              blameCommittedAt: blameMetadata.blameCommittedAt,
              blameSummary: blameMetadata.blameSummary,
            });

            if (existingContentHash === contentHash && !rebuildStructuralKeyword) {
              if (legacyKeywordChunkIds?.has(id)) {
                invertedIndex.removeChunk(id);
                invertedIndex.addChunk(id, chunk.content);
                keywordTokenizerUpdated = true;
              }
              continue;
            }

            const texts = isStructural ? [] : createEmbeddingTexts(chunk, parsed.path, maxChunkTokens).map((text) => ({
              text,
              tokenCount: estimateTokens(text),
            }));
            pendingChunks.push({
              id,
              texts,
              storageText: createPendingChunkStorageText(texts),
              content: chunk.content,
              contentHash,
              metadata: {
                filePath: parsed.path,
                startLine: chunk.startLine,
                endLine: chunk.endLine,
                chunkType: chunk.chunkType,
                name: chunk.name,
                language: chunk.language,
                hash: contentHash,
                documentLocation: chunk.documentLocation,
                sourceText: isStructural || chunk.documentLocation ? chunk.content : undefined,
                ...blameMetadata,
              },
            });
          }

          const fileSymbols = this.buildCallGraphSymbols(parsed, descriptor.hash);
          for (const symbol of fileSymbols) {
            if (!symbolBatchIds.has(symbol.id)) {
              symbolBatch.push(symbol);
              symbolBatchIds.add(symbol.id);
            }
            allSymbolIds.add(symbol.id);
          }
          if (parsed.kind === "source") {
            localModuleResolver.seedModule(parsed.path, { content: sourceContent, symbols: fileSymbols, moduleSyntax: parsed.moduleSyntax });
          }

          const tracksModuleDependencies = parsed.kind === "source"
            && (isJavaScriptFamilyFilePath(parsed.path) || isPythonFilePath(parsed.path));
          const fileLanguage = parsed.symbols[0]?.language ?? parsed.chunks[0]?.language;
          if (!fileLanguage || !CALL_GRAPH_LANGUAGES.has(fileLanguage)) {
            if (tracksModuleDependencies) {
              capturedFileDependencies.set(
                descriptor.storedPath.split(path.sep).join("/"),
                isJavaScriptFamilyFilePath(parsed.path) ? [WORKSPACE_PACKAGE_DEPENDENCY_PREFIX] : [],
              );
            }
            continue;
          }
          const isCaseInsensitiveLanguage = CASE_INSENSITIVE_LANGUAGES.has(fileLanguage);
          const normalizeSymbolKey = (name: string): string =>
            isCaseInsensitiveLanguage ? name.toLowerCase() : name;
          const symbolsByName = new Map<string, SymbolData[]>();
          for (const symbol of fileSymbols) {
            const key = normalizeSymbolKey(symbol.name);
            const symbols = symbolsByName.get(key) ?? [];
            symbols.push(symbol);
            symbolsByName.set(key, symbols);
          }

          const callSites = extractCalls(sourceContent, fileLanguage);
          stats.callExtractionFiles = (stats.callExtractionFiles ?? 0) + 1;
          const classifyGoCall = fileLanguage === "go"
            ? createGoDirectCallClassifier(sourceContent, fileSymbols)
            : undefined;
          const resolveCallSites = async (): Promise<void> => {
            for (const site of callSites) {
              const enclosingSymbol = findEnclosingSymbol(fileSymbols, site.line, site.column);
              if (!enclosingSymbol) {
                continue;
              }

              const isSupportedGoCall = classifyGoCall?.(site) ?? false;
              let candidates = symbolsByName.get(normalizeSymbolKey(site.calleeName));
              if (isJavaScriptFamilyFilePath(parsed.path)
                && (site.callType === "Call" || site.callType === "Constructor" || site.callType === "Import")) {
                // JS/TS binding identity and constructability require current AST proof, never a name-only fallback.
                candidates = undefined;
              } else if (fileLanguage === "go") {
                candidates = isSupportedGoCall
                  ? candidates?.filter((candidate) => candidate.kind === "function_declaration")
                  : undefined;
              } else if (fileLanguage === "php" && candidates) {
                if (site.callType === "Constructor") {
                  candidates = candidates.filter((candidate) => PHP_CLASS_SYMBOL_CHUNK_TYPES.has(candidate.kind));
                } else if (site.callType === "Call") {
                  candidates = candidates.filter((candidate) => PHP_FUNCTION_SYMBOL_CHUNK_TYPES.has(candidate.kind));
                }
              }
              candidates = candidates?.filter((symbol) =>
                isCompatibleCFamilyCallTarget(fileLanguage, site.callType, symbol.kind)
              );
              let resolvedTarget = candidates?.length === 1 ? candidates[0] : undefined;
              if (
                !resolvedTarget
                && (!candidates || candidates.length === 0)
                && (isJavaScriptFamilyFilePath(parsed.path) || isSupportedGoCall || isPythonFilePath(parsed.path))
              ) {
                resolvedTarget = await localModuleResolver.resolveCallTarget(
                  parsed.path,
                  sourceContent,
                  site,
                );
                if (resolvedTarget && !symbolBatchIds.has(resolvedTarget.id)) {
                  symbolBatch.push(resolvedTarget);
                  symbolBatchIds.add(resolvedTarget.id);
                  allSymbolIds.add(resolvedTarget.id);
                }
              }
              edgeBatch.push({
                id: `edge_${hashContent(
                  enclosingSymbol.id + ":" + site.calleeName + ":" + site.line + ":" + site.column,
                ).slice(0, 16)}`,
                fromSymbolId: enclosingSymbol.id,
                targetName: site.calleeName,
                toSymbolId: resolvedTarget?.id,
                callType: site.callType,
                confidence: site.confidence,
                line: site.line,
                col: site.column,
                isResolved: resolvedTarget !== undefined,
              });
            }
          };
          if (tracksModuleDependencies) {
            const dependencyKeys = await localModuleResolver.captureDependencies(parsed.path, resolveCallSites);
            capturedFileDependencies.set(
              descriptor.storedPath.split(path.sep).join("/"),
              // Marks the record as carrying every workspace package this file looked up.
              isJavaScriptFamilyFilePath(parsed.path)
                ? [WORKSPACE_PACKAGE_DEPENDENCY_PREFIX, ...dependencyKeys]
                : dependencyKeys,
            );
          } else {
            await resolveCallSites();
          }
        }

        if (chunkDataBatch.length > 0) {
          database.upsertChunksBatch(chunkDataBatch);
        }
        if (symbolBatch.length > 0) {
          database.upsertSymbolsBatch(symbolBatch);
          database.addSymbolsToBranchBatch(
            this.getBranchCatalogKey(),
            symbolBatch.map((symbol) => symbol.id),
          );
        }
        if (edgeBatch.length > 0) {
          database.upsertCallEdgesBatch(edgeBatch, branchCatalogKey);
        }

        processedChangedFiles += descriptorBatch.length;
        stats.totalChunks += pendingChunks.length;
        onProgress?.({
          phase: "parsing",
          filesProcessed: unchangedFilePaths.size + processedChangedFiles,
          totalFiles: files.length,
          chunksProcessed: stats.indexedChunks,
          totalChunks: stats.totalChunks,
        });

        if (pendingChunks.length > 0 && isStructural) {
          for (const chunk of pendingChunks) {
            invertedIndex.removeChunk(chunk.id);
            invertedIndex.addChunk(chunk.id, chunk.content);
          }
          database.addChunksToBranchBatch(branchCatalogKey, pendingChunks.map((chunk) => chunk.id));
          stats.indexedChunks += pendingChunks.length;
        } else if (pendingChunks.length > 0) {
          onProgress?.({
            phase: "embedding",
            filesProcessed: unchangedFilePaths.size + processedChangedFiles,
            totalFiles: files.length,
            chunksProcessed: stats.indexedChunks,
            totalChunks: stats.totalChunks,
          });
          const batchResult = await this.processPendingChunkBatch(pendingChunks, {
            store: requireLoadedCapability(store, "vector store"),
            provider: requireLoadedCapability(provider, "embedding provider"),
            invertedIndex,
            database,
            configuredProviderInfo: requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"),
            queue,
            providerRateLimits,
            rateLimitState,
            failedState: failedProcessing.state,
            attemptCounts: new Map<string, number>(),
            forceReembed: forceScopedReembed,
            reuseCachedEmbeddings: true,
            incrementRepeatedFailures: true,
            signal,
            setPhase,
            heartbeat,
            onProviderError,
            onSucceeded: (succeededChunks) => {
              database.addChunksToBranchBatch(
                this.getBranchCatalogKey(),
                succeededChunks.map((chunk) => chunk.id),
              );
            },
            onProgress: (batchProgress) => onProgress?.({
              phase: "embedding",
              filesProcessed: unchangedFilePaths.size + processedChangedFiles,
              totalFiles: files.length,
              chunksProcessed: stats.indexedChunks + batchProgress.indexedChunks,
              totalChunks: stats.totalChunks,
            }),
          });
          stats.indexedChunks += batchResult.indexedChunks;
          stats.failedChunks += batchResult.failedChunks;
          stats.tokensUsed += batchResult.tokensUsed;
          for (const chunkId of batchResult.failedChunkIds) {
            failedChunkIds.add(chunkId);
            if (forceScopedReembed) {
              failedForcedChunkIds.add(chunkId);
            }
          }
        }

        for (const descriptor of descriptorBatch) {
          const existingFileChunks = existingChunksByFile.get(descriptor.storedPath);
          if (!existingFileChunks || existingFileChunks.size === 0) {
            committedFilePaths.add(descriptor.storedPath);
          }
        }
        const checkpointInterval = this.getCheckpointIntervalChunks(stats.totalChunks);
        if (!isStructural && stats.totalChunks - lastCheckpointChunks >= checkpointInterval) {
          lastCheckpointChunks = stats.totalChunks;
          this.checkpointIndexRun(
            database,
            requireLoadedCapability(store, "vector store"),
            invertedIndex,
            failedProcessing,
            resolvedRetryChunkIds,
            currentFileHashes,
            committedFilePaths,
            scopedRoots,
            requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"),
          );
        }
      }

      const retryableFailedChunks = isStructural ? [] : this.iterateLatestFailedChunks(
        failedProcessing.latestById,
        scopedRoots,
        shouldRetryFailedPath,
        maxChunkTokens,
      );
      for (const retryBatch of iterateOrderedFileBatches(
        retryableFailedChunks,
        ({ chunk }) => Buffer.byteLength(chunk.content, "utf-8"),
        this.fileBatchLimits,
      )) {
        throwIfOperationAborted(signal);
        const pendingChunks = retryBatch.map(({ chunk }) => chunk);
        const attemptCounts = new Map(retryBatch.map(({ chunk, attemptCount }) => [chunk.id, attemptCount]));
        for (const chunk of pendingChunks) {
          currentChunkIds.add(chunk.id);
          if (existingChunks.has(chunk.id)) {
            retryableChunksWithExistingData.add(chunk.id);
          }
        }
        // A failed chunk checkpointed before its embedding attempt has a
        // committed SQLite row only when the parsing phase upserted it; a
        // crash before that checkpoint can leave the row missing while the
        // failed-batches record survives. Restore the row so the retry does
        // not leave a branch reference without chunk metadata.
        this.restoreMissingChunkRows(database, pendingChunks);
        stats.totalChunks += pendingChunks.length;
        onProgress?.({
          phase: "embedding",
          filesProcessed: files.length,
          totalFiles: files.length,
          chunksProcessed: stats.indexedChunks,
          totalChunks: stats.totalChunks,
        });
        const batchResult = await this.processPendingChunkBatch(pendingChunks, {
          store: requireLoadedCapability(store, "vector store"),
          provider: requireLoadedCapability(provider, "embedding provider"),
          invertedIndex,
          database,
          configuredProviderInfo: requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"),
          queue,
          providerRateLimits,
          rateLimitState,
          failedState: failedProcessing.state,
          attemptCounts,
          forceReembed: forceScopedReembed,
          reuseCachedEmbeddings: true,
          incrementRepeatedFailures: true,
          forceSingleItemBatches: true,
          signal,
          setPhase,
          heartbeat,
          onProviderError,
          onSucceeded: (succeededChunks) => {
            database.addChunksToBranchBatch(
              this.getBranchCatalogKey(),
              succeededChunks.map((chunk) => chunk.id),
            );
            for (const chunk of succeededChunks) {
              failedProcessing.latestById.delete(chunk.id);
              resolvedRetryChunkIds.add(chunk.id);
            }
          },
          onProgress: (batchProgress) => onProgress?.({
            phase: "embedding",
            filesProcessed: files.length,
            totalFiles: files.length,
            chunksProcessed: stats.indexedChunks + batchProgress.indexedChunks,
            totalChunks: stats.totalChunks,
          }),
        });
        stats.indexedChunks += batchResult.indexedChunks;
        stats.failedChunks += batchResult.failedChunks;
        stats.tokensUsed += batchResult.tokensUsed;
        for (const chunkId of batchResult.failedChunkIds) {
          failedChunkIds.add(chunkId);
          if (forceScopedReembed) {
            failedForcedChunkIds.add(chunkId);
          }
        }
        if (stats.totalChunks - lastCheckpointChunks >= this.getCheckpointIntervalChunks(stats.totalChunks)) {
          lastCheckpointChunks = stats.totalChunks;
          this.checkpointIndexRun(
            database,
            requireLoadedCapability(store, "vector store"),
            invertedIndex,
            failedProcessing,
            resolvedRetryChunkIds,
            currentFileHashes,
            committedFilePaths,
            scopedRoots,
            requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"),
          );
        }
      }

      if (this.scipTypeScriptState?.outcome === "ready") {
        // During a configuration-only identity transition, newly parsed symbols are
        // added before replaceBranchCatalog retires the previous IDs. Restrict the
        // overlay to the catalog we are about to publish so stale and current
        // declarations cannot make otherwise unique SCIP definitions ambiguous.
        const branchSymbols = database.getSymbolsForBranch(branchCatalogKey)
          .filter((symbol) => allSymbolIds.has(symbol.id));
        const allBranchEdges = branchSymbols.flatMap((symbol) => database.getCallees(symbol.id, branchCatalogKey));
        if (allBranchEdges.length > 0) {
          const result = this.scipTypeScriptState.apply(allBranchEdges, branchSymbols);
          database.upsertCallEdgesBatch(result.edges, branchCatalogKey);
          if (result.matchedEdges > 0 || result.ambiguousDefinitions > 0 || result.disagreements > 0) {
            this.logger.info("Applied SCIP TypeScript call graph enrichment", {
              matchedEdges: result.matchedEdges,
              unmatchedOccurrences: result.unmatchedOccurrences,
              ambiguousDefinitions: result.ambiguousDefinitions,
              disagreements: result.disagreements,
            });
          }
        }
      }

      const refreshedStaleCallEdgeFilePaths = Array.from(staleCallEdgeFilePaths)
        .filter(([storedPath]) => changedFilePathSet.has(storedPath))
        .map(([, filePath]) => filePath);
      database.clearStaleCallEdgesForFiles(branchCatalogKey, refreshedStaleCallEdgeFilePaths);

      const removedChunkIds: string[] = [];
      for (const [chunkId] of existingChunks) {
        if (!currentChunkIds.has(chunkId)) {
          removedChunkIds.push(chunkId);
        }
      }
      const removedCount = removedChunkIds.length;
      stats.existingChunks = currentChunkIds.size - stats.totalChunks;
      stats.removedChunks = removedCount;

      this.logger.recordChunksProcessed(currentChunkIds.size);
      this.logger.recordChunksRemoved(removedCount);
      this.logger.info("Chunk analysis complete", {
        pending: stats.totalChunks,
        existing: stats.existingChunks,
        removed: removedCount,
      });

      const recordKnowledgeBaseReuse = (committedChunkIds: ReadonlySet<string>): void => {
        if (!knowledgeBaseReuse || !knowledgeBaseRoots) return;
        const indexed = changedFileDescriptors
          .filter((descriptor) =>
            knowledgeBaseRoots.rootByPath.has(descriptor.storedPath)
            && currentFileHashes.get(descriptor.storedPath) === descriptor.hash
            && knowledgeBaseProcessedPaths.has(descriptor.storedPath)
          )
          .map((descriptor) => ({
            storedPath: descriptor.storedPath,
            hash: descriptor.hash,
            fingerprint: knowledgeBaseReuse.fingerprintFor(descriptor.storedPath),
          }));
        const workspacePackageNames = localModuleResolutionState.workspacePackages.map((entry) => entry.name);
        const isRecordable = (storedPath: string): boolean => {
          if (workspacePackageNames.length === 0 || !isJavaScriptFamilyFilePath(storedPath)) return true;
          const descriptor = allFileDescriptors.get(storedPath);
          if (!descriptor) return false;
          try {
            const content = readFileSync(descriptor.materializedPath, "utf-8");
            return !workspacePackageNames.some((name) => content.includes(name));
          } catch (error: unknown) {
            this.logger.debug("Knowledge-base file not recorded for reuse", {
              path: storedPath,
              error: getErrorMessage(error),
            });
            return false;
          }
        };
        this.publishKnowledgeBaseReuseCache(buildKnowledgeBaseReuseCache({
          previous: knowledgeBaseReuse.cache,
          reused: reusedKnowledgeBaseFiles,
          indexed,
          database,
          branchKey: branchCatalogKey,
          roots: knowledgeBaseRoots,
          currentChunkIds,
          committedChunkIds,
          committedSymbolIds: allSymbolIds,
          isRecordable,
        }));
      };

      if (stats.totalChunks === 0 && removedCount === 0) {
        const removedStoredChunks = this.replaceBranchCatalog(
          store,
          invertedIndex,
          database,
          branchCatalogKey,
          previousBranchChunkIds,
          Array.from(currentChunkIds),
          previousBranchSymbolIds,
          Array.from(allSymbolIds),
        );
        // A store still in the layout older releases wrote in place is published as a
        // generation by this run even when nothing else changed, fingerprinted or not.
        const shouldPublishLegacyPair = !isStructural &&
          inspectVectorPublication(path.join(this.indexPath, "vectors")).layout === "legacy";
        if (backfilledBlameMetadata || shouldPublishLegacyPair || removedStoredChunks) {
          if (!isStructural) requireLoadedCapability(store, "vector store").save();
        }
        if ((removedStoredChunks || keywordTokenizerUpdated) && !isStructural) {
          this.saveInvertedIndex(invertedIndex);
        }
        database.setMetadata(javaScriptParserMetadataKey, JAVASCRIPT_PARSER_VERSION);
        database.setMetadata(swiftParserMetadataKey, SWIFT_PARSER_VERSION);
        database.setMetadata(metalParserMetadataKey, METAL_PARSER_VERSION);
        database.setMetadata(markupParserMetadataKey, MARKUP_PARSER_VERSION);
        database.setMetadata(kotlinParserMetadataKey, KOTLIN_PARSER_VERSION);
        database.setMetadata(rubyParserMetadataKey, RUBY_PARSER_VERSION);
        database.setMetadata(symbolExtractorMetadataKey, SYMBOL_EXTRACTOR_VERSION);
        this.saveBranchCommit(database, indexedCommit);
        if (isStructural) this.saveStructuralIndexMetadata();
        else this.saveIndexMetadata(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
        this.indexCompatibility = { compatible: true };
        if (structuralGeneration) database.setMetadata("index.structuralGeneration", structuralGeneration);
        throwIfOperationAborted(signal);
        database.commitWriteTransaction();
        writeTransactionActive = false;
        if (structuralGeneration) this.publishStructuralKeywordGeneration(invertedIndex, structuralGeneration);
        this.finalizeFailedBatchWriteState(failedProcessing.state, resolvedRetryChunkIds);
        if (scopedRoots) {
          this.replaceScopedFileHashCache(currentFileHashes, scopedRoots);
        } else {
          this.fileHashCache = currentFileHashes;
          this.saveFileHashCache(buildFileDependencyEntries());
        }
        recordKnowledgeBaseReuse(currentChunkIds);
        stats.durationMs = Date.now() - startTime;
        onProgress?.({
          phase: "complete",
          filesProcessed: files.length,
          totalFiles: files.length,
          chunksProcessed: 0,
          totalChunks: 0,
        });
        return stats;
      }

      if (stats.totalChunks === 0) {
        this.replaceBranchCatalog(
          store,
          invertedIndex,
          database,
          branchCatalogKey,
          previousBranchChunkIds,
          Array.from(currentChunkIds),
          previousBranchSymbolIds,
          Array.from(allSymbolIds),
        );
        if (!isStructural) requireLoadedCapability(store, "vector store").save();
        if (!isStructural) this.saveInvertedIndex(invertedIndex);
        database.setMetadata(javaScriptParserMetadataKey, JAVASCRIPT_PARSER_VERSION);
        database.setMetadata(swiftParserMetadataKey, SWIFT_PARSER_VERSION);
        database.setMetadata(metalParserMetadataKey, METAL_PARSER_VERSION);
        database.setMetadata(markupParserMetadataKey, MARKUP_PARSER_VERSION);
        database.setMetadata(kotlinParserMetadataKey, KOTLIN_PARSER_VERSION);
        database.setMetadata(rubyParserMetadataKey, RUBY_PARSER_VERSION);
        database.setMetadata(symbolExtractorMetadataKey, SYMBOL_EXTRACTOR_VERSION);
        this.saveBranchCommit(database, indexedCommit);
        if (isStructural) this.saveStructuralIndexMetadata();
        else this.saveIndexMetadata(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
        this.indexCompatibility = { compatible: true };
        if (structuralGeneration) database.setMetadata("index.structuralGeneration", structuralGeneration);
        throwIfOperationAborted(signal);
        database.commitWriteTransaction();
        writeTransactionActive = false;
        if (structuralGeneration) this.publishStructuralKeywordGeneration(invertedIndex, structuralGeneration);
        this.finalizeFailedBatchWriteState(failedProcessing.state, resolvedRetryChunkIds);
        if (scopedRoots) {
          this.replaceScopedFileHashCache(currentFileHashes, scopedRoots);
        } else {
          this.fileHashCache = currentFileHashes;
          this.saveFileHashCache(buildFileDependencyEntries());
        }
        recordKnowledgeBaseReuse(currentChunkIds);
        stats.durationMs = Date.now() - startTime;
        onProgress?.({
          phase: "complete",
          filesProcessed: files.length,
          totalFiles: files.length,
          chunksProcessed: 0,
          totalChunks: 0,
        });
        return stats;
      }

      onProgress?.({
        phase: "storing",
        filesProcessed: files.length,
        totalFiles: files.length,
        chunksProcessed: stats.indexedChunks,
        totalChunks: stats.totalChunks,
      });

      const branchChunkIds = Array.from(currentChunkIds).filter((chunkId) => {
        const isNewlyFailed = failedChunkIds.has(chunkId) && !retryableChunksWithExistingData.has(chunkId);
        const isForcedFailed = forceScopedReembed && failedForcedChunkIds.has(chunkId);
        return !isNewlyFailed && !isForcedFailed;
      });
      this.replaceBranchCatalog(
        store,
        invertedIndex,
        database,
        branchCatalogKey,
        previousBranchChunkIds,
        branchChunkIds,
        previousBranchSymbolIds,
        Array.from(allSymbolIds),
      );

      if (!isStructural) requireLoadedCapability(store, "vector store").save();
      if (!isStructural) this.saveInvertedIndex(invertedIndex);
      if (structuralGeneration) database.setMetadata("index.structuralGeneration", structuralGeneration);
      throwIfOperationAborted(signal);
      database.commitWriteTransaction();
      writeTransactionActive = false;
      if (structuralGeneration) this.publishStructuralKeywordGeneration(invertedIndex, structuralGeneration);
      this.finalizeFailedBatchWriteState(failedProcessing.state, resolvedRetryChunkIds);
      if (scopedRoots) {
        this.replaceScopedFileHashCache(currentFileHashes, scopedRoots);
      } else {
        this.fileHashCache = currentFileHashes;
        this.saveFileHashCache(buildFileDependencyEntries());
      }
      recordKnowledgeBaseReuse(new Set(branchChunkIds));

      if (this.config.indexing.autoGc && stats.removedChunks > 0) {
        const gcReset = await this.maybeRunOrphanGc();
        if (gcReset) {
          stats.durationMs = Date.now() - startTime;
          stats.warning = gcReset.warning;
          stats.resetCorruptedIndex = true;
          this.logger.recordIndexingEnd();
          this.logger.warn("Indexing ended after resetting corrupted local index during automatic GC", {
            files: stats.totalFiles,
            indexed: stats.indexedChunks,
            existing: stats.existingChunks,
            removed: stats.removedChunks,
            failed: stats.failedChunks,
            tokens: stats.tokensUsed,
            durationMs: stats.durationMs,
          });
          return stats;
        }
      }

      stats.durationMs = Date.now() - startTime;
      if (forceScopedReembed && failedForcedChunkIds.size === 0) {
        database.deleteMetadata(this.getProjectForceReembedMetadataKey());
      }
      if (forceScopedReembed) {
        database.setMetadata(this.getProjectMigrationFinalizedMetadataKey(), "true");
      }
      database.setMetadata(javaScriptParserMetadataKey, JAVASCRIPT_PARSER_VERSION);
      database.setMetadata(swiftParserMetadataKey, SWIFT_PARSER_VERSION);
      database.setMetadata(metalParserMetadataKey, METAL_PARSER_VERSION);
      database.setMetadata(markupParserMetadataKey, MARKUP_PARSER_VERSION);
      database.setMetadata(kotlinParserMetadataKey, KOTLIN_PARSER_VERSION);
      database.setMetadata(rubyParserMetadataKey, RUBY_PARSER_VERSION);
      database.setMetadata(symbolExtractorMetadataKey, SYMBOL_EXTRACTOR_VERSION);
      this.saveBranchCommit(database, indexedCommit);
      if (isStructural) this.saveStructuralIndexMetadata();
      else this.saveIndexMetadata(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
      this.indexCompatibility = { compatible: true };

      this.logger.recordIndexingEnd();
      this.logger.info("Indexing complete", {
        files: stats.totalFiles,
        indexed: stats.indexedChunks,
        existing: stats.existingChunks,
        removed: stats.removedChunks,
        failed: stats.failedChunks,
        tokens: stats.tokensUsed,
        durationMs: stats.durationMs,
      });

      if (stats.failedChunks > 0) {
        stats.failedBatchesPath = this.failedBatchesPath;
      }
      onProgress?.({
        phase: "complete",
        filesProcessed: files.length,
        totalFiles: files.length,
        chunksProcessed: stats.indexedChunks,
        totalChunks: stats.totalChunks,
      });
      return stats;
    } catch (error) {
      failedProcessing.state.writer.cleanup();
      if (writeTransactionActive) {
        try {
          database.rollbackWriteTransaction();
        } catch (rollbackError) {
          this.logger.error("Failed to roll back indexing database transaction", {
            error: getErrorMessage(rollbackError),
          });
        }
      }
      throw error;
    }
  }

  private async getQueryEmbedding(
    query: string,
    provider: EmbeddingProviderInterface,
    signal?: AbortSignal,
    setPhase?: (phase: string) => void | Promise<void>,
    heartbeat?: () => void | Promise<void>,
  ): Promise<number[]> {
    throwIfOperationAborted(signal);
    const now = Date.now();
    const cached = this.queryEmbeddingCache.get(query);

    if (cached && (now - cached.timestamp) < this.queryCacheTtlMs) {
      this.logger.cache("debug", "Query embedding cache hit (exact)", { query: query.slice(0, 50) });
      this.logger.recordQueryCacheHit();
      return cached.embedding;
    }

    const similarMatch = this.findSimilarCachedQuery(query, now);
    if (similarMatch) {
      this.logger.cache("debug", "Query embedding cache hit (similar)", {
        query: query.slice(0, 50),
        similarTo: similarMatch.key.slice(0, 50),
        similarity: similarMatch.similarity.toFixed(3),
      });
      this.logger.recordQueryCacheSimilarHit();
      return similarMatch.embedding;
    }

    this.logger.cache("debug", "Query embedding cache miss", { query: query.slice(0, 50) });
    this.logger.recordQueryCacheMiss();
    const { embedding, tokensUsed } = await provider.embedQuery(query, { signal, setPhase, heartbeat });
    throwIfOperationAborted(signal);
    this.logger.recordEmbeddingApiCall(tokensUsed);

    if (this.queryEmbeddingCache.size >= this.maxQueryCacheSize) {
      const oldestKey = this.queryEmbeddingCache.keys().next().value;
      if (oldestKey) {
        this.queryEmbeddingCache.delete(oldestKey);
      }
    }

    this.queryEmbeddingCache.set(query, { embedding, timestamp: now });
    return embedding;
  }

  private findSimilarCachedQuery(
    query: string,
    now: number
  ): { key: string; embedding: number[]; similarity: number } | null {
    const queryTokens = this.tokenize(query);
    if (queryTokens.size === 0) return null;

    let bestMatch: { key: string; embedding: number[]; similarity: number } | null = null;

    for (const [cachedQuery, { embedding, timestamp }] of this.queryEmbeddingCache) {
      if ((now - timestamp) >= this.queryCacheTtlMs) continue;

      const cachedTokens = this.tokenize(cachedQuery);
      const similarity = this.jaccardSimilarity(queryTokens, cachedTokens);

      if (similarity >= this.querySimilarityThreshold) {
        if (!bestMatch || similarity > bestMatch.similarity) {
          bestMatch = { key: cachedQuery, embedding, similarity };
        }
      }
    }

    return bestMatch;
  }

  private tokenize(text: string): Set<string> {
    return new Set(
      text
        .toLowerCase()
        .replace(/[^\w\s]/g, " ")
        .split(/\s+/)
        .filter(t => t.length > 1)
    );
  }

  private jaccardSimilarity(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 && b.size === 0) return 1;
    if (a.size === 0 || b.size === 0) return 0;

    let intersection = 0;
    for (const token of a) {
      if (b.has(token)) intersection++;
    }

    const union = a.size + b.size - intersection;
    return intersection / union;
  }

  private getBranchPrefilterState(
    database: Database,
    branchChunkIds: Set<string> | null,
  ): {
    hasInitializedBranchCatalog: boolean;
    shouldPrefilterByBranch: boolean;
  } {
    const hasInitializedBranchCatalog = branchChunkIds !== null
      && (database.getAllBranches().length > 0
        || database.getMetadata(this.getCallGraphResolutionMetadataKey()) !== null);
    return {
      hasInitializedBranchCatalog,
      shouldPrefilterByBranch: branchChunkIds !== null
        && (this.config.scope === "global" || hasInitializedBranchCatalog),
    };
  }

  private getBranchReadiness(database: Database): BranchReadiness {
    const branchCatalogKeys = this.getBranchCatalogKeys();
    const allBranches = new Set(database.getAllBranches());
    const activeCatalogKey = this.getBranchCatalogKey();
    const activeCatalogChunkCount = new Set(branchCatalogKeys.flatMap((key) => database.getBranchChunkIds(key))).size;
    // Empty branches have no membership rows. Successful indexing still leaves
    // a branch-scoped migration marker, so absence and known-empty differ.
    const registeredCatalog = allBranches.has(activeCatalogKey)
      || database.getMetadata(this.getCallGraphResolutionMetadataKey()) !== null;

    if (registeredCatalog) {
      if (activeCatalogChunkCount === 0) {
        return {
          state: "empty",
          activeCatalogChunkCount,
          registeredCatalog,
          warning: "The active branch catalog contains no searchable chunks. If sources changed, run index_codebase normally or ocbi index to refresh this branch.",
        };
      }

      return {
        state: "ready",
        activeCatalogChunkCount,
        registeredCatalog,
      };
    }

    for (const legacyCatalogKey of branchCatalogKeys.slice(1)) {
      const legacyChunkCount = database.getBranchChunkIds(legacyCatalogKey).length;
      const legacySymbolCount = database.getBranchSymbolIds(legacyCatalogKey).length;
      if (legacyChunkCount > 0 || legacySymbolCount > 0) {
        return {
          state: "legacy",
          activeCatalogChunkCount,
          registeredCatalog,
          warning: "Using a legacy catalog for this branch. Run index_codebase normally or ocbi index to establish current branch metadata.",
        };
      }
    }

    if (this.config.scope !== "global" && (allBranches.size === 0 || this.currentBranch === "default")) {
      return {
        state: "legacy",
        activeCatalogChunkCount,
        registeredCatalog: false,
        warning: "No branch-specific coverage is established; legacy project retrieval remains available. Run index_codebase normally or ocbi index to establish branch metadata.",
      };
    }

    return {
      state: "missing",
      activeCatalogChunkCount,
      registeredCatalog,
      warning: "No catalog is registered for the active branch. Run index_codebase normally or ocbi index on this branch before searching. Other branches' stored chunks are not current-branch evidence.",
    };
  }

  private searchCandidatesWithAllowedIds<T>(
    initialLimit: number,
    totalCount: number,
    allowedChunkIds: Set<string> | null,
    shouldPrefilter: boolean,
    search: (limit: number) => T[],
    getChunkId: (candidate: T) => string,
  ): T[] {
    const normalizedLimit = Math.max(0, Math.floor(initialLimit));
    if (normalizedLimit === 0) return [];
    if (!shouldPrefilter || !allowedChunkIds) {
      return search(normalizedLimit);
    }

    const targetCount = Math.min(normalizedLimit, allowedChunkIds.size);
    if (targetCount === 0 || totalCount === 0) return [];

    let requestedLimit = Math.min(normalizedLimit, totalCount);
    while (true) {
      const results = search(requestedLimit);
      const allowedResults = results.filter((candidate) => allowedChunkIds.has(getChunkId(candidate)));
      if (
        allowedResults.length >= targetCount
        || results.length < requestedLimit
        || requestedLimit >= totalCount
      ) {
        return allowedResults;
      }

      const nextLimit = Math.min(totalCount, Math.max(requestedLimit + 1, requestedLimit * 2));
      if (nextLimit === requestedLimit) return allowedResults;
      requestedLimit = nextLimit;
    }
  }

  private getTemporalChunkIds(
    database: Database,
    options: Pick<SearchFilterOptions, "blameSince" | "blameUntil"> | undefined,
  ): Set<string> | null {
    if (!options?.blameSince && !options?.blameUntil) return null;

    const since = options.blameSince ? parseBlameTimestamp(options.blameSince, false) : undefined;
    const until = options.blameUntil ? parseBlameTimestamp(options.blameUntil, true) : undefined;
    if (since === null || until === null) {
      return new Set();
    }

    return new Set(database.getChunkIdsByBlameDate(since, until));
  }

  private intersectChunkIdSets(
    first: Set<string> | null,
    second: Set<string> | null,
  ): Set<string> | null {
    if (first === null) return second;
    if (second === null) return first;
    const [smaller, larger] = first.size <= second.size ? [first, second] : [second, first];
    return new Set(Array.from(smaller).filter((chunkId) => larger.has(chunkId)));
  }

  private buildCandidateSnapshot(candidate: RankedCandidate): CandidateSnapshot {
    return {
      id: candidate.id,
      filePath: candidate.metadata.filePath,
      startLine: candidate.metadata.startLine,
      endLine: candidate.metadata.endLine,
      score: candidate.score,
      chunkType: candidate.metadata.chunkType,
      name: candidate.metadata.name,
    };
  }

  private buildCandidateSnapshotList(candidates: RankedCandidate[]): CandidateSnapshot[] {
    return candidates.map((candidate) => this.buildCandidateSnapshot(candidate));
  }

  private searchSemanticCandidates(
    store: VectorStore,
    embedding: number[],
    initialLimit: number,
    branchChunkIds: Set<string> | null,
    shouldPrefilterByBranch: boolean,
    temporalChunkIds: Set<string> | null,
  ): RankedCandidate[] {
    const availableCount = temporalChunkIds?.size ?? store.count();
    if (availableCount === 0) return [];
    const allowedIds = temporalChunkIds === null ? undefined : Array.from(temporalChunkIds);
    return this.searchCandidatesWithAllowedIds(
      Math.min(initialLimit, availableCount),
      availableCount,
      branchChunkIds,
      shouldPrefilterByBranch,
      (requestedLimit) => store.search(embedding, requestedLimit, allowedIds),
      (candidate) => candidate.id,
    );
  }

  async search(
    query: string,
    limit?: number,
    options?: SearchOptions
  ): Promise<SearchResult[]> {
    throwIfOperationAborted(options?.signal);
    const { store, provider, invertedIndex, database, readIssues, compatibility } = await this.ensureInitialized();
    const isStructural = this.config.indexing.mode === "structural";
    throwIfOperationAborted(options?.signal);
    this.requireReadableComponents(readIssues, ...(isStructural ? ["keyword", "database"] as const : ["vectors", "database"] as const));

    if (!isStructural && !compatibility.compatible) {
      throw new Error(
        `${compatibility.reason ?? "Index is incompatible with current embedding provider."} ` +
        `A possible solution is to run index_codebase with force=true to rebuild the index.`
      );
    }

    const searchStartTime = performance.now();

    if ((isStructural ? invertedIndex.getDocumentCount() : requireLoadedCapability(store, "vector store").count()) === 0) {
      this.logger.search("debug", "Search on empty index", { query });
      return [];
    }

    const maxResults = limit ?? this.config.search.maxResults;
    const hybridWeight = options?.hybridWeight ?? this.config.search.hybridWeight;
    const fusionStrategy = this.config.search.fusionStrategy;
    const effectiveHybridWeight = fusionStrategy === "weighted" &&
      readIssues.some((issue) => issue.component === "keyword")
      ? 0
      : hybridWeight;
    const rrfK = this.config.search.rrfK;
    const rerankTopN = this.config.search.rerankTopN;
    const filterByBranch = options?.filterByBranch ?? true;
    const sourceIntent =
      options?.definitionIntent === true ||
      options?.prioritizeSourcePaths === true ||
      classifyQueryIntentRaw(query) === "source";
    const prioritizeSourcePaths = sourceIntent || options?.prioritizeSourcePaths === true;
    const identifierHints = extractIdentifierHints(query);
    const candidateLimit = maxResults * (prioritizeSourcePaths ? 12 : 4);

    this.logger.search("debug", "Starting search", {
      query,
      maxResults,
      hybridWeight: effectiveHybridWeight,
      fusionStrategy,
      rrfK,
      rerankTopN,
      filterByBranch,
    });

    const embeddingStartTime = performance.now();
    const embeddingQuery = stripFilePathHint(query);
    let embedding: number[] | undefined;
    try {
      if (!isStructural) {
        embedding = await this.getQueryEmbedding(
          embeddingQuery,
          requireLoadedCapability(provider, "embedding provider"),
          options?.signal,
          options?.setPhase,
          options?.heartbeat,
        );
      }
    } catch (error) {
      if (isOperationInterruption(error)) throw error;
      throwIfOperationAborted(options?.signal);
      this.logger.warn("Query embedding failed; falling back to keyword-only search", {
        query,
        error: getErrorMessage(error),
        action: "Check the embedding provider configuration and retry search after restoring provider health.",
      });
    }
    const embeddingMs = performance.now() - embeddingStartTime;

    const prefilterStartTime = performance.now();
    let branchChunkIds: Set<string> | null = null;
    let branchSymbolIds: Set<string> | null = null;
    if (filterByBranch && (this.config.scope === "global" || this.currentBranch !== "default")) {
      const branchCatalogKeys = this.getBranchCatalogKeys();
      branchChunkIds = new Set(branchCatalogKeys.flatMap((branchKey) => database.getBranchChunkIds(branchKey)));
      branchSymbolIds = new Set(branchCatalogKeys.flatMap((branchKey) => database.getBranchSymbolIds(branchKey)));
    }
    const temporalChunkIds = this.getTemporalChunkIds(database, options);
    const { hasInitializedBranchCatalog, shouldPrefilterByBranch } =
      this.getBranchPrefilterState(database, branchChunkIds);
    const prefilterMs = performance.now() - prefilterStartTime;

    const vectorStartTime = performance.now();
    const semanticCandidates = embedding
      ? this.searchSemanticCandidates(
          requireLoadedCapability(store, "vector store"),
          embedding,
          candidateLimit,
          branchChunkIds,
          shouldPrefilterByBranch,
          temporalChunkIds,
        )
      : [];
    const vectorMs = performance.now() - vectorStartTime;

    const keywordStartTime = performance.now();
    const keywordCandidates = await this.keywordSearch(
      query,
      candidateLimit,
      this.config.indexing.mode === "structural" ? null : store,
      invertedIndex,
      database,
      branchChunkIds,
      shouldPrefilterByBranch,
      temporalChunkIds,
    );
    const keywordMs = performance.now() - keywordStartTime;

    const isAllowedCandidate = (candidate: RankedCandidate): boolean =>
      matchesHardSearchFilters(candidate, options, this.projectRoot)
      && (options?.definitionIntent !== true || candidate.metadata.documentLocation?.kind !== "pdf");
    const scopedSemanticCandidates = semanticCandidates.filter(isAllowedCandidate);
    const scopedKeywordCandidates = keywordCandidates.filter(isAllowedCandidate);

    if (this.config.scope !== "global" && branchChunkIds && !hasInitializedBranchCatalog) {
      this.logger.search("warn", "Branch prefilter skipped because branch catalog is empty", {
        branch: this.currentBranch,
      });
    }

    const fusionStartTime = performance.now();
    const rankingHybridWeight = embedding === undefined && fusionStrategy === "weighted"
      ? 1
      : effectiveHybridWeight;
    const combined = rankHybridResults(query, scopedSemanticCandidates, scopedKeywordCandidates, {
      fusionStrategy,
      rrfK,
      rerankTopN,
      limit: maxResults,
      hybridWeight: rankingHybridWeight,
      prioritizeSourcePaths,
    });
    const rerankedCombined = await this.rerankCandidatesWithApi(query, combined, {
      definitionIntent: options?.definitionIntent === true,
      hasIdentifierHints: identifierHints.length > 0,
      signal: options?.signal,
      setPhase: options?.setPhase,
      heartbeat: options?.heartbeat,
    });
    throwIfOperationAborted(options?.signal);
    const fusionMs = performance.now() - fusionStartTime;

    const explicitIdentifierLookup = options?.definitionIntent === true || isExplicitIdentifierLookup(query);
    // Structural prose has only a lexical retrieval lane; incidental symbol
    // words must not prepend a synthetic definition-priority lane above it.
    const prioritizeIdentifierLanes = (
      !isStructural || identifierHints.length > 0 || explicitIdentifierLookup
    ) && (
      !sourceIntent || identifierHints.length === 0 || explicitIdentifierLookup
    );
    const rescued = promoteIdentifierMatches(
      query,
      rerankedCombined,
      scopedSemanticCandidates,
      scopedKeywordCandidates,
      database,
      branchChunkIds,
      sourceIntent && prioritizeIdentifierLanes
    );

    const union = unionCandidates(scopedSemanticCandidates, scopedKeywordCandidates);

    const deterministicIdentifierLane = prioritizeIdentifierLanes
      ? buildDeterministicIdentifierPass(query, union, maxResults, sourceIntent)
      : [];

    const identifierLane = prioritizeIdentifierLanes
      ? buildIdentifierDefinitionLane(query, union, maxResults, sourceIntent)
      : [];

    const symbolLane = prioritizeIdentifierLanes
      ? buildSymbolDefinitionLane(
          query,
          database,
          branchChunkIds,
          branchSymbolIds,
          maxResults,
          union,
          sourceIntent,
          options?.definitionIntent === true && (
            (options.directory?.trim().length ?? 0) > 0 ||
            (options.fileType?.trim().length ?? 0) > 0
          ),
        )
      : [];

    const prePrimaryLane = mergeTieredResults(deterministicIdentifierLane, identifierLane, maxResults * 4);
    // An explicit definition lookup can resolve to a symbol whose declaration
    // spans more lines than any indexable chunk. Keep that exact symbol ahead
    // of prefix and semantic matches so it is not pushed beyond maxResults.
    const primaryLane = options?.definitionIntent === true
      ? mergeTieredResults(symbolLane, prePrimaryLane, maxResults * 4)
      : mergeTieredResults(prePrimaryLane, symbolLane, maxResults * 4);
    // Ordinary words can match many declaration names. Balance those promotions
    // against hybrid evidence instead of placing the entire definition lane first.
    const balanceConceptualLanes = primaryLane.length > 0 && rescued.length > 0 &&
      !explicitIdentifierLookup && identifierHints.length === 0 && fusionStrategy === "rrf" && rerankTopN > 0 &&
      scopedSemanticCandidates.length > 0 && scopedKeywordCandidates.length > 0 &&
      !this.config.reranker?.enabled;
    const tiered = balanceConceptualLanes
      ? fuseConceptualLanes(primaryLane, rescued, scopedKeywordCandidates, { rrfK, rerankTopN, limit: maxResults * 4 })
      : mergeTieredResults(primaryLane, rescued, maxResults * 4);
    const hasCodeHints = extractCodeTermHints(query).length > 0 || identifierHints.length > 0;

    const baseFiltered = tiered.filter((r) =>
      matchesSearchFilters(r, options, this.config.search.minScore, this.projectRoot)
    );

    let communityRanked = baseFiltered;
    if (this.config.search.communityBoost > 0) {
      try {
        const sameCommunityCandidateIds = resolveSameCommunityCandidateIds(
          query,
          baseFiltered,
          database,
          this.getBranchCatalogKeys(),
        );
        communityRanked = applyCommunityBoost(
          baseFiltered,
          sameCommunityCandidateIds,
          this.config.search.communityBoost,
        );
      } catch (error) {
        this.logger.search("debug", "Community-aware ranking unavailable; using existing ranking", {
          query,
          error: getErrorMessage(error),
        });
      }
    }

    // Source-path preference must retain text-fallback blocks. Declaration-only
    // eligibility belongs to explicit identifier lookups, not conceptual lanes.
    const implementationOnly = communityRanked.filter((r) =>
      isLikelyImplementationPath(r.metadata.filePath) &&
      (!explicitIdentifierLookup || isImplementationChunkType(r.metadata.chunkType))
    );

    const filtered = (sourceIntent && hasCodeHints && implementationOnly.length > 0
      ? implementationOnly
      : communityRanked
    ).slice(0, maxResults);

    const identifierFallback = (!options?.definitionIntent && filtered.length === 0 && identifierHints.length > 0)
      ? buildSymbolDefinitionLane(query, database, branchChunkIds, branchSymbolIds, maxResults, union, true)
        .filter((r) => matchesSearchFilters(r, options, this.config.search.minScore, this.projectRoot))
        .slice(0, maxResults)
      : [];

    const finalResults = filtered.length > 0 ? filtered : identifierFallback;

    const totalSearchMs = performance.now() - searchStartTime;
    this.logger.recordSearch(totalSearchMs, {
      embeddingMs,
      vectorMs,
      keywordMs,
      fusionMs,
    });
    this.logger.search("info", "Search complete", {
      query,
      results: finalResults.length,
      totalMs: Math.round(totalSearchMs * 100) / 100,
      embeddingMs: Math.round(embeddingMs * 100) / 100,
      vectorMs: Math.round(vectorMs * 100) / 100,
      keywordMs: Math.round(keywordMs * 100) / 100,
      prefilterMs: Math.round(prefilterMs * 100) / 100,
      fusionMs: Math.round(fusionMs * 100) / 100,
    });

    if (options?.trace) {
      options.trace({
        semanticCandidates: this.buildCandidateSnapshotList(scopedSemanticCandidates),
        keywordCandidates: this.buildCandidateSnapshotList(scopedKeywordCandidates),
        hybridCandidates: this.buildCandidateSnapshotList(combined),
        postExternalRerankCandidates: this.buildCandidateSnapshotList(rerankedCombined),
        tieredCandidates: this.buildCandidateSnapshotList(tiered),
        finalCandidates: this.buildCandidateSnapshotList(finalResults),
      });
    }

    const metadataOnly = options?.metadataOnly ?? false;
    const markupContentCache: MarkupChunkContentCache = new Map();

    return Promise.all(
      finalResults.map(async (r) => {
        let content = "";
        let contextStartLine = r.metadata.startLine;
        let contextEndLine = r.metadata.endLine;
        const resolvedFilePath = this.resolveStoredFilePath(r.metadata.filePath);

        if (!metadataOnly && this.config.search.includeContext && r.metadata.documentLocation) {
          content = r.metadata.sourceText ?? "[Extracted PDF text unavailable]";
        } else if (!metadataOnly && this.config.search.includeContext) {
          try {
            const snippet = await this.readChunkContent(
              r.metadata,
              resolvedFilePath,
              options?.contextLines ?? this.config.search.contextLines,
              markupContentCache,
            );
            content = snippet.content;
            contextStartLine = snippet.startLine;
            contextEndLine = snippet.endLine;
          } catch {
            content = isMarkupFilePath(resolvedFilePath)
              ? "[Markup content unavailable; reindex the file]"
              : "[File not accessible]";
          }
        }

        return {
          filePath: resolvedFilePath,
          startLine: contextStartLine,
          endLine: contextEndLine,
          content,
          score: r.score,
          chunkType: r.metadata.chunkType,
          name: r.metadata.name,
          blame: blameFromMetadata(r.metadata),
          documentLocation: r.metadata.documentLocation,
        };
      })
    );
  }

  private async keywordSearch(
    query: string,
    limit: number,
    store: VectorStore | null,
    invertedIndex: InvertedIndex,
    database: Database,
    branchChunkIds: Set<string> | null = null,
    shouldPrefilterByBranch = false,
    temporalChunkIds: Set<string> | null = null,
    indexedMetadata?: ReadonlyMap<string, ChunkMetadata>,
    onCandidateCap?: () => void,
  ): Promise<Array<{ id: string; score: number; metadata: ChunkMetadata }>> {
    const normalizedLimit = Math.max(0, Math.floor(limit));
    if (normalizedLimit === 0) return [];

    const allowedChunkIds = this.intersectChunkIdSets(
      shouldPrefilterByBranch ? branchChunkIds : null,
      temporalChunkIds,
    );
    const nativeScores = indexedMetadata ? invertedIndex.search(query, normalizedLimit) : undefined;
    if (nativeScores && nativeScores.size >= normalizedLimit) onCandidateCap?.();
    const scoreEntries = nativeScores
      ? Array.from(nativeScores).filter(([chunkId]) => !allowedChunkIds || allowedChunkIds.has(chunkId))
      : this.searchCandidatesWithAllowedIds(
          normalizedLimit,
          invertedIndex.getDocumentCount(),
          allowedChunkIds,
          allowedChunkIds !== null,
          (requestedLimit) => Array.from(invertedIndex.search(query, requestedLimit)),
          ([chunkId]) => chunkId,
        );
    const scores = new Map(scoreEntries);

    if (scores.size === 0) {
      return [];
    }

    // Only fetch metadata for chunks returned by BM25 (O(n) where n = result count)
    // instead of getAllMetadata() which fetches ALL chunks in the index
    const metadataMap = indexedMetadata ?? (store
      ? store.getMetadataBatch(Array.from(scores.keys()))
      : new Map(Array.from(scores.keys()).flatMap((chunkId) => {
          const chunk = database.getChunk(chunkId);
          return chunk ? [[chunkId, this.chunkMetadataFromData(chunk)] as const] : [];
        })));

    const results: Array<{ id: string; score: number; metadata: ChunkMetadata }> = [];
    for (const [chunkId, score] of scores) {
      const metadata = metadataMap.get(chunkId);
      if (metadata && score > 0) {
        results.push({ id: chunkId, score, metadata });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, normalizedLimit);
  }

  /** The scope this indexer was initialized with. */
  getConfiguredScope(): "project" | "global" {
    return this.config.scope;
  }

  async getStatus(): Promise<StatusResult> {
    const { store, configuredProviderInfo, database, readIssues, compatibility } = await this.ensureInitialized();
    const failedBatchesCount = this.getFailedBatchesCount();
    const isStructural = this.config.indexing.mode === "structural";
    const vectorCount = store?.count() ?? 0;
    let indexedChunkCount = vectorCount;
    let branchReadiness: BranchReadiness | undefined;
    let migrationRequired: boolean | undefined;
    const statusReadIssues = [...readIssues];
    let startupWarning = "";
    if (!statusReadIssues.some((issue) => issue.component === "database")) {
      try {
        startupWarning = database.getMetadata(STARTUP_WARNING_METADATA_KEY) ?? "";
        branchReadiness = this.getBranchReadiness(database);
        if (isStructural) indexedChunkCount = database.getChunkCount();
        const hasBranchData = branchReadiness.activeCatalogChunkCount > 0
          || (branchReadiness.state === "legacy" && indexedChunkCount > 0);
        migrationRequired = hasBranchData && !this.areBranchMigrationVersionsCurrent(database);
      } catch (error) {
        const message = this.getDatabaseReadIssueMessage();
        statusReadIssues.push(this.createReadIssue("database", message));
        if (!this.readIssues.some((issue) => issue.component === "database")) {
          this.recordReadIssue("database", message, error);
        }
      }
    }
    const readWarning = statusReadIssues.map((issue) => issue.message).join(" ");
    const readinessWarning = (!branchReadiness || branchReadiness.state === "ready" || branchReadiness.state === "legacy")
      ? ""
      : branchReadiness.warning ?? "";
    const checkoutBranch = this.branchNameOverride ? undefined : getBranchOrDefault(this.materializedProjectRoot);
    const checkoutMismatch = checkoutBranch !== undefined && checkoutBranch !== this.currentBranch;
    const checkoutWarning = checkoutMismatch
      ? `This reader targets branch "${this.currentBranch}", but the checkout is "${checkoutBranch}". Restart the host or run index_codebase normally to refresh branch state before relying on retrieval.`
      : "";
    const migrationWarning = migrationRequired
      ? "The active branch requires a storage migration. Run index_codebase normally (force=false) before relying on retrieval."
      : "";
    const warning = [readWarning, startupWarning, readinessWarning, checkoutWarning, migrationWarning]
      .filter((message) => message.length > 0)
      .join(" ");
    const hasBlockingReadIssue = statusReadIssues.some((issue) => issue.blocking);
    const indexed = indexedChunkCount > 0
      && !hasBlockingReadIssue
      && !checkoutMismatch
      && (!branchReadiness || !["missing", "empty"].includes(branchReadiness.state));

    return {
      indexed,
      mode: this.config.indexing.mode,
      branchReadiness,
      migrationRequired,
      vectorCount,
      indexedChunkCount,
      checkoutBranch,
      provider: isStructural ? "none" : configuredProviderInfo?.provider ?? "unavailable",
      model: isStructural ? "structural" : configuredProviderInfo?.modelInfo.model ?? "unavailable",
      indexPath: this.indexPath,
      currentBranch: this.currentBranch,
      baseBranch: this.baseBranch,
      compatibility,
      failedBatchesCount,
      failedBatchesPath: failedBatchesCount > 0 ? this.failedBatchesPath : undefined,
      warning: warning || undefined,
      ...(statusReadIssues.length > 0 ? { readIssues: statusReadIssues } : {}),
    };
  }

  async getIndexFreshness(
    options: IndexOperationOptions & { requireCurrentResolutionDigest?: boolean } = {},
  ): Promise<IndexFreshnessResult> {
    throwIfOperationAborted(options.signal);
    await options.setPhase?.("scanning");
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);
    const { store, database, readIssues, compatibility } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    const blockingReadIssues = readIssues.filter((issue) => issue.blocking);
    if (blockingReadIssues.length > 0) {
      const integrity = blockingReadIssues.find((issue) => issue.integrity)?.integrity;
      return {
        readable: false,
        current: false,
        reason: "unreadable",
        // Only a broken publication adds to the result: other unreadable states keep the three facts.
        ...(integrity ? { integrity, message: blockingReadIssues.map((issue) => issue.message).join(" ") } : {}),
      };
    }
    const indexedCount = this.config.indexing.mode === "structural"
      ? database.getBranchChunkIds(this.getBranchCatalogKey()).length
      : requireLoadedCapability(store, "vector store").count();
    if (indexedCount === 0) {
      return { readable: false, current: false, reason: "missing" };
    }
    if (compatibility && !compatibility.compatible) {
      return { readable: true, current: false, reason: "incompatible" };
    }
    if (this.getFailedBatchesCount() > 0) {
      return { readable: true, current: false, reason: "failed-batches" };
    }

    this.fileHashCache.clear();
    this.loadFileHashCache();
    throwIfOperationAborted(options.signal);
    const includePatterns = [...this.config.include, ...this.config.additionalInclude];
    const { files } = await collectFiles(
      this.materializedProjectRoot,
      includePatterns,
      this.config.exclude,
      this.config.indexing.maxFileSize,
      this.getMaterializedKnowledgeBases(),
      {
        maxDepth: this.config.indexing.maxDepth,
        maxFilesPerDirectory: this.config.indexing.maxFilesPerDirectory,
        includeExcluded: this.config.indexing.includeExcluded,
        protectedPaths: [
          this.indexPathOverride ?? resolveProjectIndexPath(this.projectRoot, this.config.scope, this.host),
          this.indexPath,
        ],
        signal: options.signal,
        heartbeat: options.heartbeat,
      },
      this.config.indexing.includeIgnored ?? [],
    );
    throwIfOperationAborted(options.signal);
    const localModuleResolutionState = this.getLocalModuleResolutionState(files);
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);
    const scipConfig = this.config.indexing.scipTypeScript;
    const currentScipState = await prepareScipTypeScriptEnrichment({
      ...scipConfig,
      materializedProjectRoot: this.materializedProjectRoot,
      relevantFiles: files,
      signal: options.signal,
    });
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);
    const storedScipState = database.getMetadata(this.getScipTypeScriptStateMetadataKey());
    if (
      (scipConfig.enabled || storedScipState !== null)
      && this.getStoredScipTypeScriptFingerprint(database) !== currentScipState.fingerprint
    ) {
      return { readable: true, current: false, reason: "metadata-changed" };
    }
    const storedResolutionHash = database.getMetadata(this.getLocalModuleResolutionConfigMetadataKey());
    // Let an explicit refresh adopt a matching legacy digest under the normal writer
    // lease. Retrieval and status can keep reading the current index in the meantime.
    if (options.requireCurrentResolutionDigest && storedResolutionHash && isRawTextResolutionConfigHash(storedResolutionHash)) {
      return { readable: true, current: false, reason: "migration-required" };
    }
    if (!this.isStoredResolutionConfigCurrent(storedResolutionHash, localModuleResolutionState)) {
      return { readable: true, current: false, reason: "metadata-changed" };
    }
    const currentFileHashes = new Map<string, string>();
    for (const file of files) {
      throwIfOperationAborted(options.signal);
      let hash: string;
      try {
        hash = hashFile(file.path);
      } catch (error) {
        // An unreadable file (OS-level EPERM/EACCES) makes freshness unknowable;
        // treat the index as not-current so the next index_codebase run rebuilds
        // (which skips unreadable files) instead of aborting here.
        this.logger.warn("Skipped unreadable file during freshness check", {
          path: file.path,
          error: getErrorMessage(error),
        });
        return { readable: false, current: false, reason: "unreadable" };
      }
      throwIfOperationAborted(options.signal);
      currentFileHashes.set(this.toStoredFilePath(file.path), hash);
      await options.heartbeat?.();
    }

    const scopedRoots = this.config.scope === "global" ? this.getScopedRoots() : null;
    const cachedFileHashes = scopedRoots
      ? new Map(Array.from(this.fileHashCache).filter(([filePath]) => this.isFileInCurrentScope(filePath, scopedRoots)))
      : this.fileHashCache;
    if (cachedFileHashes.size !== currentFileHashes.size) {
      return { readable: true, current: false, reason: "files-changed" };
    }
    let comparedHashes = 0;
    for (const [filePath, currentHash] of currentFileHashes) {
      throwIfOperationAborted(options.signal);
      if (cachedFileHashes.get(filePath) !== currentHash) {
        return { readable: true, current: false, reason: "files-changed" };
      }
      comparedHashes += 1;
      if (comparedHashes % 256 === 0) await options.heartbeat?.();
    }
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);

    if (!this.areBranchMigrationVersionsCurrent(database)) {
      return { readable: true, current: false, reason: "migration-required" };
    }

    if (isGitRepo(this.materializedProjectRoot)) {
      const currentCommit = await resolveLocalGitCommit(
        this.materializedProjectRoot,
        "HEAD",
        options.signal,
      );
      await options.heartbeat?.();
      throwIfOperationAborted(options.signal);
      if (this.getStoredBranchCommit(database) !== currentCommit) {
        return { readable: true, current: false, reason: "branch-changed" };
      }
    }
    // Current source and valid vectors remain searchable when only keyword reads degrade.
    if (readIssues.length > 0) {
      return { readable: true, current: false, reason: "keyword-index-unreadable" };
    }
    if (this.needsKeywordTokenizerUpgrade(requireLoadedCapability(this.invertedIndex, "keyword index"), database)) {
      return { readable: true, current: false, reason: "keyword-index-outdated" };
    }

    return { readable: true, current: true, reason: "current" };
  }

  async forceIndex(onProgress?: ProgressCallback, options: IndexOperationOptions = {}): Promise<IndexStats> {
    throwIfOperationAborted(options.signal);
    this.assertForceRebuildAllowedOnThisCheckout();
    return this.withIndexMutationLease("force-index", async (recoveredOwners) => {
      throwIfOperationAborted(options.signal);
      await this.ensureInitializedForClear(recoveredOwners);
      throwIfOperationAborted(options.signal);
      const recovery = this.config.indexing.mode === "structural" ? null : this.beginClearRecoveryState();
      await this.clearIndexUnlocked(recovery?.compatibilityDecision, options.signal);
      throwIfOperationAborted(options.signal);
      if (recovery) this.finishClearRecoveryState();
      return this.indexUnlocked(
        onProgress,
        [],
        true,
        options.signal,
        options.setPhase,
        options.heartbeat,
        options.onProviderError,
      );
    }, options.signal);
  }

  /**
   * Initializes the writer for an operation that replaces the whole vector
   * index. A project store's broken publication is then no obstacle: it goes on
   * with an empty store, as the repair does. A global store keeps other
   * projects' vectors, which a clear must read, so there the repair comes first.
   */
  private async ensureInitializedForClear(recoveredOwners: readonly IndexLockOwner[]): Promise<void> {
    if (this.config.scope === "global" || this.config.indexing.mode === "structural") {
      await this.ensureInitializedUnlocked(recoveredOwners);
      return;
    }
    this.vectorRepair = { broken: null };
    try {
      await this.ensureInitializedUnlocked(recoveredOwners);
    } finally {
      this.vectorRepair = null;
    }
  }

  async clearIndex(): Promise<void> {
    this.assertForceRebuildAllowedOnThisCheckout();
    await this.withIndexMutationLease("clear", async (recoveredOwners) => {
      await this.ensureInitializedForClear(recoveredOwners);
      const recovery = this.config.indexing.mode === "structural" ? null : this.beginClearRecoveryState();
      await this.clearIndexUnlocked(recovery?.compatibilityDecision);
    });
  }

  /**
   * Replaces the vector index with an empty one. The empty index is published
   * like any other, so the previous publication stays current, and on disk,
   * if the save fails.
   */
  private publishEmptyVectorStore(store: VectorStore): void {
    store.reset();
    try {
      store.save();
    } catch (error) {
      // The clear did not happen: memory follows what is still published.
      try {
        store.load();
      } catch (loadError) {
        this.logger.warn("Could not reload the vector index after a failed clear", { error: getErrorMessage(loadError) });
      }
      throw error;
    }
    clearVectorIntegrityFailure(path.join(this.indexPath, "vectors"));
  }

  private clearGlobalIndexDataUnlocked(projectRoot = this.projectRoot): void {
    const { store, invertedIndex, database } = this.requireLoadedIndexState();
    const clearedBranchKeys = database.getAllBranches();
    if (this.config.indexing.mode !== "structural") this.publishEmptyVectorStore(requireLoadedCapability(store, "vector store"));
    invertedIndex.clear();
    if (this.config.indexing.mode !== "structural") this.saveInvertedIndex(invertedIndex);

    this.fileHashCache.clear();
    this.saveFileHashCache();

    database.clearAllIndexedData();
    this.deleteBranchCommitMetadata(database, clearedBranchKeys);
    if (this.config.indexing.mode === "structural") {
      this.publishClearedStructuralKeywordCatalog(invertedIndex, database);
    }
    this.clearFailedBatchState();

    database.deleteMetadata("index.version");
    database.deleteMetadata("index.pathStorageVersion");
    database.deleteMetadata("index.embeddingProvider");
    database.deleteMetadata("index.embeddingModel");
    database.deleteMetadata("index.embeddingDimensions");
    database.deleteMetadata("index.embeddingStrategyVersion");
    const projectIdentityHash = this.getProjectIdentityHash(projectRoot);
    database.deleteMetadata(this.getProjectEmbeddingStrategyMetadataKey(projectIdentityHash));
    database.deleteMetadata(this.getProjectForceReembedMetadataKey(projectIdentityHash));
    database.deleteMetadata(this.getLegacyMigrationMetadataKey(projectIdentityHash));
    database.deleteMetadata("index.createdAt");
    database.deleteMetadata("index.updatedAt");

    this.indexCompatibility = this.config.indexing.mode === "structural"
      ? { compatible: true }
      : this.validateIndexCompatibility(this.configuredProviderInfo!);
  }

  private clearGlobalIndexUnlocked(
    projectRoot = this.projectRoot,
    roots = this.getScopedRoots(),
    recoveryDecision?: IndexLockClearRecoveryState["compatibilityDecision"],
  ): void {
    const { store, invertedIndex, database } = this.requireLoadedIndexState();
    if (this.config.indexing.mode === "structural") {
      const projectPrefix = `${this.getProjectIdentityHash(projectRoot)}:`;
      const branchKeys = database.getAllBranches().filter((branchKey) => branchKey.startsWith(projectPrefix));
      const chunkIds = Array.from(new Set(branchKeys.flatMap((branchKey) => database.getBranchChunkIds(branchKey))));
      const symbolIds = Array.from(new Set(branchKeys.flatMap((branchKey) => database.getBranchSymbolIds(branchKey))));
      for (const branchKey of branchKeys) database.clearBranch(branchKey);
      const referencedChunkIds = new Set(database.getReferencedChunkIds(chunkIds));
      const removableChunkIds = chunkIds.filter((chunkId) => !referencedChunkIds.has(chunkId));
      for (const chunkId of removableChunkIds) invertedIndex.removeChunk(chunkId);
      database.deleteChunksByIds(removableChunkIds);
      const referencedSymbolIds = new Set(database.getReferencedSymbolIds(symbolIds));
      const removableSymbolIds = symbolIds.filter((symbolId) => !referencedSymbolIds.has(symbolId));
      database.clearCallEdgeTargetsForSymbols(removableSymbolIds);
      database.gcOrphanSymbols();
      database.gcOrphanCallEdges();
      database.gcOrphanChunks();
      this.deleteBranchCommitMetadata(database, branchKeys);
      this.clearScopedFileHashCache(roots);
      this.publishClearedStructuralKeywordCatalog(invertedIndex, database);
      this.indexCompatibility = { compatible: true };
      return;
    }
    requireLoadedCapability(store, "vector store").load();
    invertedIndex.load();
    this.loadFileHashCache();
    const compatibility = this.checkCompatibility();
    const compatibilityDecision = recoveryDecision ?? (
      compatibility.compatible
        ? "compatible"
        : compatibility.code === IncompatibilityCode.EMBEDDING_STRATEGY_MISMATCH
          ? "embedding-strategy-mismatch"
          : "incompatible"
    );
    const allMetadata = requireLoadedCapability(store, "vector store").getAllMetadata();
    const hasForeignData =
      allMetadata.some(({ metadata }) => !this.isFileInCurrentScope(metadata.filePath, roots)) ||
      this.hasForeignScopedBranchData(projectRoot, roots) ||
      this.hasForeignScopedFileHashData(roots) ||
      this.hasForeignScopedFailedBatches(roots);

    if (compatibilityDecision !== "compatible" && hasForeignData) {
      if (compatibilityDecision === "embedding-strategy-mismatch") {
        this.clearSharedIndexProjectData(requireLoadedCapability(store, "vector store"), invertedIndex, database, roots, projectRoot);
        this.clearScopedFileHashCache(roots);
        this.clearScopedFailedBatches(roots);
        const projectIdentityHash = this.getProjectIdentityHash(projectRoot);
        database.setMetadata(this.getProjectForceReembedMetadataKey(projectIdentityHash), "true");
        database.deleteMetadata(this.getProjectEmbeddingStrategyMetadataKey(projectIdentityHash));
        database.deleteMetadata(this.getProjectMigrationFinalizedMetadataKey(projectIdentityHash));
        if (projectRoot === this.projectRoot) {
          this.indexCompatibility = { compatible: true };
        }
        return;
      }

      throw new Error(
        `Global index compatibility reset is unsafe because the shared index contains files from other projects. ` +
        `The current global index cannot be force-rebuilt for ${projectRoot} without deleting other repositories' indexed data. ` +
        `Use scope="project" for isolated rebuilds, or manually delete the shared global index if you intend to rebuild all projects.`
      );
    }

    if (!hasForeignData) {
      this.clearGlobalIndexDataUnlocked(projectRoot);
      return;
    }

    this.clearSharedIndexProjectData(requireLoadedCapability(store, "vector store"), invertedIndex, database, roots, projectRoot);
    this.clearScopedFileHashCache(roots);
    this.clearScopedFailedBatches(roots);
    if (projectRoot === this.projectRoot) {
      this.indexCompatibility = compatibility;
    }
  }

  private async clearIndexUnlocked(
    recoveryDecision?: IndexLockClearRecoveryState["compatibilityDecision"],
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfOperationAborted(signal);
    const { store, invertedIndex, database } = this.requireLoadedIndexState();

    if (this.config.scope === "global") {
      throwIfOperationAborted(signal);
      this.clearGlobalIndexUnlocked(this.projectRoot, this.getScopedRoots(), recoveryDecision);
      throwIfOperationAborted(signal);
      return;
    }

    this.assertForceRebuildAllowedOnThisCheckout();
    if (!this.isProjectOwnedIndexPath()) {
      throw new Error(
        "Project-scoped force rebuild is unsafe while using an inherited worktree index. " +
        "Create a local project config boundary before clearing the index."
      );
    }

    const clearedBranchKeys = database.getAllBranches();
    if (this.config.indexing.mode !== "structural") this.publishEmptyVectorStore(requireLoadedCapability(store, "vector store"));
    invertedIndex.clear();
    if (this.config.indexing.mode !== "structural") {
      this.saveInvertedIndex(invertedIndex);
    }

    this.fileHashCache.clear();
    throwIfOperationAborted(signal);
    await this.removeProjectRuntimeStateArtifacts();
    throwIfOperationAborted(signal);

    // cannot reuse stale chunks, symbols, or embeddings from a prior provider.
    database.clearAllIndexedData();
    this.deleteBranchCommitMetadata(database, clearedBranchKeys);
    if (this.config.indexing.mode === "structural") {
      this.publishClearedStructuralKeywordCatalog(invertedIndex, database);
    }

    database.deleteMetadata("index.version");
    database.deleteMetadata("index.pathStorageVersion");
    database.deleteMetadata("index.embeddingProvider");
    database.deleteMetadata("index.embeddingModel");
    database.deleteMetadata("index.embeddingDimensions");
    database.deleteMetadata("index.embeddingStrategyVersion");
    database.deleteMetadata(this.getProjectEmbeddingStrategyMetadataKey());
    database.deleteMetadata(this.getProjectForceReembedMetadataKey());
    database.deleteMetadata(this.getLegacyMigrationMetadataKey());
    database.deleteMetadata("index.createdAt");
    database.deleteMetadata("index.updatedAt");

    this.indexCompatibility = this.config.indexing.mode === "structural"
      ? { compatible: true }
      : this.validateIndexCompatibility(this.configuredProviderInfo!);
    throwIfOperationAborted(signal);
  }

  /**
   * Rebuilds a broken vector index from the embeddings the database stores for
   * every chunk the branch catalogs name. Nothing is embedded again and the
   * database is only read. A store whose vector index loads is left alone, and
   * so is one whose database cannot be read: that is `unsupported`, with the
   * recovery to use. When a chunk has no stored embedding the rebuild publishes
   * nothing, unless `allowPartial` accepts a vector index without those chunks.
   */
  async repairVectorStore(
    options: IndexOperationOptions & { allowPartial?: boolean } = {},
  ): Promise<VectorRepairResult> {
    throwIfOperationAborted(options.signal);
    if (this.config.indexing.mode === "structural") {
      return {
        outcome: "unsupported",
        storePath: this.indexPath,
        catalogChunks: 0,
        restoredChunks: 0,
        missingChunks: 0,
        message: "A structural index has no vector index to repair.",
      };
    }
    const result: VectorRepairResult = {
      outcome: "healthy",
      storePath: this.indexPath,
      catalogChunks: 0,
      restoredChunks: 0,
      missingChunks: 0,
    };
    try {
      return await this.withIndexMutationLease("recovery", async (recoveredOwners) => {
        throwIfOperationAborted(options.signal);
        if (this.initializationPromise) await this.initializationPromise;
        result.storePath = this.indexPath;
        // A writer resets a project store whose database is corrupt. The repair reads the store
        // itself first: a vector index that loads is left as it is without a writer ever
        // initializing, and an unreadable database stops the repair before anything changes.
        const providerInfo = await this.probeStoreForVectorRepair(result);
        // Finishing an interrupted clear removes what is indexed. That is an index run's to do:
        // the repair stops, and its failure leaves the interrupted owner's marker for that run.
        const interruptedClears = recoveredOwners.filter(
          (owner) => this.recoveryFinishesClear(owner) || this.hasUnknownLegacyForceIndexClear(owner),
        );
        if (interruptedClears.length > 0) {
          const refused = interruptedClears
            .map((owner) => ({ owner, refusal: this.getInterruptedRecoveryRefusal(owner, providerInfo) }))
            .find(({ refusal }) => refusal !== null);
          const { owner, refusal } = refused ?? { owner: interruptedClears[0], refusal: null };
          const command = (name: string): string => ["ocbi", name, "--host", this.host, "--project", this.projectRoot]
            .map(quoteShellWord).join(" ");
          const unlock = `\`${command("unlock")}\` shows the lock and the markers that block the next run.`;
          let recovery: string;
          if (result.broken && this.config.scope === "global") {
            // A global clear reads the other projects' vectors, so the writer loads them before
            // it reaches the clear: whatever the lease says, the vector index comes first.
            recovery = "The vector index is broken as well, and on a global store an index run stops at it before it reaches the clear. " +
              `${this.getFullRebuildGuidance()} ` +
              (refusal
                ? `Restoring the vector index alone leaves the clear pending, and an index run does not finish it then either. ${refusal} ${unlock}`
                : "Restoring the vector index alone leaves the clear pending for the next index run, which finishes it.");
          } else if (refusal) {
            recovery = `An index run does not finish it either. ${refusal} ${unlock}`;
          } else {
            recovery = `The next index run finishes it and indexes the project again: \`${command("index")}\`.`;
          }
          throw new VectorRepairBlockedError(
            `An earlier ${owner.operation} of this store (pid ${owner.pid}) stopped while it was clearing the index, ` +
            `and a repair does not finish a clear. Nothing was changed. ${recovery}`,
          );
        }
        // An interrupted writer's other leftovers are a writer's to recover, whatever the vectors say.
        if (!result.broken && recoveredOwners.length === 0) {
          // Another process may have published since this one loaded the store, and the lease
          // records the store as it is now: what is loaded goes, so the next use reads it again.
          this.resetLoadedIndexState(this.initializationMode === "reader");
          return result;
        }

        const repair: NonNullable<Indexer["vectorRepair"]> = { broken: null, keepArtifacts: true };
        this.vectorRepair = repair;
        try {
          this.resetLoadedIndexState(this.initializationMode === "reader");
          await this.initializeOnce("writer", recoveredOwners, { skipAutoGc: true });
        } finally {
          this.vectorRepair = null;
        }
        if (!repair.broken) {
          delete result.broken;
          return result;
        }
        result.broken = repair.broken;
        try {
          return await this.rebuildBrokenVectorStore(result, options);
        } finally {
          // Without a new publication the loaded store is an empty stand-in for the broken one.
          if (result.outcome !== "repaired") this.resetLoadedIndexState();
        }
      }, options.signal);
    } catch (error) {
      if (!(error instanceof VectorRepairBlockedError)) throw error;
      return { ...result, outcome: "unsupported", message: error.message };
    }
  }

  /**
   * Reads the vector publication and opens the database read-only, changing
   * nothing but the integrity record. Notes a broken publication in `result`,
   * and throws when the database gives the repair nothing to work with.
   */
  private async probeStoreForVectorRepair(result: VectorRepairResult): Promise<ConfiguredProviderInfo> {
    const providerInfo = await resolveConfiguredEmbeddingProvider(this.config);
    if (!providerInfo) {
      throw new Error(
        "No embedding provider available. Configure OpenAI, Google, Ollama, or a custom OpenAI-compatible endpoint."
      );
    }
    const storePath = path.join(this.indexPath, "vectors");
    const dbPath = path.join(this.indexPath, "codebase.db");
    const publication = inspectVectorPublication(storePath);
    let broken: IndexIntegrityIssue | null = null;
    if (publication.layout !== "absent") {
      try {
        new VectorStore(storePath, providerInfo.modelInfo.dimensions).load();
        clearVectorIntegrityFailure(storePath);
      } catch (error) {
        if (!(error instanceof VectorIntegrityError)) throw error;
        broken = this.rememberVectorIntegrityFailure(storePath, publication, error);
        if (!broken) throw error;
        result.broken = broken;
      }
    }

    const rebuild = this.getFullRebuildGuidance();
    if (!existsSync(dbPath)) {
      if (!broken) return providerInfo;
      throw new VectorRepairBlockedError(
        `The store has no index database (${dbPath}), so there are no stored embeddings to rebuild the vector index from. ` +
        `Nothing was changed. ${rebuild}`,
      );
    }
    let database: Database;
    try {
      database = Database.openReadOnly(dbPath);
    } catch (error) {
      // An ordinary index run stops at a broken vector index before it reaches the database,
      // so with both unreadable only the full rebuild is left.
      throw new VectorRepairBlockedError(
        `The index database ${dbPath} could not be read (${getErrorMessage(error)}), so ` +
        (broken
          ? `the stored embeddings cannot rebuild the vector index. Nothing was changed. ${rebuild}`
          : `the store cannot be checked against it; the vector index itself loads. Nothing was changed. ${this.getDatabaseReadIssueMessage()}`),
        { cause: error },
      );
    }
    database.close();
    return providerInfo;
  }

  private async rebuildBrokenVectorStore(
    result: VectorRepairResult,
    options: IndexOperationOptions & { allowPartial?: boolean },
  ): Promise<VectorRepairResult> {
    const { store, database, configuredProviderInfo } = this.requireLoadedIndexState();
    const vectorStore = requireLoadedCapability(store, "vector store");
    const rebuild = this.getFullRebuildGuidance();

    const compatibility = this.checkCompatibility();
    if (!compatibility.compatible) {
      result.outcome = "unsupported";
      result.message = "The stored embeddings do not match the configured embedding provider or model " +
        `(${compatibility.reason ?? "incompatible index"}), so they cannot rebuild the vector index. ` +
        rebuild;
      return result;
    }

    const dimensions = requireLoadedCapability(configuredProviderInfo, "embedding provider configuration").modelInfo.dimensions;
    const chunkIds = Array.from(new Set(database.getAllBranches().flatMap((branchKey) => database.getBranchChunkIds(branchKey))));
    result.catalogChunks = chunkIds.length;
    if (chunkIds.length === 0 && database.getChunkCount() > 0) {
      result.outcome = "unsupported";
      result.message = "The database names no branch catalog for its chunks, so it does not say which vectors the index held. " +
        rebuild;
      return result;
    }

    vectorStore.reset();
    let batch: Array<{ id: string; vector: number[]; metadata: ChunkMetadata }> = [];
    const flush = (): void => {
      if (batch.length > 0) vectorStore.addBatch(batch);
      batch = [];
    };
    for (const [index, chunkId] of chunkIds.entries()) {
      if (index % 256 === 0) {
        await options.heartbeat?.();
        throwIfOperationAborted(options.signal);
      }
      const chunk = database.getChunk(chunkId);
      const embedding = chunk ? database.getEmbedding(chunk.contentHash) : null;
      if (!chunk || !embedding || embedding.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT) {
        result.missingChunks += 1;
        continue;
      }
      batch.push({
        id: chunkId,
        vector: Array.from(bufferToFloat32Array(embedding)),
        metadata: this.chunkMetadataFromData(chunk),
      });
      result.restoredChunks += 1;
      if (batch.length >= 256) flush();
    }
    flush();

    if (result.missingChunks > 0 && !options.allowPartial) {
      result.outcome = "incomplete";
      result.message = `${result.missingChunks} of ${result.catalogChunks} chunks have no chunk row or stored embedding, ` +
        "so the vector index cannot be rebuilt completely without re-embedding. Nothing was changed. " +
        `Run \`${this.getVectorRepairCommand()} --allow-partial\` to restore the ${result.restoredChunks} chunks that have both ` +
        `and leave the others out of search until their files change. Otherwise: ${rebuild}`;
      return result;
    }
    throwIfOperationAborted(options.signal);
    vectorStore.save();
    clearVectorIntegrityFailure(path.join(this.indexPath, "vectors"));
    result.outcome = "repaired";
    this.logger.info("Rebuilt the vector index from stored embeddings", {
      catalogChunks: result.catalogChunks,
      restoredChunks: result.restoredChunks,
      missingChunks: result.missingChunks,
    });
    return result;
  }

  async healthCheck(options: IndexOperationOptions = {}): Promise<HealthCheckResult> {
    throwIfOperationAborted(options.signal);
    return this.withIndexMutationLease("health-check", async (recoveredOwners) => {
      throwIfOperationAborted(options.signal);
      await this.ensureInitializedUnlocked(recoveredOwners);
      throwIfOperationAborted(options.signal);
      return this.healthCheckUnlocked(options);
    }, options.signal);
  }

  private async healthCheckUnlocked(options: IndexOperationOptions = {}): Promise<HealthCheckResult> {
    throwIfOperationAborted(options.signal);
    const { store, invertedIndex, database } = this.requireLoadedIndexState();

    this.logger.gc("info", "Starting health check");

    const allMetadata = this.config.indexing.mode === "structural"
      ? Array.from(new Set(this.getBranchCatalogKeys().flatMap((key) => database.getBranchChunkIds(key))))
          .flatMap((chunkId) => {
            const chunk = database.getChunk(chunkId);
            return chunk ? [{ key: chunkId, metadata: this.chunkMetadataFromData(chunk) }] : [];
          })
      : requireLoadedCapability(store, "vector store").getAllMetadata();
    throwIfOperationAborted(options.signal);
    const filePathsToChunkKeys = new Map<string, string[]>();

    for (const [index, { key, metadata }] of allMetadata.entries()) {
      throwIfOperationAborted(options.signal);
      const existing = filePathsToChunkKeys.get(metadata.filePath) || [];
      existing.push(key);
      filePathsToChunkKeys.set(metadata.filePath, existing);
      if ((index + 1) % 256 === 0) await options.heartbeat?.();
    }
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);

    const missingStoredFilePaths: string[] = [];
    const missingChunkKeys: string[] = [];
    const chunkKeysByRemovedFile = new Map<string, string[]>();

    for (const [filePath, chunkKeys] of filePathsToChunkKeys) {
      throwIfOperationAborted(options.signal);
      if (!existsSync(this.toMaterializedFilePath(filePath))) {
        chunkKeysByRemovedFile.set(filePath, chunkKeys);
        for (const key of chunkKeys) {
          missingChunkKeys.push(key);
        }
        missingStoredFilePaths.push(filePath);
      }
    }
    throwIfOperationAborted(options.signal);

    const branchCatalogKeys = this.getBranchCatalogKeys();
    const structuralHealthGeneration = this.config.indexing.mode === "structural" && missingChunkKeys.length > 0
      ? hashContent(`${Date.now()}:${Math.random()}:structural-health`)
      : null;
    if (structuralHealthGeneration) {
      // Publish the intended SQLite generation before mutating either catalog.
      // Any interruption until the matching BM25 publication leaves readers
      // conservatively blocked instead of accepting stale keyword postings.
      database.setMetadata("index.structuralGeneration", structuralHealthGeneration);
    }
    for (const branchKey of branchCatalogKeys) {
      throwIfOperationAborted(options.signal);
      database.deleteBranchChunksForBranch(branchKey, missingChunkKeys);
      await options.heartbeat?.();
    }
    const referencedChunkKeys = new Set(database.getReferencedChunkIds(missingChunkKeys));
    throwIfOperationAborted(options.signal);
    const removedChunkKeys = missingChunkKeys.filter((key) => !referencedChunkKeys.has(key));

    if (removedChunkKeys.length > 0) {
      if (this.config.indexing.mode !== "structural") {
        this.rebuildVectorStoreExcludingChunkIds(requireLoadedCapability(store, "vector store"), database, removedChunkKeys);
      }
      for (const key of removedChunkKeys) {
        invertedIndex.removeChunk(key);
      }
      database.deleteChunksByIds(removedChunkKeys);
      throwIfOperationAborted(options.signal);
    }

    const missingSymbolIds = Array.from(new Set(
      missingStoredFilePaths.flatMap((filePath) =>
        database.getSymbolsByFile(filePath).map((symbol) => symbol.id)
      )
    ));
    for (const branchKey of branchCatalogKeys) {
      throwIfOperationAborted(options.signal);
      database.deleteBranchSymbolsForBranch(branchKey, missingSymbolIds);
      await options.heartbeat?.();
    }
    const referencedSymbolIds = new Set(database.getReferencedSymbolIds(missingSymbolIds));
    throwIfOperationAborted(options.signal);
    const removedSymbolIds = missingSymbolIds.filter((symbolId) => !referencedSymbolIds.has(symbolId));
    database.clearCallEdgeTargetsForSymbols(removedSymbolIds);

    const removedChunkKeySet = new Set(removedChunkKeys);
    const removedStoredFilePaths = missingStoredFilePaths.filter((filePath) =>
      (chunkKeysByRemovedFile.get(filePath) ?? []).some((key) => removedChunkKeySet.has(key))
    );

    const removedCount = removedChunkKeys.length;

    if (removedCount > 0) {
      if (this.config.indexing.mode !== "structural") requireLoadedCapability(store, "vector store").save();
      if (this.config.indexing.mode !== "structural") this.saveInvertedIndex(invertedIndex);
      throwIfOperationAborted(options.signal);
    }

    let gcOrphanEmbeddings: number;
    let gcOrphanChunks: number;
    let gcOrphanSymbols: number;
    let gcOrphanCallEdges: number;

    try {
      throwIfOperationAborted(options.signal);
      gcOrphanEmbeddings = database.gcOrphanEmbeddings();
      throwIfOperationAborted(options.signal);
      gcOrphanChunks = database.gcOrphanChunks();
      throwIfOperationAborted(options.signal);
      gcOrphanSymbols = database.gcOrphanSymbols();
      throwIfOperationAborted(options.signal);
      gcOrphanCallEdges = database.gcOrphanCallEdges();
      throwIfOperationAborted(options.signal);
      // Repairs branch call-edge rows orphaned before the delete triggers queued them.
      database.gcUnreachableBranchCallEdges();
      throwIfOperationAborted(options.signal);
    } catch (error) {
      if (isOperationInterruption(error)) throw error;
      throwIfOperationAborted(options.signal);
      if (!(await this.tryResetCorruptedIndex("running index health check", error))) {
        throw error;
      }

      await this.initializeUnlocked("writer", [], { skipAutoGc: true });

      return {
        removed: 0,
        filePaths: [],
        gcOrphanEmbeddings: 0,
        gcOrphanChunks: 0,
        gcOrphanSymbols: 0,
        gcOrphanCallEdges: 0,
        resetCorruptedIndex: true,
        warning: this.getCorruptedIndexWarning(path.join(this.indexPath, "codebase.db")),
      };
    }

    this.logger.recordGc(removedCount, gcOrphanChunks, gcOrphanEmbeddings);
    if (structuralHealthGeneration) {
      this.publishStructuralKeywordGeneration(invertedIndex, structuralHealthGeneration);
    }
    this.logger.gc("info", "Health check complete", {
      removedStale: removedCount,
      orphanEmbeddings: gcOrphanEmbeddings,
      orphanChunks: gcOrphanChunks,
      removedFiles: removedStoredFilePaths.length,
    });

    return {
      removed: removedCount,
      filePaths: removedStoredFilePaths.map((filePath) => this.resolveStoredFilePath(filePath)),
      gcOrphanEmbeddings,
      gcOrphanChunks,
      gcOrphanSymbols,
      gcOrphanCallEdges,
    };
  }

  async retryFailedBatches(): Promise<{ succeeded: number; failed: number; remaining: number }> {
    if (this.config.indexing.mode === "structural") {
      return { succeeded: 0, failed: 0, remaining: 0 };
    }
    return this.withIndexMutationLease("retry-failed-batches", async (recoveredOwners) => {
      await this.ensureInitializedUnlocked(recoveredOwners);
      return this.retryFailedBatchesUnlocked();
    });
  }

  private async retryFailedBatchesUnlocked(): Promise<{ succeeded: number; failed: number; remaining: number }> {
    const { store, provider, invertedIndex, database, configuredProviderInfo } = this.requireLoadedIndexState();
    const maxChunkTokens = getSafeEmbeddingChunkTokenLimit(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
    const providerRateLimits = this.getProviderRateLimits(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration").provider);
    const roots = this.config.scope === "global" ? this.getScopedRoots() : null;
    const shouldProcessFailedPath = (filePath: string | null): boolean =>
      filePath === null || !this.isStoredPathExcluded(filePath);
    const failedProcessing = this.prepareFailedBatchProcessing(roots, shouldProcessFailedPath);

    if (failedProcessing.latestById.size === 0) {
      this.finalizeFailedBatchWriteState(failedProcessing.state);
      return { succeeded: 0, failed: 0, remaining: 0 };
    }

    const queue = new PQueue({ concurrency: 1 });
    const rateLimitState: EmbeddingRateLimitState = { backoffMs: 0 };
    let succeeded = 0;
    let failed = 0;

    try {
      const retryableChunks = this.iterateLatestFailedChunks(
        failedProcessing.latestById,
        roots,
        shouldProcessFailedPath,
        maxChunkTokens,
      );
      for (const retryBatch of iterateOrderedFileBatches(
        retryableChunks,
        ({ chunk }) => Buffer.byteLength(chunk.content, "utf-8"),
        this.fileBatchLimits,
      )) {
        const chunks = retryBatch.map(({ chunk }) => chunk);
        const attemptCounts = new Map(retryBatch.map(({ chunk, attemptCount }) => [chunk.id, attemptCount]));
        // Restore chunk rows that a recovery health check may have collected
        // as orphans: a failed chunk checkpointed before its embedding has a
        // committed SQLite row but no branch association until it succeeds.
        this.restoreMissingChunkRows(database, chunks);
        const batchResult = await this.processPendingChunkBatch(chunks, {
          store: requireLoadedCapability(store, "vector store"),
          provider: requireLoadedCapability(provider, "embedding provider"),
          invertedIndex,
          database,
          configuredProviderInfo: requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"),
          queue,
          providerRateLimits,
          rateLimitState,
          failedState: failedProcessing.state,
          attemptCounts,
          forceReembed: false,
          reuseCachedEmbeddings: false,
          incrementRepeatedFailures: false,
          forceSingleItemBatches: true,
          onSucceeded: (succeededChunks) => {
            database.addChunksToBranchBatch(
              this.getBranchCatalogKey(),
              succeededChunks.map((chunk) => chunk.id),
            );
          },
        });
        succeeded += batchResult.indexedChunks;
        failed += batchResult.failedChunks;
      }

      this.finalizeFailedBatchWriteState(failedProcessing.state);
    } catch (error) {
      failedProcessing.state.writer.cleanup();
      throw error;
    }

    const remaining = this.getFailedBatchesCount();
    if (succeeded > 0) {
      requireLoadedCapability(store, "vector store").save();
      this.saveInvertedIndex(invertedIndex);
    }

    if (roots && succeeded > 0 && remaining === 0 && this.hasProjectForceReembedPending()) {
      const migrationFinalized =
        database.getMetadata(this.getProjectMigrationFinalizedMetadataKey()) === "true";
      if (migrationFinalized) {
        database.deleteMetadata(this.getProjectForceReembedMetadataKey());
        this.saveIndexMetadata(requireLoadedCapability(configuredProviderInfo, "embedding provider configuration"));
        this.indexCompatibility = { compatible: true };
      }
    }

    return { succeeded, failed, remaining };
  }

  getFailedBatchesCount(): number {
    const roots = this.config.scope === "global" ? this.getScopedRoots() : null;
    const latestById = new Map<string, FailedChunkRecordMetadata>();
    for (const batch of this.loadSerializedFailedBatches()) {
      for (const rawChunk of batch.chunks) {
        const filePath = getPendingChunkFilePath(rawChunk);
        if (roots && (filePath === null || !this.isFileInCurrentScope(filePath, roots))) {
          continue;
        }
        const chunkId = getPendingChunkId(rawChunk);
        if (!chunkId) {
          continue;
        }
        const existing = latestById.get(chunkId);
        if (!existing || batch.attemptCount >= existing.attemptCount) {
          latestById.set(chunkId, {
            attemptCount: batch.attemptCount,
            error: batch.error,
            lastAttempt: batch.lastAttempt,
            chunks: [rawChunk],
          });
        }
      }
    }
    return new Set(Array.from(latestById.values(), getFailedBatchGroupKey)).size;
  }

  getCurrentBranch(): string {
    return this.currentBranch;
  }

  getBaseBranch(): string {
    return this.baseBranch;
  }

  refreshBranchInfo(): void {
    const previousBranch = this.currentBranch;
    if (isGitRepo(this.materializedProjectRoot)) {
      this.currentBranch = this.branchNameOverride ?? getBranchOrDefault(this.materializedProjectRoot);
      this.baseBranch = getBaseBranch(this.materializedProjectRoot);
    } else {
      this.currentBranch = "default";
      this.baseBranch = "default";
    }

    if (this.currentBranch !== previousBranch) {
      this.refreshRuntimeArtifactPaths();
      this.localModuleResolutionConfigHash = null;
      this.fileHashCache.clear();
      this.loadFileHashCache();
    }
  }

  async getDatabaseStats(): Promise<{ embeddingCount: number; chunkCount: number; branchChunkCount: number; branchCount: number } | null> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    return database.getStats();
  }

  getLogger(): Logger {
    return this.logger;
  }

  async findSimilar(
    code: string,
    limit: number = this.config.search.maxResults,
    options?: {
      fileType?: string;
      directory?: string;
      chunkType?: string;
      excludeFile?: string;
      filterByBranch?: boolean;
      blameSince?: string;
      blameUntil?: string;
      signal?: AbortSignal;
      setPhase?: (phase: string) => void | Promise<void>;
      heartbeat?: () => void | Promise<void>;
    }
  ): Promise<SearchResult[]> {
    if (this.config.indexing.mode === "structural") {
      throw new UnsupportedIndexOperationError(
        "find_similar is unavailable when indexing.mode is 'structural' because semantic embeddings are not built. Switch to 'hybrid' mode for semantic similarity.",
      );
    }
    throwIfOperationAborted(options?.signal);
    const { store, provider, database, readIssues, compatibility } = await this.ensureInitialized();
    throwIfOperationAborted(options?.signal);
    this.requireReadableComponents(readIssues, "vectors", "database");

    if (!compatibility.compatible) {
      throw new Error(
        `${compatibility.reason ?? "Index is incompatible with current embedding provider."} ` +
        `Run index_codebase with force=true to rebuild the index.`
      );
    }

    const searchStartTime = performance.now();

    if (requireLoadedCapability(store, "vector store").count() === 0) {
      this.logger.search("debug", "Find similar on empty index");
      return [];
    }

    const filterByBranch = options?.filterByBranch ?? true;
    const excludedStoredFile = options?.excludeFile
      ? this.toStoredFilePath(options.excludeFile)
      : undefined;

    this.logger.search("debug", "Starting find similar", {
      codeLength: code.length,
      limit,
      filterByBranch,
    });

    const embeddingStartTime = performance.now();
    const { embedding, tokensUsed } = await requireLoadedCapability(provider, "embedding provider").embedDocument(code, {
      signal: options?.signal,
      setPhase: options?.setPhase,
      heartbeat: options?.heartbeat,
    });
    throwIfOperationAborted(options?.signal);
    const embeddingMs = performance.now() - embeddingStartTime;
    this.logger.recordEmbeddingApiCall(tokensUsed);

    const prefilterStartTime = performance.now();
    let branchChunkIds: Set<string> | null = null;
    if (filterByBranch && (this.config.scope === "global" || this.currentBranch !== "default")) {
      branchChunkIds = new Set(
        this.getBranchCatalogKeys().flatMap((branchKey) => database.getBranchChunkIds(branchKey))
      );
    }
    const temporalChunkIds = this.getTemporalChunkIds(database, options);
    const { hasInitializedBranchCatalog, shouldPrefilterByBranch } =
      this.getBranchPrefilterState(database, branchChunkIds);
    const prefilterMs = performance.now() - prefilterStartTime;

    const vectorStartTime = performance.now();
    const semanticCandidates = this.searchSemanticCandidates(
      requireLoadedCapability(store, "vector store"),
      embedding,
      limit * 2,
      branchChunkIds,
      shouldPrefilterByBranch,
      temporalChunkIds,
    );
    const vectorMs = performance.now() - vectorStartTime;

    if (this.config.scope !== "global" && branchChunkIds && !hasInitializedBranchCatalog) {
      this.logger.search("warn", "Branch prefilter skipped because branch catalog is empty", {
        branch: this.currentBranch,
      });
    }

    const rerankTopN = this.config.search.rerankTopN;

    const ranked = rankSemanticOnlyResults(code, semanticCandidates, {
      rerankTopN,
      limit,
      prioritizeSourcePaths: false,
    });

    const filtered = ranked.filter((r) => {
      if (r.score < this.config.search.minScore) return false;

      if (excludedStoredFile) {
        if (r.metadata.filePath === excludedStoredFile) return false;
      }

      return matchesHardSearchFilters(r, options, this.projectRoot);
    }).slice(0, limit);

    const totalSearchMs = performance.now() - searchStartTime;
    this.logger.recordSearch(totalSearchMs, {
      embeddingMs,
      vectorMs,
      keywordMs: 0,
      fusionMs: 0,
    });
    this.logger.search("info", "Find similar complete", {
      codeLength: code.length,
      results: filtered.length,
      totalMs: Math.round(totalSearchMs * 100) / 100,
      embeddingMs: Math.round(embeddingMs * 100) / 100,
      vectorMs: Math.round(vectorMs * 100) / 100,
      prefilterMs: Math.round(prefilterMs * 100) / 100,
    });

    const markupContentCache: MarkupChunkContentCache = new Map();
    return Promise.all(
      filtered.map(async (r) => {
        let content = "";
        const resolvedFilePath = this.resolveStoredFilePath(r.metadata.filePath);

        if (this.config.search.includeContext && r.metadata.documentLocation) {
          content = r.metadata.sourceText ?? "[Extracted PDF text unavailable]";
        } else if (this.config.search.includeContext) {
          try {
            const snippet = await this.readChunkContent(
              r.metadata,
              resolvedFilePath,
              0,
              markupContentCache,
            );
            content = snippet.content;
          } catch {
            content = isMarkupFilePath(resolvedFilePath)
              ? "[Markup content unavailable; reindex the file]"
              : "[File not accessible]";
          }
        }

        return {
          filePath: resolvedFilePath,
          startLine: r.metadata.startLine,
          endLine: r.metadata.endLine,
          content,
          score: r.score,
          chunkType: r.metadata.chunkType,
          name: r.metadata.name,
          blame: blameFromMetadata(r.metadata),
          documentLocation: r.metadata.documentLocation,
        };
      })
    );
  }

  async getCallers(targetName: string, callTypeFilter?: string): Promise<CallEdgeData[]> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    const seen = new Set<string>();
    const results: CallEdgeData[] = [];

    for (const branchKey of this.getBranchCatalogKeys()) {
      for (const edge of database.getCallersWithContext(targetName, branchKey, callTypeFilter)) {
        if (!seen.has(edge.id)) {
          seen.add(edge.id);
          results.push(this.resolveCallEdgeFilePath(edge));
        }
      }
    }

    return results;
  }

  async getCallersForSymbol(
    symbolId: string,
    targetName: string,
    includeUnresolved: boolean,
    callTypeFilter?: string,
    options: IndexOperationOptions = {},
  ): Promise<CallEdgeData[]> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    const seen = new Set<string>();
    const results: CallEdgeData[] = [];

    for (const branchKey of this.getBranchCatalogKeys()) {
      throwIfOperationAborted(options.signal);
      const branchSymbolIds = new Set(database.getBranchSymbolIds(branchKey));
      if (!branchSymbolIds.has(symbolId)) continue;

      for (const edge of database.getCallersWithContext(targetName, branchKey, callTypeFilter)) {
        throwIfOperationAborted(options.signal);
        const matchesResolvedSymbol = edge.toSymbolId === symbolId;
        const safelyMatchesUnresolvedSymbol = includeUnresolved && !edge.toSymbolId;
        if ((!matchesResolvedSymbol && !safelyMatchesUnresolvedSymbol) || seen.has(edge.id)) continue;

        seen.add(edge.id);
        results.push(this.resolveCallEdgeFilePath(edge));
      }
      await options.heartbeat?.();
    }

    return results;
  }

  async getCallees(
    symbolId: string,
    callTypeFilter?: string,
    options: IndexOperationOptions = {},
  ): Promise<CallEdgeData[]> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    const seen = new Set<string>();
    const results: CallEdgeData[] = [];

    for (const branchKey of this.getBranchCatalogKeys()) {
      throwIfOperationAborted(options.signal);
      for (const edge of database.getCallees(symbolId, branchKey, callTypeFilter)) {
        throwIfOperationAborted(options.signal);
        if (!seen.has(edge.id)) {
          seen.add(edge.id);
          results.push(this.resolveCallEdgeFilePath(edge));
        }
      }
      await options.heartbeat?.();
    }

    return results;
  }

  async findCallPath(fromName: string, toName: string, maxDepth?: number): Promise<PathHopData[]> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    let shortest: PathHopData[] = [];

    for (const branchKey of this.getBranchCatalogKeys()) {
      const path = database.findShortestPath(fromName, toName, branchKey, maxDepth);
      if (path.length > 0 && (shortest.length === 0 || path.length < shortest.length)) {
        shortest = path;
      }
    }

    return shortest.map((hop) => this.resolveFilePathRecord(hop));
  }

  async findCallPathBySymbolIds(
    fromSymbolId: string,
    toSymbolId: string,
    maxDepth = 10,
    options: IndexOperationOptions = {},
  ): Promise<PathHopData[]> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    let shortest: PathHopData[] = [];

    for (const branchKey of this.getBranchCatalogKeys()) {
      throwIfOperationAborted(options.signal);
      const symbols = database.getSymbolsForBranch(branchKey);
      const symbolsById = new Map(symbols.map((symbol) => [symbol.id, symbol]));
      if (!symbolsById.has(fromSymbolId) || !symbolsById.has(toSymbolId)) continue;

      const parentBySymbolId = new Map<string, { parentId: string; callType: string }>();
      const visited = new Set([fromSymbolId]);
      const queue: Array<{ symbolId: string; depth: number }> = [{ symbolId: fromSymbolId, depth: 0 }];
      let queueIndex = 0;
      let found = fromSymbolId === toSymbolId;

      while (!found && queueIndex < queue.length) {
        throwIfOperationAborted(options.signal);
        const current = queue[queueIndex++];
        if (current.depth >= maxDepth) continue;

        const currentSymbol = symbolsById.get(current.symbolId);
        if (!currentSymbol) continue;
        for (const edge of database.getCallees(current.symbolId, branchKey)) {
          throwIfOperationAborted(options.signal);
          let nextSymbolId: string | undefined;

          if (edge.toSymbolId && symbolsById.has(edge.toSymbolId)) {
            nextSymbolId = edge.toSymbolId;
          } else if (edge.toSymbolId === undefined) {
            const caseInsensitive = CASE_INSENSITIVE_LANGUAGES.has(currentSymbol.language);
            const matchingTargets = symbols.filter((candidate) => caseInsensitive
              ? candidate.name.toLowerCase() === edge.targetName.toLowerCase()
              : candidate.name === edge.targetName);
            if (matchingTargets.length === 1) {
              nextSymbolId = matchingTargets[0].id;
            }
          }

          if (!nextSymbolId || visited.has(nextSymbolId)) continue;
          visited.add(nextSymbolId);
          parentBySymbolId.set(nextSymbolId, {
            parentId: current.symbolId,
            callType: edge.callType,
          });

          if (nextSymbolId === toSymbolId) {
            found = true;
            break;
          }

          queue.push({ symbolId: nextSymbolId, depth: current.depth + 1 });
        }
        if (queueIndex % 128 === 0) await options.heartbeat?.();
      }

      if (!found) continue;

      const path: PathHopData[] = [];
      let currentSymbolId = toSymbolId;
      while (true) {
        const symbol = symbolsById.get(currentSymbolId);
        if (!symbol) break;
        const parent = parentBySymbolId.get(currentSymbolId);
        path.push({
          symbolId: symbol.id,
          symbolName: symbol.name,
          filePath: symbol.filePath,
          line: symbol.startLine,
          callType: parent?.callType ?? "source",
        });
        if (!parent) break;
        currentSymbolId = parent.parentId;
      }
      path.reverse();

      if (path.length > 0 && (shortest.length === 0 || path.length < shortest.length)) {
        shortest = path;
      }
      await options.heartbeat?.();
    }

    return shortest.map((hop) => this.resolveFilePathRecord(hop));
  }

  async getCallGraphSymbols(options: IndexOperationOptions = {}): Promise<SymbolData[]> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    const symbols = new Map<string, SymbolData>();

    for (const branchKey of this.getBranchCatalogKeys()) {
      throwIfOperationAborted(options.signal);
      for (const symbol of database.getSymbolsForBranch(branchKey)) {
        throwIfOperationAborted(options.signal);
        symbols.set(symbol.id, this.resolveFilePathRecord(symbol));
      }
      await options.heartbeat?.();
    }

    return [...symbols.values()];
  }

  async getSymbolsForBranch(branch?: string): Promise<SymbolData[]> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    const resolvedBranch = this.resolveBranchCatalogKey(branch);
    return database.getSymbolsForBranch(resolvedBranch)
      .map((symbol) => this.resolveFilePathRecord(symbol));
  }

  /** Provider-free, active-branch lexical file navigation for bounded source verification. */
  async getKeywordFileCandidates(
    queries: readonly string[],
    allowedFilePaths: readonly string[],
    limit: number,
    options: IndexOperationOptions = {},
  ): Promise<KeywordFileCandidateResult> {
    throwIfOperationAborted(options.signal);
    const { database, invertedIndex, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database", "keyword");
    throwIfOperationAborted(options.signal);
    const branchChunkIds = new Set(this.getBranchCatalogKeys().flatMap((key) => database.getBranchChunkIds(key)));
    const metadata = new Map<string, ChunkMetadata>();
    const allowedFiles = [...new Set(allowedFilePaths
      .map((filePath) => this.toCanonicalFilePath(filePath))
      .filter((filePath) => isPathWithinRoot(filePath, this.projectRoot))
      .map((filePath) => this.toStoredFilePath(filePath)))].sort();
    // Reuse each file's batch once; no per-chunk SQLite lookups or source reads.
    for (const filePath of allowedFiles) {
      throwIfOperationAborted(options.signal);
      for (const chunk of database.getChunksByFile(filePath)) {
        if (branchChunkIds.has(chunk.chunkId)) metadata.set(chunk.chunkId, this.chunkMetadataFromData(chunk));
      }
      await options.heartbeat?.();
    }
    if (metadata.size === 0) return { filePaths: [], capped: false };
    const allowedChunkIds = new Set(metadata.keys());
    const identifiers = [...new Set(queries)];
    let capped = identifiers.length > 9;
    const markCapped = (): void => { capped = true; };
    const groups: string[][] = [];
    const allFiles = new Set<string>();
    for (const query of identifiers.slice(0, 9)) {
      throwIfOperationAborted(options.signal);
      const candidates = await this.keywordSearch(query, MAX_KEYWORD_FILE_CANDIDATE_CHUNKS,
        null, invertedIndex, database, allowedChunkIds, true, null, metadata, markCapped);
      capped ||= candidates.length >= MAX_KEYWORD_FILE_CANDIDATE_CHUNKS;
      candidates.sort((left, right) => right.score - left.score
        || left.metadata.filePath.localeCompare(right.metadata.filePath)
        || left.metadata.startLine - right.metadata.startLine || left.id.localeCompare(right.id));
      const files = [...new Set(candidates.map((candidate) => this.resolveStoredFilePath(candidate.metadata.filePath)))];
      for (const filePath of files) allFiles.add(filePath);
      groups.push(files);
      await options.heartbeat?.();
    }
    const selected = new Set<string>();
    const maxFiles = Math.max(0, Math.floor(limit));
    for (let depth = 0; selected.size < Math.min(maxFiles, allFiles.size); depth += 1) {
      for (const group of groups) {
        const filePath = group[depth];
        if (filePath && selected.size < maxFiles) selected.add(filePath);
      }
    }
    throwIfOperationAborted(options.signal);
    return { filePaths: [...selected], capped: capped || allFiles.size > selected.size };
  }

  async getIndexedFilePathsForActiveBranch(): Promise<string[]> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    const filePaths = new Set<string>();
    for (const branchKey of this.getBranchCatalogKeys()) {
      for (const filePath of database.getBranchFilePaths(branchKey)) {
        filePaths.add(this.resolveStoredFilePath(filePath));
      }
    }
    return [...filePaths].sort();
  }

  async getSymbolsForFiles(filePaths: string[], branch?: string): Promise<SymbolData[]> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    const resolvedBranch = this.resolveBranchCatalogKey(branch);
    const storedFilePaths = filePaths.map((filePath) => this.toStoredFilePath(filePath));
    return database.getSymbolsForFiles(storedFilePaths, resolvedBranch)
      .map((symbol) => this.resolveFilePathRecord(symbol));
  }

  async getTransitiveReachability(
    rootSymbolIds: string[],
    direction: "callers" | "callees",
    maxDepth?: number
  ): Promise<ReachabilityData[]> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    const branch = this.getBranchCatalogKey();
    return database.getTransitiveReachability(rootSymbolIds, branch, direction, maxDepth)
      .map((entry) => this.resolveFilePathRecord(entry));
  }

  async detectCommunities(
    branch?: string,
    symbolIds?: string[],
    options: IndexOperationOptions = {},
  ): Promise<CommunityData[]> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    const resolvedBranch = this.resolveBranchCatalogKey(branch);
    const communities = database.detectCommunities(resolvedBranch, symbolIds);
    throwIfOperationAborted(options.signal);
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);
    const result: CommunityData[] = [];
    for (const [index, entry] of communities.entries()) {
      result.push(this.resolveFilePathRecord(entry));
      if ((index + 1) % 256 === 0) {
        await options.heartbeat?.();
        throwIfOperationAborted(options.signal);
      }
    }
    return result;
  }

  async detectCommunityCouplings(
    branch?: string,
    options: IndexOperationOptions = {},
  ): Promise<CommunityCouplingData[]> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    const resolvedBranch = this.resolveBranchCatalogKey(branch);
    const couplings = database.detectCommunityCouplings(resolvedBranch);
    throwIfOperationAborted(options.signal);
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);
    const result: CommunityCouplingData[] = [];
    for (const [index, entry] of couplings.entries()) {
      result.push({
      ...entry,
      relationships: (entry.relationships ?? entry.representativeRelationships ?? []).map((relationship) => ({
        ...relationship,
        fromFilePath: this.resolveStoredFilePath(relationship.fromFilePath),
        toFilePath: this.resolveStoredFilePath(relationship.toFilePath),
      })),
      });
      if ((index + 1) % 256 === 0) {
        await options.heartbeat?.();
        throwIfOperationAborted(options.signal);
      }
    }
    return result;
  }

  async computeCentrality(
    branch?: string,
    options: IndexOperationOptions = {},
  ): Promise<CentralityData[]> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    const resolvedBranch = this.resolveBranchCatalogKey(branch);
    const centrality = database.computeCentrality(resolvedBranch);
    throwIfOperationAborted(options.signal);
    await options.heartbeat?.();
    throwIfOperationAborted(options.signal);
    const result: CentralityData[] = [];
    for (const [index, entry] of centrality.entries()) {
      result.push(this.resolveFilePathRecord(entry));
      if ((index + 1) % 256 === 0) {
        await options.heartbeat?.();
        throwIfOperationAborted(options.signal);
      }
    }
    return result;
  }

  async getPrImpact(opts: SharedPrImpactArgs, onPreparationProgress?: ProgressCallback, options: IndexOperationOptions = {}): Promise<PrImpactResult> {
    if (opts.workingTree && (opts.pr !== undefined || opts.branch !== undefined || opts.checkConflicts === true)) {
      throw new Error("workingTree cannot be combined with pr, branch, or checkConflicts");
    }
    throwIfOperationAborted(options.signal);
    const initialState = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    let database = initialState.database;
    const { readIssues } = initialState;
    if (!opts.workingTree) this.requireReadableComponents(readIssues, "database");
    const execFileAsync = promisify(execFile);

    let changedFiles: string[];
    let analysisFiles: string[];
    let branchKey: string;
    let indexPreparation: PrImpactResult["indexPreparation"];
    let workingTree: PrImpactResult["workingTree"];
    let checkWorkingTreeConsistency: (() => Promise<void>) | undefined;

    if (opts.workingTree) {
      const currentIndexError = "Working-tree impact requires a current index. Run index_codebase, then retry.";
      const changedDuringAnalysis = "Working tree changed during impact analysis; retry on a stable tree.";
      const graphFingerprint = this.captureReaderArtifactFingerprint().database;
      const status = await this.getStatus();
      if (!status.indexed || status.checkoutBranch === undefined
        || status.checkoutBranch !== status.currentBranch
        || status.branchReadiness?.state !== "ready" || status.migrationRequired !== false) {
        throw new Error(currentIndexError);
      }
      const changes = await getWorkingTreeChanges(this.projectRoot, options.signal);
      if (!(await this.getIndexFreshness(options)).current) throw new Error(currentIndexError);
      const canonicalRoot = await fsPromises.realpath(this.projectRoot);
      const captureFiles = async () => {
        const indexedFiles = new Set((await this.getIndexedFilePathsForActiveBranch()).map((file) => path.resolve(file)));
        const files: string[] = [];
        const hashes: Array<[string, string]> = [];
        const unassessed: NonNullable<PrImpactResult["workingTree"]>["unassessed"] = [];
        for (const entry of changes.entries) {
          throwIfOperationAborted(options.signal);
          if (entry.previousPath && (entry.indexStatus === "R" || entry.worktreeStatus === "R")) {
            unassessed.push({ path: entry.previousPath, reason: "renamed_from" });
          }
          const file = path.resolve(this.projectRoot, entry.path);
          if (!isPathWithinRoot(file, this.projectRoot)) {
            unassessed.push({ path: entry.path, reason: "outside_project" });
            continue;
          }
          let stats: Stats;
          let realFile: string;
          try {
            // Resolve containment before hashing, including symlinked parent directories.
            stats = await fsPromises.lstat(file);
            realFile = await fsPromises.realpath(file);
          } catch (error) {
            if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
              unassessed.push({ path: entry.path, reason: entry.indexStatus === "D" || entry.worktreeStatus === "D" ? "deleted" : "not_regular" });
              continue;
            }
            throw error;
          }
          if (!isPathWithinRoot(realFile, canonicalRoot)) {
            unassessed.push({ path: entry.path, reason: "outside_project" });
          } else if (!stats.isFile()) {
            unassessed.push({ path: entry.path, reason: "not_regular" });
          } else if (!indexedFiles.has(file)) {
            unassessed.push({ path: entry.path, reason: "not_indexed" });
          } else {
            files.push(entry.path);
            hashes.push([entry.path, hashFile(file)]);
          }
          await options.heartbeat?.();
        }
        throwIfOperationAborted(options.signal);
        return { files, hashes, unassessed };
      };
      const before = await captureFiles();
      changedFiles = changes.entries.map((entry) => entry.path);
      analysisFiles = before.files;
      branchKey = this.getBranchCatalogKey();
      workingTree = { ...changes, scope: "current_indexed_files", unassessed: [...before.unassessed] };
      checkWorkingTreeConsistency = async () => {
        // Bounded before/after observations, not an atomic filesystem snapshot.
        try {
          const afterChanges = await getWorkingTreeChanges(this.projectRoot, options.signal);
          const afterStatus = await this.getStatus();
          const freshness = await this.getIndexFreshness(options);
          const afterFiles = await captureFiles();
          if (!freshness.current
            || graphFingerprint !== this.captureReaderArtifactFingerprint().database
            || JSON.stringify(status) !== JSON.stringify(afterStatus)
            || JSON.stringify(changes) !== JSON.stringify(afterChanges)
            || JSON.stringify(before) !== JSON.stringify(afterFiles)) {
            throw new Error(changedDuringAnalysis);
          }
        } catch (error) {
          if (isOperationInterruption(error)) throw error;
          throwIfOperationAborted(options.signal);
          throw new Error(changedDuringAnalysis, { cause: error });
        }
      };
    } else {
      const changedFilesResult = await getChangedFiles({
        pr: opts.pr,
        branch: opts.branch,
        projectRoot: this.projectRoot,
        baseBranch: this.baseBranch,
        signal: options.signal,
      });
      changedFiles = changedFilesResult.files;
      analysisFiles = changedFiles;
      const headRefName = changedFilesResult.headRefName;
      const expectedCommit = changedFilesResult.headRef;
      throwIfOperationAborted(options.signal);

      if (opts.pr !== undefined && headRefName === undefined) {
        throw new Error(
          `Could not resolve head branch for PR #${opts.pr}. Run index_codebase on the PR branch first.`,
        );
      }
      if (!expectedCommit || !isFullGitCommit(expectedCommit)) {
        throw new Error("Could not resolve an authoritative full commit OID for impact analysis.");
      }

      const resolvedBranch = opts.pr !== undefined
        ? headRefName
        : opts.branch || this.currentBranch;
      const catalogIdentity = changedFilesResult.catalogIdentity;
      branchKey = this.getBranchCatalogKeyFor(catalogIdentity);
      let branchSymbols = database.getSymbolsForBranch(branchKey);
      indexPreparation = { prepared: false, branch: resolvedBranch || "default" };
      const requestedRef = opts.pr !== undefined ? expectedCommit : headRefName ?? resolvedBranch;
      const storedCommit = this.getStoredBranchCommit(database, catalogIdentity);
      const catalogIdentityMatches = storedCommit === expectedCommit;
      const migrationsCurrent = this.areBranchMigrationVersionsCurrent(database, catalogIdentity);

      if (branchSymbols.length === 0 || !catalogIdentityMatches || !migrationsCurrent) {
        if (!resolvedBranch || resolvedBranch === "default") {
          throw new Error("Run index_codebase first to build the call graph and symbol index for this project.");
        }
        onPreparationProgress?.({
          phase: "scanning", filesProcessed: 0, totalFiles: 0, chunksProcessed: 0, totalChunks: 0,
        });
        this.resetLoadedIndexState();
        throwIfOperationAborted(options.signal);
        const materialized = await withMaterializedBranch(
          {
            projectRoot: this.projectRoot,
            branch: resolvedBranch,
            ref: requestedRef,
            expectedCommit,
            pr: opts.pr,
            repository: changedFilesResult.baseRepository,
            signal: options.signal,
          },
          async (worktreePath, info) => {
            const branchIndexer = new Indexer(this.projectRoot, this.config, this.host, {
              materializedProjectRoot: worktreePath,
              branchName: resolvedBranch,
              catalogIdentity,
              expectedCommit,
              indexPath: this.indexPath,
            });
            try {
              return await branchIndexer.indexBranchIfMissing(resolvedBranch, info.commit, onPreparationProgress, options);
            } finally {
              await branchIndexer.close();
            }
          },
        );
        indexPreparation = {
          prepared: materialized.value.prepared,
          branch: resolvedBranch,
          commit: materialized.info.commit,
          source: materialized.info.source,
        };
        const refreshedState = await this.ensureInitialized();
        throwIfOperationAborted(options.signal);
        this.requireReadableComponents(refreshedState.readIssues, "database");
        database = refreshedState.database;
        branchSymbols = database.getSymbolsForBranch(branchKey);
        if (branchSymbols.length === 0) {
          throw new Error(
            `Branch ${JSON.stringify(resolvedBranch)} (catalog ${JSON.stringify(catalogIdentity)}) was indexed but produced no call-graph symbols. `
            + `Available branch catalogs: ${database.getAllBranches().join(", ") || "none"}; `
            + `${database.getBranchChunkIds(branchKey).length} chunks, ${database.getBranchSymbolIds(branchKey).length} symbol IDs. `
            + "Ensure the branch contains a supported source language and is included by the index configuration.",
          );
        }
      }
    }

    const toStoredChangedFiles = (filePaths: readonly string[]): string[] =>
      filePaths.map((filePath) => this.toStoredFilePath(path.resolve(this.projectRoot, filePath)));
    const storedChangedFiles = toStoredChangedFiles(analysisFiles);
    throwIfOperationAborted(options.signal);
    const directSymbols = database.getSymbolsForFiles(storedChangedFiles, branchKey);
    if (workingTree) {
      const symbolFiles = new Set(directSymbols.map((symbol) => symbol.filePath));
      for (const file of analysisFiles) {
        if (!symbolFiles.has(this.toStoredFilePath(path.resolve(this.projectRoot, file)))) {
          workingTree.unassessed.push({ path: file, reason: "no_symbols" });
        }
      }
    }
    throwIfOperationAborted(options.signal);
    const directIds = directSymbols.map((s) => s.id);

    const direction = opts.direction ?? "both";
    const maxDepth = opts.maxDepth ?? 5;
    const transitiveCallers = database.getTransitiveReachability(
      directIds,
      branchKey,
      direction,
      maxDepth
    );
    throwIfOperationAborted(options.signal);

    const affectedIdsSet = new Set<string>(directIds);
    for (const [index, caller] of transitiveCallers.entries()) {
      affectedIdsSet.add(caller.symbolId);
      if ((index + 1) % 256 === 0) {
        await options.heartbeat?.();
        throwIfOperationAborted(options.signal);
      }
    }
    const allAffectedIds = Array.from(affectedIdsSet);

    const communitiesData = database.detectCommunities(branchKey, allAffectedIds);
    throwIfOperationAborted(options.signal);
    const communityMap = new Map<string, { label: string; symbolCount: number; directSymbols: Set<string> }>();
    for (const [index, c] of communitiesData.entries()) {
      if (!communityMap.has(c.communityLabel)) {
        communityMap.set(c.communityLabel, {
          label: c.communityLabel,
          symbolCount: 0,
          directSymbols: new Set(),
        });
      }
      const entry = communityMap.get(c.communityLabel)!;
      entry.symbolCount++;
      if (directIds.includes(c.symbolId)) {
        entry.directSymbols.add(c.symbolId);
      }
      if ((index + 1) % 256 === 0) {
        await options.heartbeat?.();
        throwIfOperationAborted(options.signal);
      }
    }
    const communities = Array.from(communityMap.values()).map((c) => ({
      label: c.label,
      symbolCount: c.symbolCount,
      directSymbols: Array.from(c.directSymbols),
    }));

    const centralityData = database.computeCentrality(branchKey);
    throwIfOperationAborted(options.signal);
    const hubThreshold = opts.hubThreshold ?? 10;
    const hubNodes: PrImpactResult["hubNodes"] = [];
    for (const [index, centrality] of centralityData.entries()) {
      if (directIds.includes(centrality.symbolId) && centrality.callerCount >= hubThreshold) {
        hubNodes.push({
          id: centrality.symbolId,
          name: centrality.symbolName,
          callerCount: centrality.callerCount,
          filePath: this.resolveStoredFilePath(centrality.filePath),
        });
      }
      if ((index + 1) % 256 === 0) {
        await options.heartbeat?.();
        throwIfOperationAborted(options.signal);
      }
    }

    const totalAffected = allAffectedIds.length;
    let riskLevel: PrImpactResult["riskLevel"];
    let riskReason: string;

    if (totalAffected < 5 && hubNodes.length === 0) {
      riskLevel = "LOW";
      riskReason = `Small impact: ${totalAffected} affected symbols, no hub nodes touched.`;
    } else if (totalAffected > 20 || hubNodes.length > 1) {
      riskLevel = "HIGH";
      riskReason = `Large impact: ${totalAffected} affected symbols${hubNodes.length > 0 ? `, ${hubNodes.length} hub nodes touched` : ""}.`;
    } else {
      riskLevel = "MEDIUM";
      riskReason = `Moderate impact: ${totalAffected} affected symbols${hubNodes.length === 1 ? ", 1 hub node touched" : ""}.`;
    }
    if (workingTree) {
      if (workingTree.unassessed.length > 0 || workingTree.omittedFileCount > 0) {
        riskLevel = "UNKNOWN";
        riskReason = `Partial current-graph impact: ${totalAffected} known affected symbols; unassessed or omitted files remain.`;
      } else if (changedFiles.length === 0) {
        riskReason = "No working-tree changes.";
      }
      riskReason += " Static file-level analysis of current indexed contents, not staged blobs or historical deletions.";
    }

    let conflictingPRs: PrImpactResult["conflictingPRs"];
    if (opts.checkConflicts) {
      conflictingPRs = [];
      try {
        throwIfOperationAborted(options.signal);
        const { stdout } = await execFileAsync(
          "gh",
          ["pr", "list", "--state", "open", "--json", "number,headRefName", "--limit", "10000"],
          { cwd: this.projectRoot, timeout: 30000, signal: options.signal }
        );
        throwIfOperationAborted(options.signal);
        const openPRs = JSON.parse(stdout) as Array<{ number: number; headRefName: string }>;

        const currentCommunityLabels = new Set(communities.map((c) => c.label));
        const allCommunitiesData = database.detectCommunities(branchKey);
        throwIfOperationAborted(options.signal);
        const symbolToCommunity = new Map<string, string>();
        const structuralKey = (filePath: string, name: string): string =>
          `${filePath.toLowerCase()}:${name.toLowerCase()}`;
        for (const [index, c] of allCommunitiesData.entries()) {
          symbolToCommunity.set(structuralKey(c.filePath, c.symbolName), c.communityLabel);
          if ((index + 1) % 256 === 0) {
            await options.heartbeat?.();
            throwIfOperationAborted(options.signal);
          }
        }

        for (const openPr of openPRs) {
          throwIfOperationAborted(options.signal);
          if (openPr.number === opts.pr) continue;

          try {
            const otherChanged = await getChangedFiles({
              pr: openPr.number,
              projectRoot: this.projectRoot,
              baseBranch: this.baseBranch,
              signal: options.signal,
            });
            await options.heartbeat?.();
            throwIfOperationAborted(options.signal);
            const otherStored = toStoredChangedFiles(otherChanged.files);
            const prBranchKey = this.getBranchCatalogKeyFor(otherChanged.catalogIdentity);
            const otherSymbols = database.getSymbolsForFiles(otherStored, prBranchKey);
            throwIfOperationAborted(options.signal);
            const otherLabels = new Set<string>();
            for (const [index, sym] of otherSymbols.entries()) {
              const label = symbolToCommunity.get(structuralKey(sym.filePath, sym.name));
              if (label) {
                otherLabels.add(label);
              }
              if ((index + 1) % 256 === 0) {
                await options.heartbeat?.();
                throwIfOperationAborted(options.signal);
              }
            }
            const overlapping = Array.from(otherLabels).filter((l) =>
              currentCommunityLabels.has(l)
            );
            if (overlapping.length > 0) {
              conflictingPRs.push({
                pr: openPr.number,
                branch: openPr.headRefName,
                overlappingCommunities: overlapping,
              });
            }
          } catch (error) {
            if (isOperationInterruption(error)) throw error;
            throwIfOperationAborted(options.signal);
            /* skip PRs we can't analyze */
          }
          await options.heartbeat?.();
        }
      } catch (error) {
        if (isOperationInterruption(error)) throw error;
        throwIfOperationAborted(options.signal);
        /* gh CLI not available or failed; skip conflict detection */
      }
    }

    throwIfOperationAborted(options.signal);
    await checkWorkingTreeConsistency?.();
    throwIfOperationAborted(options.signal);
    return {
      indexPreparation,
      ...(workingTree ? { workingTree } : {}),
      changedFiles,
      directSymbols: directSymbols.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        filePath: this.resolveStoredFilePath(s.filePath),
      })),
      transitiveCallers: transitiveCallers.map((c) => ({
        id: c.symbolId,
        name: c.symbolName,
        filePath: this.resolveStoredFilePath(c.filePath),
        depth: c.depth,
      })),
      totalAffected,
      communities,
      hubNodes,
      riskLevel,
      riskReason,
      direction,
      conflictingPRs,
    };
  }

  async getVisualizationData(options: {
    directory?: string;
    signal?: AbortSignal;
    setPhase?: (phase: string) => void | Promise<void>;
    heartbeat?: () => void | Promise<void>;
  } = {}): Promise<{
    symbols: SymbolData[];
    edges: CallEdgeData[];
  }> {
    throwIfOperationAborted(options.signal);
    const { database, readIssues } = await this.ensureInitialized();
    throwIfOperationAborted(options.signal);
    this.requireReadableComponents(readIssues, "database");
    const seenSymbols = new Map<string, SymbolData>();
    const seenEdges = new Map<string, CallEdgeData>();

    for (const branchKey of this.getBranchCatalogKeys()) {
      throwIfOperationAborted(options.signal);
      // Get all symbol IDs on this branch
      const symbolIds = database.getBranchSymbolIds(branchKey);
      const symbolIdSet = new Set(symbolIds);

      const filePaths = database.getBranchFilePaths(branchKey);

      const directory = options?.directory?.replace(/\/$/, "");
      const absoluteDirectoryFilter = directory
        ? path.resolve(this.projectRoot, directory)
        : undefined;

      // Gather symbols from each file
      for (const filePath of filePaths) {
        throwIfOperationAborted(options.signal);
        if (directory) {
          const absoluteFilePath = this.resolveStoredFilePath(filePath);
          const matchesRelative = filePath === directory || filePath.startsWith(directory + "/");
          const matchesProjectRelative = absoluteDirectoryFilter !== undefined && (
            absoluteFilePath === absoluteDirectoryFilter || absoluteFilePath.startsWith(absoluteDirectoryFilter + path.sep)
          );
          if (!matchesRelative && !matchesProjectRelative) {
            continue;
          }
        }
        for (const sym of database.getSymbolsByFile(filePath)) {
          if (symbolIdSet.has(sym.id) && !seenSymbols.has(sym.id)) {
            seenSymbols.set(sym.id, this.resolveFilePathRecord(sym));
          }
        }
      }

      // Gather edges from each symbol
      for (const symbolId of seenSymbols.keys()) {
        throwIfOperationAborted(options.signal);
        for (const edge of database.getCallees(symbolId, branchKey)) {
          if (!seenEdges.has(edge.id)) {
            seenEdges.set(edge.id, this.resolveCallEdgeFilePath(edge));
          }
        }
      }
      await options.heartbeat?.();
    }

    const symbols = [...seenSymbols.values()].sort((left, right) =>
      left.filePath.localeCompare(right.filePath)
      || left.startLine - right.startLine
      || left.startCol - right.startCol
      || left.id.localeCompare(right.id)
    );
    throwIfOperationAborted(options.signal);
    const edges = [...seenEdges.values()].sort((left, right) =>
      left.fromSymbolId.localeCompare(right.fromSymbolId)
      || left.line - right.line
      || left.col - right.col
      || left.id.localeCompare(right.id)
    );
    throwIfOperationAborted(options.signal);
    return { symbols, edges };
  }

  async getCallGraphCoverage(): Promise<CallGraphCoverage> {
    const { database, readIssues } = await this.ensureInitialized();
    this.requireReadableComponents(readIssues, "database");
    const symbolsById = new Map<string, SymbolData>();
    const edgesById = new Map<string, CallEdgeData>();

    for (const branchKey of this.getBranchCatalogKeys()) {
      const branchSymbols = database.getSymbolsForBranch(branchKey);
      for (const symbol of branchSymbols) {
        symbolsById.set(symbol.id, symbol);
        for (const edge of database.getCallees(symbol.id, branchKey)) {
          edgesById.set(edge.id, edge);
        }
      }
    }

    return summarizeCallGraphCoverage([...symbolsById.values()], [...edgesById.values()]);
  }

  async close(): Promise<void> {
    this.database?.close();
    for (const database of this.retiredDatabases) {
      database.close();
    }
    this.retiredDatabases = [];
    this.database = null;
    this.store = null;
    this.invertedIndex = null;
    this.provider = null;
    this.configuredProviderInfo = null;
    this.indexCompatibility = null;
    this.initializationMode = "none";
    this.readIssues = [];
    this.readerArtifactFingerprint = null;
    this.writerArtifactFingerprint = null;
    this.readerArtifactRetryAfter.clear();
  }
}
