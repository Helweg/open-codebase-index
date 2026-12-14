// Config schema without zod dependency to avoid version conflicts with OpenCode SDK

import { parseEmbeddingFallback } from "./embedding-fallback.js";
import { AUTO_DETECT_PROVIDER_ORDER, DEFAULT_INCLUDE, EMBEDDING_MODELS, DEFAULT_PROVIDER_MODELS } from "./constants.js";
import {
  getDefaultDebugConfig,
  getDefaultIndexingConfig,
  getDefaultMcpConfig,
  getDefaultRerankerBaseUrl,
  getDefaultSearchConfig,
} from "./defaults.js";
import { createDefaultExcludePatterns, isDefaultExcludePatterns } from "./exclusions.js";
import {
  getResolvedString,
  getResolvedStringArray,
  isStringArray,
  isValidFusionStrategy,
  isValidLogLevel,
  isValidModel,
  isValidProvider,
  isValidRerankerProvider,
  isValidScope,
} from "./validators.js";

import { parseRepositoryHistoryConfig, type RepositoryHistoryConfig } from "../history/config.js";
export { isValidModel } from "./validators.js";

export type IndexScope = "project" | "global";
export type IndexingMode = "hybrid" | "structural";

export interface ScipTypeScriptConfig {
  enabled: boolean;
  indexFile: string;
  decoderCommand: string;
  timeoutMs: number;
  maxOutputBytes: number;
  requireFreshIndex: boolean;
}

/** The CLI flag that lets `ocbi index --force` through `indexing.allowForceRebuild: false`. */
export const FORCE_REBUILD_OVERRIDE_FLAG = "--allow-shared-rebuild" as const;

export interface IndexingConfig {
  /**
   * hybrid builds semantic vectors plus the structural catalog. structural builds
   * only chunks, BM25, symbols, and call edges and never initializes embeddings.
   */
  mode: IndexingMode;
  autoIndex: boolean;
  /**
   * Run the automatic index when the server starts. Only gates the startup
   * run; retrieval-triggered refresh and watchers are unaffected. Default: true
   */
  autoIndexOnStartup: boolean;
  /** Maximum time retrieval tools wait for first-use auto-indexing. */
  autoIndexWaitMs: number;
  /** Maximum transient interprocess lock retries for auto-indexing. */
  autoIndexMaxRetries: number;
  /** Initial exponential retry delay after transient lock contention. */
  autoIndexRetryDelayMs: number;
  watchFiles: boolean;
  /**
   * Allow forced rebuilds (index_codebase force=true) from tools and the CLI.
   * When false, forced rebuilds are refused; the CLI accepts --allow-shared-rebuild
   * as an explicit override. Default: true
   */
  allowForceRebuild: boolean;
  /**
   * On macOS, defer automatic indexing while the computer is using battery power.
   * Manual index requests are never blocked. Default: false
   */
  pauseBackgroundIndexingOnBattery: boolean;
  maxFileSize: number;
  maxChunksPerFile: number;
  semanticOnly: boolean;
  retries: number;
  retryDelayMs: number;
  autoGc: boolean;
  gcIntervalDays: number;
  gcOrphanThreshold: number;
  /**
   * When true (default), requires a project marker (.git, package.json, Cargo.toml, etc.)
   * to be present before enabling file watching and auto-indexing.
   */
  requireProjectMarker: boolean;
  /**
   * Max directory traversal depth. -1 = unlimited, 0 = only files in the root dir,
   * 1 = one level of subdirectories, etc. Default: -1 (unlimited)
   */
  maxDepth: number;
  /**
   * Max number of files to index per directory. Always picks the smallest files first.
   * Default: 100
   */
  maxFilesPerDirectory: number;
  /** Git-ignored project paths eligible for indexing when they also match normal include rules. */
  includeIgnored?: string[];
  /** Project-relative paths eligible to bypass automatic exclusion filters. */
  includeExcluded?: string[];
  /**
   * When a file hits maxChunksPerFile, fallback to text-based (chunk_by_lines) parsing
   * instead of skipping the rest of the file. XML and SVG retain their sanitized
   * semantic chunks so rendering markup is never reintroduced. Default: true
   */
  fallbackToTextOnMaxChunks: boolean;
  /**
   * Max lines per chunk for line-based parsing (.jsonl, .txt, unknown extensions,
   * and the AST fallback path). Each chunk is a sliding window of this many lines.
   * Default: 30. Lower it for finer-grained retrieval on line-delimited files (for
   * example Claude .jsonl session transcripts, where one line is one message). The
   * overlap between neighboring chunks is auto-capped at one quarter of this value,
   * so smaller windows shrink the overlap too. Only the line-based path is affected;
   * AST-parsed languages are unchanged.
   */
  linesPerChunk: number;
  gitBlame: {
    enabled: boolean;
  };
  scipTypeScript: ScipTypeScriptConfig;
}

