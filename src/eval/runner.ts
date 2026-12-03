import * as crypto from "node:crypto";
import { existsSync } from "fs";
import * as path from "path";
import { performance } from "perf_hooks";

import { Indexer, type SearchResult } from "../indexer/index.js";
import type { CallEdgeData, SymbolData } from "../native/index.js";
import { resolveSearchContext } from "../tools/context.js";
import { resolveCodebaseEditContextWithDependencies, type CodebaseEditContextEvidence } from "../tools/edit-context.js";
import {
  getCallGraphDataForIndexer,
  getArchitectureContextForIndexer,
  implementationLookupForIndexer,
  type CallGraphDataResult,
} from "../tools/operations.js";
import { DEFAULT_CONTEXT_PACK_TOKEN_BUDGET } from "../tools/utils.js";

import { evaluateBudgetGate } from "./budget.js";
import { compareSummaries } from "./compare.js";
import { buildPerQueryResult, computeEvalMetrics } from "./metrics.js";
import {
  getEmbeddingCostPer1MTokens,
  loadParsedConfig,
  resolveEvalIndexPathOverride,
  resolveSearchConfig,
  toAbsolute,
} from "./runner-config.js";
import {
  createSummaryMarkdown,
  createRunDirectory,
  loadSummary,
  writeJson,
  writeText,
  buildPerQueryArtifact,
} from "./reports.js";
import { loadBudget, loadGoldenDataset } from "./schema.js";
import type {
  EvalComparison,
  EvalGateResult,
  EvalResolvedRoute,
  EvalRunOptions,
  EvalSearchResult,
  GoldenDataset,
  GoldenQuery,
  EvalSummary,
  PerQueryEvalResult,
  SweepAggregateReport,
  SweepDefinition,
  SweepRunSummary,
} from "./types.js";

function normalizeForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeForFingerprint(entry));
  }

  if (value && typeof value === "object") {
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const normalizedValue = normalizeForFingerprint((value as Record<string, unknown>)[key]);
      if (normalizedValue !== undefined) {
        normalized[key] = normalizedValue;
      }
    }

    return normalized;
  }

  return value;
}