export interface SearchConfig {
  maxResults: number;
  minScore: number;
  includeContext: boolean;
  hybridWeight: number;
  fusionStrategy: "weighted" | "rrf";
  rrfK: number;
  rerankTopN: number;
  contextLines: number;
  routingHints: boolean;
  routingGraphHandoffHints: boolean;
  routingHintRole: "system" | "developer";
  /** Multiplicative boost for candidates in an exact query symbol's call-graph community. Default: 0 (disabled). */
  communityBoost: number;
}

export type RerankerProvider = "cohere" | "jina" | "custom";

export interface RerankerConfig {
  /** Whether to enable reranking. Default: false */
  enabled: boolean;
  /** Provider shortcut for hosted rerank APIs. Use 'custom' to provide only baseUrl. */
  provider: RerankerProvider;
  /** Model name for reranking */
  model: string;
  /** Base URL of the rerank API endpoint */
  baseUrl: string;
  /** API key for the rerank service */
  apiKey?: string;
  /** Number of top documents to rerank */
  topN: number;
  /** Request timeout in milliseconds */
  timeoutMs: number;
}

export type LogLevel = "error" | "warn" | "info" | "debug";

export interface DebugConfig {
  enabled: boolean;
  logLevel: LogLevel;
  logSearch: boolean;
  logEmbedding: boolean;
  logCache: boolean;
  logGc: boolean;
  logBranch: boolean;
  metrics: boolean;
  /** @deprecated Ignored. Use top-level effectivenessMetrics.enabled. */
  effectivenessMetrics?: boolean;
}

export interface EffectivenessMetricsConfig {
  /** Opt in to process-lifetime, memory-only repository tool aggregates. */
  enabled: boolean;
}

export interface McpConfig {
  /**
   * Maximum inactivity period for an MCP operation. A value of 0 disables
   * stall detection. Positive values are normalized to at least 1000 ms.
   */
  stallTimeoutMs: number;
}

export const MAX_MCP_STALL_TIMEOUT_MS = 2_147_483_647;
export const MAX_AUTO_INDEX_WAIT_MS = 600_000;

export interface CustomProviderConfig {
  /** Base URL of the OpenAI-compatible embeddings API. The path /embeddings is appended automatically (e.g. "http://localhost:11434/v1", "https://api.example.com/v1") */
  baseUrl: string;
  /** Model name to send in the API request (e.g. "nomic-embed-text") */
  model: string;
  /** Vector dimensions the model produces (e.g. 768 for nomic-embed-text) */
  dimensions: number;
  /** Optional API key for authenticated endpoints */
  apiKey?: string;
  /** Max tokens per input text (default: 8192) */
  maxTokens?: number;
  /** Request timeout in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** Max concurrent embedding requests (default: 3). Increase for local servers like llama.cpp or vLLM. */
  concurrency?: number;
  /** Minimum delay between requests in milliseconds (default: 1000). Set to 0 for local servers. */
  requestIntervalMs?: number;
  maxBatchSize?: number;
  max_batch_size?: number;
}

export interface EmbeddingBatchConfig {
  /** Max texts per embedding request. Default: provider-specific (ollama 16). */
  maxBatchItems?: number;
  /** Max total input tokens per embedding request. This is a request size/time guard,
   * not a model context limit: ollama encodes each input independently, so the per-batch
   * token sum is not bounded by the model context length. Default: provider-specific (ollama 65536).
   * Raise together with maxBatchItems to pack more texts per request; lower it if a single
   * request approaches the request timeout. */
  maxBatchTokens?: number;
}

export interface EmbeddingConfig {
  /** Embedding request batching options. Applied when one of the configured embedding
   * endpoints is Ollama, primary or fallback replica; ignored otherwise. */
  batch?: EmbeddingBatchConfig;
}

export interface EmbeddingFallbackConfig {
  provider: EmbeddingProvider | "custom";
  baseUrl: string;
  model: string;
  dimensions: number;
  /** Required for an uncatalogued Ollama primary, whose metadata may be offline. */
  maxTokens?: number;
  /** Credentials belong only to the fallback endpoint, never inherited from the primary. */
  apiKey?: string;
}

export interface CodebaseIndexConfig {
  embeddingProvider: EmbeddingProvider | 'custom' | 'auto';
  embeddingModel?: EmbeddingModelName;
  /** Configuration for custom OpenAI-compatible embedding providers (required when embeddingProvider is 'custom') */
  customProvider?: CustomProviderConfig;
  /** One compatible replica, tried after an eligible primary failure. False disables inheritance. */
  embeddingFallback?: EmbeddingFallbackConfig | false;
  /** Embedding request shape options (e.g. batch sizes). Applied when one of the configured
   * embedding endpoints is Ollama, primary or fallback replica; ignored otherwise. */
  embedding?: EmbeddingConfig;
  scope: IndexScope;
  indexing?: Partial<IndexingConfig>;
  search?: Partial<SearchConfig>;
  debug?: Partial<DebugConfig>;
  /** Privacy-safe effectiveness aggregation, independent from debug logging. */
  effectivenessMetrics?: Partial<EffectivenessMetricsConfig>;
  /** Reranking configuration for improving search result quality */
  reranker?: Partial<RerankerConfig>;
  /** MCP transport and long-running operation behavior. */
  mcp?: Partial<McpConfig>;
  /** Project-local, explicit opt-in GitHub history sources; never embedded. */
  repositoryHistory?: RepositoryHistoryConfig;
  /** External directories to index as knowledge bases (absolute or relative paths) */
  knowledgeBases?: string[];
  /** Override the default include patterns (replaces defaults) */
  include: string[];
  /** Override the default exclude patterns (replaces defaults) */
  exclude: string[];
  /** Additional file patterns to include (extends defaults) */
  additionalInclude?: string[];
}

export type ParsedCodebaseIndexConfig = CodebaseIndexConfig & {
  indexing: IndexingConfig & { includeIgnored: string[]; includeExcluded: string[] };
  search: SearchConfig;
  debug: DebugConfig;
  effectivenessMetrics: EffectivenessMetricsConfig;
  mcp: McpConfig;
  reranker?: RerankerConfig;
  knowledgeBases: string[];
  additionalInclude: string[];
  embedding: EmbeddingConfig;
};