function buildDatasetFingerprint(dataset: GoldenDataset): string {
  const canonical = JSON.stringify(normalizeForFingerprint(dataset));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function normalizedPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

function toEvalSearchResult(result: SearchResult): EvalSearchResult {
  return {
    filePath: result.filePath,
    startLine: result.startLine,
    endLine: result.endLine,
    score: result.score,
    chunkType: result.chunkType,
    name: result.name,
  };
}

function callerResult(edge: CallEdgeData): EvalSearchResult | undefined {
  if (!edge.fromSymbolFilePath) return undefined;
  return {
    filePath: edge.fromSymbolFilePath,
    startLine: edge.line,
    endLine: edge.line,
    score: 0,
    chunkType: "graph-caller",
    name: edge.fromSymbolName,
    graphDirection: "caller",
  };
}

function calleeResult(edge: CallEdgeData, symbols: SymbolData[]): EvalSearchResult | undefined {
  const symbol = edge.toSymbolId
    ? symbols.find((candidate) => candidate.id === edge.toSymbolId)
    : symbols.filter((candidate) => candidate.name === edge.targetName).length === 1
      ? symbols.find((candidate) => candidate.name === edge.targetName)
      : undefined;
  if (!symbol) return undefined;
  return {
    filePath: symbol.filePath,
    startLine: symbol.startLine,
    endLine: symbol.endLine,
    score: 0,
    chunkType: "graph-callee",
    name: symbol.name,
    graphDirection: "callee",
  };
}

function architectureEvidenceResults(
  result: Awaited<ReturnType<typeof getArchitectureContextForIndexer>>,
): { results: EvalSearchResult[]; candidateCount: number } {
  const candidates: EvalSearchResult[] = [];
  for (const module of result.modules) {
    for (const evidence of module.evidence) {
      candidates.push({
        filePath: evidence.filePath,
        startLine: evidence.line || undefined,
        endLine: evidence.line || undefined,
        score: 1,
        chunkType: "architecture-module",
        name: evidence.symbol,
      });
    }
  }
  for (const boundary of result.boundaries) {
    for (const evidence of boundary.evidence) {
      candidates.push({
        filePath: evidence.fromFilePath,
        score: 0.75,
        chunkType: "architecture-boundary",
        name: evidence.fromSymbol,
      });
      candidates.push({
        filePath: evidence.toFilePath,
        score: 0.75,
        chunkType: "architecture-boundary",
        name: evidence.toSymbol,
      });
    }
  }
  for (const hub of result.hubs) {
    candidates.push({
      filePath: hub.filePath,
      score: 0.5,
      chunkType: "architecture-hub",
      name: hub.symbol,
    });
  }

  const seen = new Set<string>();
  const results = candidates.filter((candidate) => {
    const key = `${normalizedPath(candidate.filePath)}::${candidate.name ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { results, candidateCount: candidates.length };
}

interface RetrievalOutcome {
  results: EvalSearchResult[];
  resolvedRoute: EvalResolvedRoute;
  routedQuery: string;
  context?: Parameters<typeof buildPerQueryResult>[5];
  latencyMs: number;
}

async function runArchitectureContextQuery(
  indexer: Indexer,
  projectRoot: string,
  query: GoldenQuery,
  start: number,
): Promise<RetrievalOutcome> {
  const architecture = await getArchitectureContextForIndexer(indexer, projectRoot, {
    query: query.query,
    directory: query.args?.directory,
    depth: query.args?.depth,
    tokenBudget: query.args?.tokenBudget,
    includeRecentActivity: false,
  });
  const evidence = architectureEvidenceResults(architecture);
  return {
    results: evidence.results,
    resolvedRoute: "search",
    routedQuery: query.query,
    context: {
      tokenBudget: architecture.tokenBudget,
      responseTokens: architecture.tokenEstimate,
      candidateCount: evidence.candidateCount,
      deduplicatedCount: evidence.results.length,
      omittedCount: Object.values(architecture.omitted).reduce((total, value) => total + value, 0),
    },
    latencyMs: performance.now() - start,
  };
}

async function runEditContextQuery(
  indexer: Indexer,
  projectRoot: string,
  query: GoldenQuery,
  start: number,
): Promise<RetrievalOutcome> {
  let selectedEvidence: CodebaseEditContextEvidence = { sources: [], callers: [], callees: [], testReferences: [] };
  let callers: CallGraphDataResult | undefined;

  const editContext = await resolveCodebaseEditContextWithDependencies({
    query: query.query,
    symbol: query.args?.symbol,
    filePath: query.args?.filePath,
    callerLimit: query.args?.callerLimit,
    calleeLimit: query.args?.calleeLimit,
    tokenBudget: query.args?.tokenBudget,
  }, {
    projectRoot,
    onSelectedEvidence: (evidence) => { selectedEvidence = evidence; },
    searchCodebase: (searchQuery, options) => indexer.search(searchQuery, options?.limit, {
      filterByBranch: !!query.expected.branch,
    }),
    implementationLookup: (symbol, options, control) =>
      implementationLookupForIndexer(indexer, projectRoot, symbol, options, control),
    getCallGraphData: async (params) => {
      const result = await getCallGraphDataForIndexer(indexer, projectRoot, params);
      if (params.direction === "callers") callers = result;
      return result;
    },
  });

  const resolution = callers?.resolution;
  const results = selectedEvidence.sources.map(toEvalSearchResult);

  if (query.expected.graphNeighbor) {
    const symbols = await indexer.getCallGraphSymbols();
    results.push(
      ...selectedEvidence.callers.map(callerResult).filter((item): item is EvalSearchResult => item !== undefined),
      ...selectedEvidence.callees.map((edge) => calleeResult(edge, symbols)).filter((item): item is EvalSearchResult => item !== undefined),
    );
  }

  return {
    results,
    resolvedRoute: resolution?.status === "resolved" ? "definition" : "search",
    routedQuery: query.args?.symbol ?? query.query,
    context: {
      tokenBudget: editContext.details.tokenBudget,
      responseTokens: editContext.details.tokenEstimate,
      candidateCount: results.length,
      deduplicatedCount: results.length,
      omittedCount: 0,
    },
    latencyMs: performance.now() - start,
  };
}

async function retrieveQuery(
  indexer: Indexer,
  projectRoot: string,
  query: GoldenQuery,
): Promise<RetrievalOutcome> {
  const start = performance.now();
  switch (query.retrievalMode) {
    case "architecture":
      return runArchitectureContextQuery(indexer, projectRoot, query, start);
    case "edit-context":
      return runEditContextQuery(indexer, projectRoot, query, start);
    case "context": {
      const contextResult = await resolveSearchContext({
        query: query.query,
        symbol: query.args?.symbol,
        fileType: query.args?.fileType,
        directory: query.args?.directory,
        allowUnscopedRecovery: query.args?.allowUnscopedRecovery,
        limit: 10,
        tokenBudget: DEFAULT_CONTEXT_PACK_TOKEN_BUDGET,
      }, {
        lookup: (symbol, limit, scope, exactSymbol) =>
          implementationLookupForIndexer(indexer, projectRoot, symbol, {
            ...scope,
            limit,
            exactSymbol,
            metadataOnly: true,
            filterByBranch: !!query.expected.branch,
            useSearchPathFilters: true,
          }),
        search: (searchQuery, limit, scope, _trace, searchOptions) => indexer.search(searchQuery, limit, {
          metadataOnly: true,
          filterByBranch: !!query.expected.branch,
          definitionIntent: false,
          fileType: scope.fileType,
          directory: scope.directory,
          prioritizeSourcePaths: searchOptions?.prioritizeSourcePaths,
        }),
      });
      const details = contextResult.details;
      const results = details?.results ?? [];
      const latencyMs = performance.now() - start;

      const successfulRecoveryAttempt = details?.recovery?.successfulAttemptIndex;
      const recoveryAttempts = details?.recovery?.attempts ?? [];
      const recoveryRelaxed = successfulRecoveryAttempt === undefined
        ? false
        : (recoveryAttempts[successfulRecoveryAttempt]?.relaxedFields.length ?? 0) > 0;
      const recoveryUsed = recoveryAttempts.length > 1
        || recoveryAttempts.some((attempt) => attempt.relaxedFields.length > 0);

      return {
        results,
        resolvedRoute: details?.route === "definition" ? "definition" : "search",
        routedQuery: details?.routedQuery ?? query.query,
        context: details ? {
          tokenBudget: details.tokenBudget,
          responseTokens: details.tokenEstimate,
          candidateCount: details.candidateCount ?? 0,
          deduplicatedCount: details.deduplicatedCount ?? 0,
          omittedCount: details.omittedCount ?? 0,
          recoveryUsed,
          recoveryRelaxed,
        } : undefined,
        latencyMs,
      };
    }
    case "search":
    case undefined: {
      const results = await indexer.search(query.query, 10, {
        metadataOnly: true,
        filterByBranch: !!query.expected.branch,
        fileType: query.args?.fileType,
        directory: query.args?.directory,
      });
      const latencyMs = performance.now() - start;
      return { results, resolvedRoute: "search", routedQuery: query.query, latencyMs };
    }
  }
}

function writeBaselineComparison(summary: EvalSummary, baselinePath: string, outputDir: string): EvalComparison {
  const baseline = loadSummary(baselinePath);
  const comparison = compareSummaries(summary, baseline, baselinePath);
  writeJson(path.join(outputDir, "compare.json"), comparison);
  return comparison;
}

export interface EvalRunResult {
  outputDir: string;
  summary: EvalSummary;
  perQuery: PerQueryEvalResult[];
  comparison?: EvalComparison;
  gate?: EvalGateResult;
}

export async function runEvaluation(options: EvalRunOptions): Promise<EvalRunResult> {
  const datasetPath = toAbsolute(options.projectRoot, options.datasetPath);
  const againstPath = options.againstPath ? toAbsolute(options.projectRoot, options.againstPath) : undefined;
  const budgetPath = options.budgetPath ? toAbsolute(options.projectRoot, options.budgetPath) : undefined;

  const dataset = loadGoldenDataset(datasetPath);

  const parsedConfig = loadParsedConfig(options.projectRoot, options.configPath);
  const effectiveConfig = resolveSearchConfig(parsedConfig, options.searchOverrides);

  const indexer = new Indexer(options.projectRoot, effectiveConfig, "opencode", {
    indexPath: resolveEvalIndexPathOverride(options.projectRoot, effectiveConfig),
  });

  try {
    if (options.reindex) {
      await indexer.forceIndex();
    } else {
      await indexer.index();
    }

    if (options.ciMode) {
      const indexStatus = await indexer.getStatus();
      if (effectiveConfig.indexing.mode === "structural") {
        if (!indexStatus.indexed || (indexStatus.branchReadiness?.activeCatalogChunkCount ?? 0) <= 0) {
          throw new Error("Evaluation structural index is not ready: the active branch catalog is empty or unusable.");
        }
      } else if (!indexStatus.indexed || indexStatus.vectorCount === 0) {
        const failedBatchDetails = indexStatus.failedBatchesCount > 0
          ? ` ${indexStatus.failedBatchesCount} embedding batch(es) failed; diagnostics: ${indexStatus.failedBatchesPath ?? "unavailable"}.`
          : "";
        throw new Error(
          `Evaluation reindex produced no searchable vectors.${failedBatchDetails} Check the embedding provider and indexing diagnostics before evaluating retrieval quality.`
        );
      }
    }

    const perQuery: PerQueryEvalResult[] = [];

    for (const query of dataset.queries) {
      if (query.expected.branch && query.expected.branch !== indexer.getCurrentBranch()) {
        throw new Error(
          `Query '${query.id}' expects branch '${query.expected.branch}', but current branch is '${indexer.getCurrentBranch()}'. Switch branch before running this dataset.`
        );
      }

      const outcome = await retrieveQuery(indexer, options.projectRoot, query);

      const materialized: EvalSearchResult[] = outcome.results.map((item) => {
        const graphDirection: EvalSearchResult["graphDirection"] = "graphDirection" in item
          && (item.graphDirection === "caller" || item.graphDirection === "callee")
          ? item.graphDirection
          : undefined;
        return {
          filePath: item.filePath,
          startLine: item.startLine,
          endLine: item.endLine,
          score: item.score,
          chunkType: item.chunkType,
          name: item.name,
          graphDirection,
        };
      });

      perQuery.push(buildPerQueryResult(query, materialized, outcome.latencyMs, 10, outcome, outcome.context));
    }

    const logger = indexer.getLogger();
    const metricSnapshot = logger.getMetrics();

    const costPer1MTokensUsd = getEmbeddingCostPer1MTokens(effectiveConfig.embeddingProvider);

    const summary: EvalSummary = {
      generatedAt: new Date().toISOString(),
      projectRoot: options.projectRoot,
      datasetPath,
      datasetName: dataset.name,
      datasetVersion: dataset.version,
      datasetFingerprint: buildDatasetFingerprint(dataset),
      queryCount: dataset.queries.length,
      topK: 10,
      searchConfig: {
        fusionStrategy: effectiveConfig.search.fusionStrategy,
        hybridWeight: effectiveConfig.search.hybridWeight,
        rrfK: effectiveConfig.search.rrfK,
        rerankTopN: effectiveConfig.search.rerankTopN,
      },
      metrics: computeEvalMetrics(
        dataset.queries,
        perQuery,
        metricSnapshot.embeddingApiCalls,
        metricSnapshot.embeddingTokensUsed,
        costPer1MTokensUsd
      ),
    };

    const outputDir = createRunDirectory(toAbsolute(options.projectRoot, options.outputRoot));
    const perQueryArtifact = buildPerQueryArtifact(perQuery);

    writeJson(path.join(outputDir, "summary.json"), summary);
    writeJson(path.join(outputDir, "per-query.json"), perQueryArtifact);

    let comparison: EvalComparison | undefined;
    if (againstPath) {
      comparison = writeBaselineComparison(summary, againstPath, outputDir);
    }

    let gate: EvalGateResult | undefined;
    if (options.ciMode) {
      if (!budgetPath) {
        throw new Error("CI mode requires --budget path");
      }
      const budget = loadBudget(budgetPath);

      if (!comparison && budget.baselinePath) {
        const resolvedBaseline = toAbsolute(options.projectRoot, budget.baselinePath);
        if (existsSync(resolvedBaseline)) {
          comparison = writeBaselineComparison(summary, resolvedBaseline, outputDir);
        } else if (budget.failOnMissingBaseline) {
          throw new Error(
            `Budget baseline is missing: ${resolvedBaseline}. Set failOnMissingBaseline=false to allow CI run without baseline.`
          );
        }
      }

      gate = evaluateBudgetGate(budget, summary, comparison);
    }

    const markdown = createSummaryMarkdown(summary, comparison, gate);
    writeText(path.join(outputDir, "summary.md"), markdown);

    return { outputDir, summary, perQuery, comparison, gate };
  } finally {
    await indexer.close();
  }
}

export async function runSweep(
  options: EvalRunOptions,
  sweep: SweepDefinition
): Promise<{ outputDir: string; aggregate: SweepAggregateReport }> {
  const fusionValues: Array<"rrf" | "weighted" | undefined> =
    sweep.fusionStrategy && sweep.fusionStrategy.length > 0
      ? [...sweep.fusionStrategy]
      : [undefined];
  const weightValues: Array<number | undefined> =
    sweep.hybridWeight && sweep.hybridWeight.length > 0 ? [...sweep.hybridWeight] : [undefined];
  const rrfValues: Array<number | undefined> =
    sweep.rrfK && sweep.rrfK.length > 0 ? [...sweep.rrfK] : [undefined];
  const rerankValues: Array<number | undefined> =
    sweep.rerankTopN && sweep.rerankTopN.length > 0 ? [...sweep.rerankTopN] : [undefined];

  const runs: SweepRunSummary[] = [];

  for (const fusion of fusionValues) {
    for (const hybridWeight of weightValues) {
      for (const rrfK of rrfValues) {
        for (const rerankTopN of rerankValues) {
          const run = await runEvaluation({
            ...options,
            searchOverrides: {
              ...options.searchOverrides,
              ...(fusion !== undefined ? { fusionStrategy: fusion } : {}),
              ...(hybridWeight !== undefined ? { hybridWeight } : {}),
              ...(rrfK !== undefined ? { rrfK } : {}),
              ...(rerankTopN !== undefined ? { rerankTopN } : {}),
            },
          });

          runs.push({
            searchConfig: run.summary.searchConfig,
            summary: run.summary,
            comparison: run.comparison,
            gate: run.gate,
          });
        }
      }
    }
  }

  const bestByHitAt5 = [...runs].sort(
    (a, b) => b.summary.metrics.hitAt5 - a.summary.metrics.hitAt5
  )[0];
  const bestByMrrAt10 = [...runs].sort(
    (a, b) => b.summary.metrics.mrrAt10 - a.summary.metrics.mrrAt10
  )[0];
  const bestByP95Latency = [...runs].sort(
    (a, b) => a.summary.metrics.latencyMs.p95 - b.summary.metrics.latencyMs.p95
  )[0];

  const outputDir = createRunDirectory(toAbsolute(options.projectRoot, options.outputRoot));
  const failedGateRuns = runs.filter((run) => run.gate && !run.gate.passed).length;
  const gatePassed = failedGateRuns === 0;
  const aggregate: SweepAggregateReport = {
    generatedAt: new Date().toISOString(),
    againstPath: options.againstPath,
    runCount: runs.length,
    runs,
    gatePassed,
    failedGateRuns,
    bestByHitAt5,
    bestByMrrAt10,
    bestByP95Latency,
  };

  writeJson(path.join(outputDir, "compare.json"), aggregate);
  const md = createSummaryMarkdown(
    bestByHitAt5?.summary ?? runs[0].summary,
    bestByHitAt5?.comparison,
    undefined,
    aggregate
  );
  writeText(path.join(outputDir, "summary.md"), md);
  writeJson(path.join(outputDir, "summary.json"), bestByHitAt5?.summary ?? runs[0].summary);

  return { outputDir, aggregate };
}