export function parseConfig(raw: unknown): ParsedCodebaseIndexConfig {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const embeddingProviderValue = getResolvedString(input.embeddingProvider, "$root.embeddingProvider");
  const scopeValue = getResolvedString(input.scope, "$root.scope");
  const includeValue = getResolvedStringArray(input.include, "$root.include");
  const hasDerivedDefaultExclude = Array.isArray(input.exclude) && isDefaultExcludePatterns(input.exclude);
  const excludeValue = getResolvedStringArray(input.exclude, "$root.exclude");

  const defaultIndexing = getDefaultIndexingConfig();
  const defaultSearch = getDefaultSearchConfig();
  const defaultDebug = getDefaultDebugConfig();
  const defaultMcp = getDefaultMcpConfig();

  const rawIndexing = (input.indexing && typeof input.indexing === "object" ? input.indexing : {}) as Record<string, unknown>;
  const rawScipTypeScript = rawIndexing.scipTypeScript && typeof rawIndexing.scipTypeScript === "object"
    ? rawIndexing.scipTypeScript as Record<string, unknown>
    : {};
  if (rawIndexing.mode !== undefined && rawIndexing.mode !== "hybrid" && rawIndexing.mode !== "structural") {
    throw new Error("indexing.mode must be either 'hybrid' or 'structural'.");
  }
  const maxChunksPerFile = typeof rawIndexing.maxChunksPerFile === "number"
    && Number.isFinite(rawIndexing.maxChunksPerFile)
    ? Math.min(0xffff_ffff, Math.max(1, Math.floor(rawIndexing.maxChunksPerFile)))
    : defaultIndexing.maxChunksPerFile;
  const indexing: IndexingConfig & { includeIgnored: string[]; includeExcluded: string[] } = {
    mode: rawIndexing.mode === "structural" || rawIndexing.mode === "hybrid"
      ? rawIndexing.mode
      : defaultIndexing.mode,
    autoIndex: typeof rawIndexing.autoIndex === "boolean" ? rawIndexing.autoIndex : defaultIndexing.autoIndex,
    autoIndexOnStartup: typeof rawIndexing.autoIndexOnStartup === "boolean"
      ? rawIndexing.autoIndexOnStartup
      : defaultIndexing.autoIndexOnStartup,
    autoIndexWaitMs: typeof rawIndexing.autoIndexWaitMs === "number"
      ? Math.min(MAX_AUTO_INDEX_WAIT_MS, Math.max(0, Math.floor(rawIndexing.autoIndexWaitMs)))
      : defaultIndexing.autoIndexWaitMs,
    autoIndexMaxRetries: typeof rawIndexing.autoIndexMaxRetries === "number"
      ? Math.min(10, Math.max(0, Math.floor(rawIndexing.autoIndexMaxRetries)))
      : defaultIndexing.autoIndexMaxRetries,
    autoIndexRetryDelayMs: typeof rawIndexing.autoIndexRetryDelayMs === "number"
      ? Math.min(10_000, Math.max(10, Math.floor(rawIndexing.autoIndexRetryDelayMs)))
      : defaultIndexing.autoIndexRetryDelayMs,
    watchFiles: typeof rawIndexing.watchFiles === "boolean" ? rawIndexing.watchFiles : defaultIndexing.watchFiles,
    allowForceRebuild: typeof rawIndexing.allowForceRebuild === "boolean"
      ? rawIndexing.allowForceRebuild
      : defaultIndexing.allowForceRebuild,
    pauseBackgroundIndexingOnBattery: typeof rawIndexing.pauseBackgroundIndexingOnBattery === "boolean"
      ? rawIndexing.pauseBackgroundIndexingOnBattery
      : defaultIndexing.pauseBackgroundIndexingOnBattery,
    maxFileSize: typeof rawIndexing.maxFileSize === "number" ? rawIndexing.maxFileSize : defaultIndexing.maxFileSize,
    maxChunksPerFile,
    semanticOnly: typeof rawIndexing.semanticOnly === "boolean" ? rawIndexing.semanticOnly : defaultIndexing.semanticOnly,
    retries: typeof rawIndexing.retries === "number" ? rawIndexing.retries : defaultIndexing.retries,
    retryDelayMs: typeof rawIndexing.retryDelayMs === "number" ? rawIndexing.retryDelayMs : defaultIndexing.retryDelayMs,
    autoGc: typeof rawIndexing.autoGc === "boolean" ? rawIndexing.autoGc : defaultIndexing.autoGc,
    gcIntervalDays: typeof rawIndexing.gcIntervalDays === "number" ? Math.max(1, rawIndexing.gcIntervalDays) : defaultIndexing.gcIntervalDays,
    gcOrphanThreshold: typeof rawIndexing.gcOrphanThreshold === "number" ? Math.max(0, rawIndexing.gcOrphanThreshold) : defaultIndexing.gcOrphanThreshold,
    requireProjectMarker: typeof rawIndexing.requireProjectMarker === "boolean" ? rawIndexing.requireProjectMarker : defaultIndexing.requireProjectMarker,
    maxDepth: typeof rawIndexing.maxDepth === "number" ? (rawIndexing.maxDepth < -1 ? -1 : rawIndexing.maxDepth) : defaultIndexing.maxDepth,
    maxFilesPerDirectory: typeof rawIndexing.maxFilesPerDirectory === "number" ? Math.max(1, rawIndexing.maxFilesPerDirectory) : defaultIndexing.maxFilesPerDirectory,
    includeIgnored: isStringArray(rawIndexing.includeIgnored)
      ? rawIndexing.includeIgnored.filter((value) => value.trim().length > 0).map((value) => value.trim())
      : defaultIndexing.includeIgnored ?? [],
    includeExcluded: isStringArray(rawIndexing.includeExcluded)
      ? rawIndexing.includeExcluded
        .map((value) => value.trim().replace(/\\/g, "/").replace(/^\.\/+/, ""))
        .filter((value) => value.length > 0)
      : defaultIndexing.includeExcluded ?? [],
    fallbackToTextOnMaxChunks: typeof rawIndexing.fallbackToTextOnMaxChunks === "boolean" ? rawIndexing.fallbackToTextOnMaxChunks : defaultIndexing.fallbackToTextOnMaxChunks,
    linesPerChunk: typeof rawIndexing.linesPerChunk === "number" && Number.isFinite(rawIndexing.linesPerChunk) ? Math.min(Math.max(1, Math.floor(rawIndexing.linesPerChunk)), 4294967295) : defaultIndexing.linesPerChunk,
    gitBlame: {
      enabled: rawIndexing.gitBlame && typeof rawIndexing.gitBlame === "object" && typeof (rawIndexing.gitBlame as Record<string, unknown>).enabled === "boolean"
        ? (rawIndexing.gitBlame as { enabled: boolean }).enabled
        : defaultIndexing.gitBlame.enabled,
    },
    scipTypeScript: {
      enabled: typeof rawScipTypeScript.enabled === "boolean"
        ? rawScipTypeScript.enabled
        : defaultIndexing.scipTypeScript.enabled,
      indexFile: typeof rawScipTypeScript.indexFile === "string"
        ? rawScipTypeScript.indexFile.trim()
        : defaultIndexing.scipTypeScript.indexFile,
      decoderCommand: typeof rawScipTypeScript.decoderCommand === "string"
        ? rawScipTypeScript.decoderCommand.trim()
        : defaultIndexing.scipTypeScript.decoderCommand,
      timeoutMs: typeof rawScipTypeScript.timeoutMs === "number" && Number.isFinite(rawScipTypeScript.timeoutMs)
        ? Math.min(300_000, Math.max(1_000, Math.floor(rawScipTypeScript.timeoutMs)))
        : defaultIndexing.scipTypeScript.timeoutMs,
      maxOutputBytes: typeof rawScipTypeScript.maxOutputBytes === "number" && Number.isFinite(rawScipTypeScript.maxOutputBytes)
        ? Math.min(256 * 1024 * 1024, Math.max(1024 * 1024, Math.floor(rawScipTypeScript.maxOutputBytes)))
        : defaultIndexing.scipTypeScript.maxOutputBytes,
      requireFreshIndex: typeof rawScipTypeScript.requireFreshIndex === "boolean"
        ? rawScipTypeScript.requireFreshIndex
        : defaultIndexing.scipTypeScript.requireFreshIndex,
    },
  };

  const rawSearch = (input.search && typeof input.search === "object" ? input.search : {}) as Record<string, unknown>;
  const search: SearchConfig = {
    maxResults: typeof rawSearch.maxResults === "number" ? rawSearch.maxResults : defaultSearch.maxResults,
    minScore: typeof rawSearch.minScore === "number" ? rawSearch.minScore : defaultSearch.minScore,
    includeContext: typeof rawSearch.includeContext === "boolean" ? rawSearch.includeContext : defaultSearch.includeContext,
    hybridWeight: typeof rawSearch.hybridWeight === "number" ? Math.min(1, Math.max(0, rawSearch.hybridWeight)) : defaultSearch.hybridWeight,
    fusionStrategy: isValidFusionStrategy(rawSearch.fusionStrategy) ? rawSearch.fusionStrategy : defaultSearch.fusionStrategy,
    rrfK: typeof rawSearch.rrfK === "number" ? Math.max(1, Math.floor(rawSearch.rrfK)) : defaultSearch.rrfK,
    rerankTopN: typeof rawSearch.rerankTopN === "number" ? Math.min(200, Math.max(0, Math.floor(rawSearch.rerankTopN))) : defaultSearch.rerankTopN,
    contextLines: typeof rawSearch.contextLines === "number" ? Math.min(50, Math.max(0, rawSearch.contextLines)) : defaultSearch.contextLines,
    routingHints: typeof rawSearch.routingHints === "boolean" ? rawSearch.routingHints : defaultSearch.routingHints,
    routingGraphHandoffHints: typeof rawSearch.routingGraphHandoffHints === "boolean" ? rawSearch.routingGraphHandoffHints : defaultSearch.routingGraphHandoffHints,
    routingHintRole: rawSearch.routingHintRole === "developer" || rawSearch.routingHintRole === "system"
      ? rawSearch.routingHintRole
      : defaultSearch.routingHintRole,
    communityBoost: typeof rawSearch.communityBoost === "number" && Number.isFinite(rawSearch.communityBoost)
      ? Math.min(1, Math.max(0, rawSearch.communityBoost))
      : defaultSearch.communityBoost,
  };

  const rawDebug = (input.debug && typeof input.debug === "object" ? input.debug : {}) as Record<string, unknown>;
  const debug: DebugConfig = {
    enabled: typeof rawDebug.enabled === "boolean" ? rawDebug.enabled : defaultDebug.enabled,
    logLevel: isValidLogLevel(rawDebug.logLevel) ? rawDebug.logLevel : defaultDebug.logLevel,
    logSearch: typeof rawDebug.logSearch === "boolean" ? rawDebug.logSearch : defaultDebug.logSearch,
    logEmbedding: typeof rawDebug.logEmbedding === "boolean" ? rawDebug.logEmbedding : defaultDebug.logEmbedding,
    logCache: typeof rawDebug.logCache === "boolean" ? rawDebug.logCache : defaultDebug.logCache,
    logGc: typeof rawDebug.logGc === "boolean" ? rawDebug.logGc : defaultDebug.logGc,
    logBranch: typeof rawDebug.logBranch === "boolean" ? rawDebug.logBranch : defaultDebug.logBranch,
    metrics: typeof rawDebug.metrics === "boolean" ? rawDebug.metrics : defaultDebug.metrics,
  };

  const rawEffectivenessMetrics = (
    input.effectivenessMetrics && typeof input.effectivenessMetrics === "object"
      ? input.effectivenessMetrics
      : {}
  ) as Record<string, unknown>;
  const effectivenessMetrics: EffectivenessMetricsConfig = {
    enabled: rawEffectivenessMetrics.enabled === true,
  };

  const rawMcp = (input.mcp && typeof input.mcp === "object" ? input.mcp : {}) as Record<string, unknown>;
  const configuredStallTimeout = rawMcp.stallTimeoutMs;
  const mcp: McpConfig = {
    stallTimeoutMs: typeof configuredStallTimeout === "number"
      && Number.isFinite(configuredStallTimeout)
      && configuredStallTimeout >= 0
      ? configuredStallTimeout === 0
        ? 0
        : Math.min(
          MAX_MCP_STALL_TIMEOUT_MS,
          Math.max(1000, Math.floor(configuredStallTimeout)),
        )
      : defaultMcp.stallTimeoutMs,
  };

  const rawKnowledgeBases = input.knowledgeBases;
  const knowledgeBases: string[] = isStringArray(rawKnowledgeBases)
    ? rawKnowledgeBases.filter(p => typeof p === "string" && p.trim().length > 0).map(p => p.trim())
    : [];

  const rawAdditionalInclude = input.additionalInclude;
  const additionalInclude: string[] = isStringArray(rawAdditionalInclude)
    ? rawAdditionalInclude
      .filter(p => typeof p === "string" && p.trim().length > 0)
      .map(p => p.trim())
    : [];

  let embeddingProvider: EmbeddingProvider | 'custom' | 'auto';
  let embeddingModel: EmbeddingModelName | undefined;
  let customProvider: CustomProviderConfig | undefined;
  let reranker: RerankerConfig | undefined;

  const githubCopilotDeprecationMessage =
    "`embeddingProvider: \"github-copilot\"` is deprecated and no longer available. " +
    "Migrate existing configs to `embeddingProvider: \"google\"` and select an explicit Google model. " +
    "For existing indexes, run `index_codebase` with `force: true` after changing to `gemini-embedding-001` " +
    "or `gemini-embedding-2` to rebuild embeddings. See docs/configuration.md for details.";

  if (embeddingProviderValue === 'custom') {
    embeddingProvider = 'custom';
    const rawCustom = (input.customProvider && typeof input.customProvider === 'object' ? input.customProvider : null) as Record<string, unknown> | null;
    const baseUrlValue = getResolvedString(rawCustom?.baseUrl, "$root.customProvider.baseUrl");
    const modelValue = getResolvedString(rawCustom?.model, "$root.customProvider.model");
    const apiKeyValue = getResolvedString(rawCustom?.apiKey, "$root.customProvider.apiKey");
    if (rawCustom && typeof baseUrlValue === 'string' && baseUrlValue.trim().length > 0 && typeof modelValue === 'string' && modelValue.trim().length > 0 && typeof rawCustom.dimensions === 'number' && Number.isInteger(rawCustom.dimensions) && rawCustom.dimensions > 0) {
      customProvider = {
        baseUrl: baseUrlValue.trim().replace(/\/+$/, ''),
        model: modelValue,
        dimensions: rawCustom.dimensions,
        apiKey: apiKeyValue,
        maxTokens: typeof rawCustom.maxTokens === 'number' ? rawCustom.maxTokens : undefined,
        timeoutMs: typeof rawCustom.timeoutMs === 'number' ? Math.max(1000, rawCustom.timeoutMs) : undefined,
        concurrency: typeof rawCustom.concurrency === 'number' ? Math.max(1, Math.floor(rawCustom.concurrency)) : undefined,
        requestIntervalMs: typeof rawCustom.requestIntervalMs === 'number' ? Math.max(0, Math.floor(rawCustom.requestIntervalMs)) : undefined,
        maxBatchSize: typeof rawCustom.maxBatchSize === 'number'
          ? Math.max(1, Math.floor(rawCustom.maxBatchSize))
          : typeof rawCustom.max_batch_size === 'number'
            ? Math.max(1, Math.floor(rawCustom.max_batch_size))
            : undefined,
      };
      // Warn if baseUrl doesn't end with an API version path like /v1.
      // Note: using console.warn here because Logger isn't initialized yet at config parse time.
      // Keep this message free of parsed config values: customProvider carries apiKey in the same
      // object literal, so interpolating any of its fields into a log trips static analysis for
      // clear-text logging of secrets, and an unescaped baseUrl can itself embed credentials.
      if (!/\/v\d+\/?$/.test(customProvider.baseUrl)) {
        console.warn(
          "[codebase-index] Warning: customProvider.baseUrl does not end with an API version path like /v1. " +
          "The plugin appends /embeddings automatically, so the request URL is <customProvider.baseUrl>/embeddings. " +
          "If your provider expects /v1/embeddings, set customProvider.baseUrl to end with /v1."
        );
      }
    } else {
      throw new Error(
        "embeddingProvider is 'custom' but customProvider config is missing or invalid. " +
        "Required fields: baseUrl (string), model (string), dimensions (positive integer)."
      );
    }
  } else if (isValidProvider(embeddingProviderValue)) {
    embeddingProvider = embeddingProviderValue;
    const rawEmbeddingModel = input.embeddingModel;
    const embeddingModelValue = getResolvedString(rawEmbeddingModel, "$root.embeddingModel");
    if (input.embeddingFallback && embeddingProvider === "ollama" && !embeddingModelValue?.trim()) {
      throw new Error("embeddingFallback requires an explicit non-empty Ollama model string.");
    }
    if (typeof rawEmbeddingModel === "string") {
      if (embeddingModelValue) {
        embeddingModel = isValidModel(embeddingModelValue, embeddingProvider) ? embeddingModelValue : DEFAULT_PROVIDER_MODELS[embeddingProvider];
      }
    } else if (rawEmbeddingModel) {
      embeddingModel = DEFAULT_PROVIDER_MODELS[embeddingProvider];
    }
  } else if (embeddingProviderValue === 'github-copilot') {
    throw new Error(githubCopilotDeprecationMessage);
  } else {
    embeddingProvider = 'auto';
  }

  const rawReranker = (input.reranker && typeof input.reranker === "object"
    ? input.reranker
    : {}) as Record<string, unknown>;
  const rerankerEnabled = typeof rawReranker.enabled === "boolean" ? rawReranker.enabled : false;
  if (rerankerEnabled) {
    const provider = isValidRerankerProvider(rawReranker.provider) ? rawReranker.provider : "custom";
    const model = getResolvedString(rawReranker.model, "$root.reranker.model");
    if (!model || model.trim().length === 0) {
      throw new Error("reranker is enabled but reranker.model is missing or invalid.");
    }

    const configuredBaseUrl = getResolvedString(rawReranker.baseUrl, "$root.reranker.baseUrl");
    const baseUrl = configuredBaseUrl?.trim() || getDefaultRerankerBaseUrl(provider);
    if (baseUrl.length === 0) {
      throw new Error("reranker is enabled but reranker.baseUrl is missing or invalid for provider 'custom'.");
    }

    const apiKey = getResolvedString(rawReranker.apiKey, "$root.reranker.apiKey");
    if ((provider === "cohere" || provider === "jina") && (!apiKey || apiKey.trim().length === 0)) {
      throw new Error(`reranker provider '${provider}' requires reranker.apiKey when enabled.`);
    }

    reranker = {
      enabled: true,
      provider,
      model: model.trim(),
      baseUrl: baseUrl.replace(/\/+$/, ""),
      apiKey: apiKey?.trim() || undefined,
      topN: typeof rawReranker.topN === "number" ? Math.min(50, Math.max(1, Math.floor(rawReranker.topN))) : 15,
      timeoutMs: typeof rawReranker.timeoutMs === "number" ? Math.max(1000, Math.floor(rawReranker.timeoutMs)) : 10000,
    };
  }

  const rawEmbedding = (input.embedding && typeof input.embedding === "object" ? input.embedding : {}) as Record<string, unknown>;
  const rawEmbeddingBatch = (rawEmbedding.batch && typeof rawEmbedding.batch === "object" ? rawEmbedding.batch : null) as Record<string, unknown> | null;
  const embeddingMaxBatchItems = typeof rawEmbeddingBatch?.maxBatchItems === "number"
    && Number.isFinite(rawEmbeddingBatch.maxBatchItems)
    ? Math.max(1, Math.floor(rawEmbeddingBatch.maxBatchItems))
    : undefined;
  const embeddingMaxBatchTokens = typeof rawEmbeddingBatch?.maxBatchTokens === "number"
    && Number.isFinite(rawEmbeddingBatch.maxBatchTokens)
    ? Math.max(1, Math.floor(rawEmbeddingBatch.maxBatchTokens))
    : undefined;
  const embedding: EmbeddingConfig = (embeddingMaxBatchItems !== undefined || embeddingMaxBatchTokens !== undefined)
    ? {
        batch: {
          ...(embeddingMaxBatchItems !== undefined ? { maxBatchItems: embeddingMaxBatchItems } : {}),
          ...(embeddingMaxBatchTokens !== undefined ? { maxBatchTokens: embeddingMaxBatchTokens } : {}),
        },
      }
    : {};

  return {
    embeddingProvider,
    embeddingModel,
    customProvider,
    embeddingFallback: parseEmbeddingFallback(input.embeddingFallback, embeddingProvider, embeddingModel, customProvider),
    embedding,
    scope: isValidScope(scopeValue) ? scopeValue : "project",
    include: includeValue ?? DEFAULT_INCLUDE,
    exclude: excludeValue === undefined || hasDerivedDefaultExclude
      ? createDefaultExcludePatterns()
      : excludeValue,
    additionalInclude,
    indexing,
    search,
    debug,
    effectivenessMetrics,
    mcp,
    reranker,
    knowledgeBases,
    repositoryHistory: parseRepositoryHistoryConfig(input.repositoryHistory),
  };
}

export function getDefaultModelForProvider(provider: EmbeddingProvider): EmbeddingModelInfo {
  const models = EMBEDDING_MODELS[provider];
  const providerDefault = DEFAULT_PROVIDER_MODELS[provider];
  return models[providerDefault as keyof typeof models];
}

/**
 * Built-in embedding providers derived from the static EMBEDDING_MODELS catalog.
 * 'custom' is intentionally excluded from this union because it has no static model
 * catalog — its model/dimensions/config are entirely user-defined at runtime via
 * CustomProviderConfig. Code that handles all providers uses `EmbeddingProvider | 'custom'`.
 */
export type EmbeddingProvider = keyof typeof EMBEDDING_MODELS;

export const availableProviders: EmbeddingProvider[] = Object.keys(EMBEDDING_MODELS) as EmbeddingProvider[];

export const autoDetectProviders: EmbeddingProvider[] = AUTO_DETECT_PROVIDER_ORDER.filter(
  (provider): provider is EmbeddingProvider => provider in EMBEDDING_MODELS,
);

export type ProviderModels = {
  [P in keyof typeof EMBEDDING_MODELS]: P extends "ollama"
    ? string
    : keyof (typeof EMBEDDING_MODELS)[P]
}

export type EmbeddingModelName = ProviderModels[keyof ProviderModels];

/** Shared fields across all embedding model types (built-in and custom) */
export interface BaseModelInfo {
  model: string;
  dimensions: number;
  maxTokens: number;
  costPer1MTokens: number;
}

export interface GoogleEmbeddingModelInfo extends BaseModelInfo {
  provider: "google";
  taskAble: boolean;
  promptStyle?: "embedding-2";
}

export type EmbeddingProviderModelInfo = {
  [P in EmbeddingProvider]: P extends "ollama" | "openai"
    ? BaseModelInfo & { provider: P }
    : P extends "google"
      ? GoogleEmbeddingModelInfo
    : (typeof EMBEDDING_MODELS)[P][keyof (typeof EMBEDDING_MODELS)[P]]
}

export type EmbeddingModelInfo = EmbeddingProviderModelInfo[EmbeddingProvider];
