import type { IndexStats, IndexProgress, SearchResult, HealthCheckResult, StatusResult } from "../indexer/index.js";
import type { CallGraphDataResult, CallGraphPathResult, CallGraphSymbolResolution, IndexStatusResult } from "./operations.js";
import type { LogEntry } from "../utils/logger.js";
import { clampContextPackTokenBudget, countContextTokens, fitTextToContextBudget, formatExactSearchHandoff } from "./context-pack.js";

export {
  clampContextPackTokenBudget,
  countContextTokens,
  fitTextToContextBudget,
  buildContextPack,
  MIN_CONTEXT_PACK_TOKEN_BUDGET,
  MAX_CONTEXT_PACK_TOKEN_BUDGET,
  DEFAULT_CONTEXT_PACK_TOKEN_BUDGET,
} from "./context-pack.js";
export type {
  ContextPackOptions,
  ContextPackResult,
  BudgetedTextResult,
} from "./context-pack.js";

const MAX_CONTENT_LINES = 30;

function truncateContent(content: string): string {
  const lines = content.split("\n");
  if (lines.length <= MAX_CONTENT_LINES) return content;
  return (
    lines.slice(0, MAX_CONTENT_LINES).join("\n") +
    `\n// ... (${lines.length - MAX_CONTENT_LINES} more lines)`
  );
}

export function formatIndexStats(stats: IndexStats, verbose: boolean = false): string {
  if (stats.resetCorruptedIndex) {
    return stats.warning ?? "Detected a corrupted local index and reset it during indexing. Run index_codebase again to rebuild search data.";
  }

  const lines: string[] = [];

  if (stats.failedChunks > 0) {
    lines.push(`INDEXING WARNING: ${stats.failedChunks} chunks failed to embed.`);
    if (stats.failedBatchesPath) {
      lines.push(`Inspect failed batches at: ${stats.failedBatchesPath}`);
    }
    lines.push("");
  }
  
  if (stats.indexedChunks === 0 && stats.removedChunks === 0) {
    lines.push(`${stats.totalFiles} files processed, ${stats.existingChunks} code chunks already up to date.`);
  } else if (stats.indexedChunks === 0) {
    lines.push(`${stats.totalFiles} files, removed ${stats.removedChunks} stale chunks, ${stats.existingChunks} chunks remain.`);
  } else {
    let main = stats.mode === "structural"
      ? `${stats.totalFiles} files processed, ${stats.indexedChunks} structural chunks indexed.`
      : `${stats.totalFiles} files processed, ${stats.indexedChunks} new chunks embedded.`;
    if (stats.existingChunks > 0) {
      main += ` ${stats.existingChunks} unchanged chunks skipped.`;
    }
    lines.push(main);

    if (stats.removedChunks > 0) {
      lines.push(`Removed ${stats.removedChunks} stale chunks.`);
    }

    if (stats.failedChunks > 0) {
      lines.push(`Failed: ${stats.failedChunks} chunks.`);
    }

    lines.push(stats.mode === "structural"
      ? `Duration: ${(stats.durationMs / 1000).toFixed(1)}s`
      : `Tokens: ${stats.tokensUsed.toLocaleString()}, Duration: ${(stats.durationMs / 1000).toFixed(1)}s`);
  }

  if (stats.parseFailures.length > 0) {
    lines.push("");
    const label = verbose ? "Files with no extractable chunks" : "Files not indexed";
    lines.push(`${label} (${stats.parseFailures.length}): ${stats.parseFailures.slice(0, 10).join(", ")}${stats.parseFailures.length > 10 ? "..." : ""}`);
  }

  if (verbose) {
    if (stats.skippedFiles.length > 0) {
      const tooLarge = stats.skippedFiles.filter(f => f.reason === "too_large");
      const excluded = stats.skippedFiles.filter(f => f.reason === "excluded");
      const gitignored = stats.skippedFiles.filter(f => f.reason === "gitignore");
      
      lines.push("");
      lines.push(`Skipped files: ${stats.skippedFiles.length}`);
      if (tooLarge.length > 0) {
        lines.push(`  Too large (${tooLarge.length}): ${tooLarge.slice(0, 5).map(f => f.path).join(", ")}${tooLarge.length > 5 ? "..." : ""}`);
      }
      if (excluded.length > 0) {
        lines.push(`  Excluded (${excluded.length}): ${excluded.slice(0, 5).map(f => f.path).join(", ")}${excluded.length > 5 ? "..." : ""}`);
      }
      if (gitignored.length > 0) {
        lines.push(`  Gitignored (${gitignored.length}): ${gitignored.slice(0, 5).map(f => f.path).join(", ")}${gitignored.length > 5 ? "..." : ""}`);
      }
    }

  }

  return lines.join("\n");
}

export function formatStatus(status: StatusResult | IndexStatusResult): string {
  const autoIndex = "autoIndex" in status ? status.autoIndex : undefined;
  const autoIndexLines = autoIndex ? formatAutoIndexStatus(autoIndex) : [];
  const freshness = "freshness" in status ? status.freshness : null;
  const freshnessLines = ["Source freshness: not checked"];
  if (freshness === null) {
    freshnessLines.push("If source freshness is needed, run index_status({checkFreshness:true}).");
  } else {
    freshnessLines[0] = `Source freshness: ${freshness.current ? "current" : "not current"} (reason: ${freshness.reason})`;
    if (!freshness.current) {
      freshnessLines.push(freshness.reason === "unreadable"
        ? "Resolve source/index access and readability before running index_codebase."
        : "Run index_codebase normally to create or refresh the index, then check freshness again.");
    }
  }
  const countLine = status.mode === "structural"
    ? `Stored chunks (structural, all branches): ${(status.indexedChunkCount ?? 0).toLocaleString()}`
    : `${status.branchReadiness ? "Indexed chunks (all branches)" : "Indexed chunks"}: ${status.vectorCount.toLocaleString()}`;
  const branchLines = status.branchReadiness ? [
    `Current branch: ${status.currentBranch}`,
    ...(status.checkoutBranch && status.checkoutBranch !== status.currentBranch
      ? [`Checkout branch: ${status.checkoutBranch}`] : []),
    `Active branch catalog state: ${status.branchReadiness.state}`,
    `Active branch catalog chunks: ${status.branchReadiness.activeCatalogChunkCount.toLocaleString()}`,
    `Active branch catalog registered: ${status.branchReadiness.registeredCatalog ? "yes" : "no"}`,
  ] : [];
  const migrationLines = status.migrationRequired === undefined ? [] : [
    `Storage migrations: ${status.migrationRequired ? "pending" : "none pending"}`,
  ];
  const unindexedDetails = status.branchReadiness ? [countLine, `Location: ${status.indexPath}`, ...branchLines, ...migrationLines] : [];
  if (!status.indexed) {
    if (status.warning) {
      return [...autoIndexLines, ...freshnessLines, ...unindexedDetails, status.warning].join("\n");
    }

    if (status.failedBatchesCount > 0) {
      const lines = [
        "Codebase is not indexed. The last indexing run left failed embedding batches.",
        "Fix the provider/model configuration, then rerun index_codebase normally to retry the saved failed batches. Use force=true only for a full rebuild or compatibility reset.",
      ];

      if (status.failedBatchesPath) {
        lines.push(`Failed batches: ${status.failedBatchesPath}`);
      }

      return [...autoIndexLines, ...freshnessLines, ...unindexedDetails, ...lines].join("\n");
    }

    return [...autoIndexLines, ...freshnessLines, ...unindexedDetails, "Codebase is not indexed. Run index_codebase to create an index."].join("\n");
  }

  const lines = [
    ...autoIndexLines,
    ...freshnessLines,
    ...("mode" in status && status.mode ? [`Indexing mode: ${status.mode}`] : []),
    countLine,
    `Provider: ${status.provider}`,
    `Model: ${status.model}`,
    `Location: ${status.indexPath}`,
    ...branchLines,
    ...migrationLines,
  ];

  if (status.branchReadiness) {
    if (status.branchReadiness.state !== "ready" && status.branchReadiness.warning) {
      lines.push(`Active branch catalog warning: ${status.branchReadiness.warning}`);
    }
  }

  if (status.currentBranch !== "default") {
    if (!status.branchReadiness) lines.push(`Current branch: ${status.currentBranch}`);
    lines.push(`Base branch: ${status.baseBranch}`);
  }

  if (status.failedBatchesCount > 0) {
    lines.push("");
    lines.push(`INDEXING WARNING: ${status.failedBatchesCount} failed embedding batch${status.failedBatchesCount === 1 ? " remains" : "es remain"}.`);
    if (status.failedBatchesPath) {
      lines.push(`Failed batches: ${status.failedBatchesPath}`);
    }
  }

  if (status.warning) {
    lines.push("");
    lines.push(`INDEX WARNING: ${status.warning}`);
  }

  if (status.compatibility && !status.compatibility.compatible) {
    lines.push("");
    lines.push(`COMPATIBILITY WARNING: ${status.compatibility.reason}`);
    if (status.compatibility.storedMetadata) {
      const stored = status.compatibility.storedMetadata;
      lines.push(`Index was built with: ${stored.embeddingProvider}/${stored.embeddingModel} (${stored.embeddingDimensions}D)`);
      lines.push(`Current config:       ${status.provider}/${status.model}`);
    }
  } else if (status.mode === "structural") {
    lines.push("Compatibility: Structural index; no embedding provider required.");
  } else if (!status.compatibility) {
    lines.push(`Compatibility: No compatibility information found. Maybe the index is not initialized yet, try running index_codebase.`);
  } else {
    lines.push(`Compatibility: Index is compatible with the current provider and model.`);
  }

  return lines.join("\n");
}

function formatAutoIndexStatus(status: IndexStatusResult["autoIndex"]): string[] {
  const enabled = status.enabled ? "enabled" : "disabled";
  const lines = [`Auto-index: ${enabled} (state: ${status.state})`];
  if (status.source) lines.push(`Auto-index source: ${status.source}`);
  if (status.progress) {
    const progress = status.progress;
    lines.push(
      `Auto-index progress: ${progress.phase} ${progress.percentage}% `
      + `(${progress.filesProcessed}/${progress.totalFiles} files, `
      + `${progress.chunksProcessed}/${progress.totalChunks} chunks)`,
    );
  }
  if (status.retryAttempt !== undefined) {
    lines.push(`Auto-index lock retry: ${status.retryAttempt}/${status.maxRetries ?? status.retryAttempt}`);
  }
  if (status.nextRetryAt) lines.push(`Auto-index next retry: ${status.nextRetryAt}`);
  if (status.startedAt) lines.push(`Auto-index started: ${status.startedAt}`);
  if (status.completedAt) lines.push(`Auto-index completed: ${status.completedAt}`);
  if (status.errorAt) lines.push(`Auto-index error time: ${status.errorAt}`);
  if (status.lastError) lines.push(`Auto-index error: ${status.lastError}`);
  if (status.blockedReason === "home-directory") {
    lines.push("Auto-index safety: blocked for the home directory.");
  } else if (status.blockedReason === "project-marker-missing") {
    lines.push("Auto-index safety: blocked because no project marker was found.");
  }
  lines.push("");
  return lines;
}

export function formatProgressTitle(progress: IndexProgress): string {
  switch (progress.phase) {
    case "scanning":
      return "Scanning files...";
    case "parsing":
      return `Parsing: ${progress.filesProcessed}/${progress.totalFiles} files`;
    case "embedding":
      return `Embedding: ${progress.chunksProcessed}/${progress.totalChunks} chunks`;
    case "storing":
      return "Storing index...";
    case "complete":
      return "Indexing complete";
    default:
      return "Indexing...";
  }
}

export function calculatePercentage(progress: IndexProgress): number {
  if (progress.phase === "scanning") return 0;
  if (progress.phase === "complete") return 100;
  
  if (progress.phase === "parsing") {
    if (progress.totalFiles === 0) return 5;
    return Math.round(5 + (progress.filesProcessed / progress.totalFiles) * 15);
  }
  
  if (progress.phase === "embedding") {
    if (progress.totalChunks === 0) return 20;
    return Math.round(20 + (progress.chunksProcessed / progress.totalChunks) * 70);
  }
  
  if (progress.phase === "storing") return 95;
  
  return 0;
}

export function formatCodebasePeek(results: SearchResult[]): string {
  if (results.length === 0) {
    return "No matching code found. Try a different query or run index_codebase first.";
  }

  const formatted = results.map((r, idx) => {
    const location = r.documentLocation?.kind === "pdf"
      ? `${r.filePath}, ${r.documentLocation.pageStart === r.documentLocation.pageEnd ? `p. ${r.documentLocation.pageStart}` : `pp. ${r.documentLocation.pageStart}-${r.documentLocation.pageEnd}`}`
      : `${r.filePath}:${r.startLine}-${r.endLine}`;
    const name = r.name ? `"${r.name}"` : "(anonymous)";
    return `[${idx + 1}] ${r.chunkType} ${name} at ${location} (score: ${r.score.toFixed(2)})${formatBlame(r)}`;
  });

  const handoff = formatExactSearchHandoff(results);
  return handoff ? `${formatted.join("\n")}\n\n${handoff}` : formatted.join("\n");
}

export function formatHealthCheck(result: HealthCheckResult): string {
  if (result.resetCorruptedIndex) {
    return result.warning ?? "Detected a corrupted local index and reset it. Run index_codebase to rebuild search data.";
  }

  if (result.removed === 0 && result.gcOrphanEmbeddings === 0 && result.gcOrphanChunks === 0 && result.gcOrphanSymbols === 0 && result.gcOrphanCallEdges === 0) {
    return "Index is healthy. No stale entries found.";
  }

  const lines: string[] = [];
  
  if (result.removed > 0) {
    lines.push(`Removed stale entries: ${result.removed}`);
  }
  
  if (result.gcOrphanEmbeddings > 0) {
    lines.push(`Garbage collected orphan embeddings: ${result.gcOrphanEmbeddings}`);
  }
  
  if (result.gcOrphanChunks > 0) {
    lines.push(`Garbage collected orphan chunks: ${result.gcOrphanChunks}`);
  }

  if (result.gcOrphanSymbols > 0) {
    lines.push(`Garbage collected orphan symbols: ${result.gcOrphanSymbols}`);
  }

  if (result.gcOrphanCallEdges > 0) {
    lines.push(`Garbage collected orphan call edges: ${result.gcOrphanCallEdges}`);
  }

  if (result.filePaths.length > 0) {
    lines.push(`Cleaned paths: ${result.filePaths.join(", ")}`);
  }

  return lines.join("\n");
}

export function formatLogs(logs: LogEntry[]): string {
  if (logs.length === 0) {
    return "No logs recorded yet. Logs are captured during indexing and search operations.";
  }

  return logs.map(l => {
    const dataStr = l.data ? ` ${JSON.stringify(l.data)}` : "";
    return `[${l.timestamp}] [${l.level.toUpperCase()}] [${l.category}] ${l.message}${dataStr}`;
  }).join("\n");
}

function formatCallGraphCandidates(resolution: Exclude<CallGraphSymbolResolution, { status: "resolved" }>): string {
  if (resolution.candidates.length === 0) return "";
  const lines = resolution.candidates.map((candidate) =>
    `- ${candidate.filePath}:${candidate.startLine} (${candidate.kind})`);
  if (resolution.totalCandidates > resolution.candidates.length) {
    lines.push(`- ...and ${resolution.totalCandidates - resolution.candidates.length} more`);
  }
  return `\nCandidates:\n${lines.join("\n")}`;
}

function formatCallGraphResolution(
  resolution: CallGraphSymbolResolution,
  label: "symbol" | "source symbol" | "target symbol",
  filePathParameter: "filePath" | "fromFilePath" | "toFilePath",
): string | null {
  if (resolution.status === "resolved") return null;
  if (resolution.invalidSymbolId) {
    return `No active ${label} matched the supplied symbolId. Omit symbolId and retry with name${resolution.filePath ? ` and ${filePathParameter}` : ""}.`;
  }

  const candidates = formatCallGraphCandidates(resolution);
  if (resolution.status === "ambiguous") {
    return `Ambiguous ${label} "${resolution.name}". Pass ${filePathParameter} to choose one location.${candidates}`;
  }
  if (resolution.filePath && resolution.totalCandidates > 0) {
    return `No ${label} named "${resolution.name}" matched ${filePathParameter}="${resolution.filePath}". Choose one of the available locations.${candidates}`;
  }
  return `No indexed ${label} named "${resolution.name}" was found. Check the spelling or refresh the index.`;
}

export function formatCallGraphResult(result: CallGraphDataResult): string {
  const resolutionFailure = formatCallGraphResolution(result.resolution, "symbol", "filePath");
  if (resolutionFailure) return resolutionFailure;
  if (result.resolution.status !== "resolved") return "Unable to resolve the requested symbol.";

  const resolution = result.resolution;
  const relationship = result.relationshipType ? ` with type ${result.relationshipType}` : "";
  const location = `${resolution.filePath}:${resolution.startLine}`;
  if (result.direction === "callers") {
    if (result.callers.length === 0) {
      return `No callers found for "${resolution.name}" at ${location}${relationship}. It may not be called by any tracked function, or the index needs updating.`;
    }
    const formatted = result.callers.map((edge, index) => {
      const confidence = edge.confidence !== "Direct" ? ` [${edge.confidence.toLowerCase()}]` : "";
      return `[${index + 1}] \u2190 from ${edge.fromSymbolName ?? "<unknown>"} in ${edge.fromSymbolFilePath ?? "<unknown file>"} (${edge.callType})${confidence} at line ${edge.line}${edge.isResolved ? " [resolved]" : " [unresolved]"}`;
    });
    return `"${resolution.name}" at ${location} is called by ${result.callers.length} function(s):\n\n${formatted.join("\n")}`;
  }

  if (result.callees.length === 0) {
    return `No callees found for "${resolution.name}" at ${location}${relationship}. The function may not call any other tracked functions.`;
  }
  const formatted = result.callees.map((edge, index) => {
    const confidence = edge.confidence !== "Direct" ? ` [${edge.confidence.toLowerCase()}]` : "";
    return `[${index + 1}] \u2192 ${edge.targetName} (${edge.callType})${confidence} at line ${edge.line}${edge.isResolved ? " [resolved]" : " [unresolved]"}`;
  });
  return `"${resolution.name}" at ${location} calls ${result.callees.length} function(s):\n\n${formatted.join("\n")}`;
}

export function formatCallGraphPathResult(result: CallGraphPathResult): string {
  const failures = [
    formatCallGraphResolution(result.from, "source symbol", "fromFilePath"),
    formatCallGraphResolution(result.to, "target symbol", "toFilePath"),
  ].filter((failure): failure is string => failure !== null);
  if (failures.length > 0) return failures.join("\n\n");

  if (result.path.length === 0) {
    return `No path found between "${result.from.name}" and "${result.to.name}". No resolved chain was found in the branch call graph within the depth limit; this does not rule out a runtime path.`;
  }

  const formatted = result.path.map((hop, index) => {
    const prefix = index === 0 ? "[start]" : `--${hop.callType}-->`;
    const location = hop.filePath ? ` (${hop.filePath}:${hop.line})` : "";
    return `${prefix} ${hop.symbolName}${location}`;
  });

  return `Path (${result.path.length} hops):\n${formatted.join("\n")}`;
}

function formatResultHeader(result: SearchResult, index: number, includeName: boolean = true): string {
  if (result.documentLocation?.kind === "pdf") {
    const { pageStart, pageEnd } = result.documentLocation;
    const pages = pageStart === pageEnd ? `p. ${pageStart}` : `pp. ${pageStart}-${pageEnd}`;
    return `[${index + 1}] ${result.chunkType} in ${result.filePath}, ${pages}`;
  }
  return includeName && result.name
    ? `[${index + 1}] ${result.chunkType} "${result.name}" in ${result.filePath}:${result.startLine}-${result.endLine}`
    : `[${index + 1}] ${result.chunkType} in ${result.filePath}:${result.startLine}-${result.endLine}`;
}

function formatBlame(result: SearchResult): string {
  if (!result.blame) {
    return "";
  }

  const date = new Date(result.blame.committedAt * 1000).toISOString().slice(0, 10);
  return `\n    ${result.blame.sha.slice(0, 7)} | ${result.blame.author} | ${date} | ${result.blame.summary}`;
}

function definitionCodeFence(content: string): string {
  let length = 3;
  for (const match of content.matchAll(/^[\t ]*(`{3,})/gm)) {
    length = Math.max(length, match[1].length + 1);
  }
  return "`".repeat(length);
}

export function formatDefinitionLookup(results: SearchResult[], query: string, tokenBudget?: number): string {
  const budget = clampContextPackTokenBudget(tokenBudget);
  if (results.length === 0) {
    return fitTextToContextBudget(
      `No definition found for "${query}". Try codebase_search for broader discovery, or verify the symbol name.`,
      budget,
    ).text;
  }

  const locations: { index: number; header: string }[] = [];
  const files = new Set<string>();
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    if (!files.has(result.filePath)) {
      files.add(result.filePath);
      locations.push({ index, header: formatResultHeader(result, index, false) });
    }
  }

  let visibleLocationCount = 0;
  function finish(bodyText: string, lastBodyIndex: number): string {
    const parts = bodyText ? [bodyText] : [];
    for (let index = 0; index < visibleLocationCount; index += 1) {
      const location = locations[index];
      if (location.index > lastBodyIndex) parts.push(location.header);
    }
    const omittedBodies = results.length - lastBodyIndex - 1;
    if (omittedBodies > 0) {
      parts.push(`${omittedBodies} definition source bod${omittedBodies === 1 ? "y" : "ies"} omitted by text token budget.`);
    }
    const omittedLocations = locations.length - visibleLocationCount;
    if (omittedLocations > 0) {
      parts.push(`${omittedLocations} additional file location${omittedLocations === 1 ? "" : "s"} omitted by text token budget.`);
    }
    return parts.join("\n\n");
  }

  // Reserve whole citations for distinct files before allocating source bodies.
  // Their original result ranks/ranges remain unchanged, even after many hits
  // from an earlier file. Oversized citations are never clipped or skipped.
  while (visibleLocationCount < locations.length) {
    visibleLocationCount += 1;
    if (countContextTokens(finish("", -1)) > budget) {
      visibleLocationCount -= 1;
      break;
    }
  }
  if (visibleLocationCount === 0) {
    return fitTextToContextBudget(
      "Definition locations exceed the text token budget. Increase tokenBudget or narrow the directory filter; structured results retain the retrieved source.",
      budget,
    ).text;
  }

  const bodyLimit = locations[visibleLocationCount]?.index ?? results.length;
  let rendered = "";
  for (let index = 0; index < bodyLimit; index += 1) {
    const result = results[index];
    const fence = definitionCodeFence(result.content);
    const header = `${formatResultHeader(result, index)} (score: ${result.score.toFixed(2)})${formatBlame(result)}`;
    const separator = rendered ? "\n\n" : "";
    const prefix = `${rendered}${separator}${header}\n${fence}\n`;
    const suffix = `\n${fence}`;
    const complete = `${prefix}${result.content}${suffix}`;
    if (countContextTokens(finish(complete, index)) <= budget) {
      rendered = complete;
      continue;
    }

    const partialNotice = "\n\nPartial source body: truncated by text token budget; the citation still names the full source range.";
    const partialSuffix = `${suffix}${partialNotice}`;
    if (countContextTokens(finish(`${prefix}${partialSuffix}`, index)) > budget) {
      return finish(rendered, index - 1);
    }

    // Find a fitting prefix, then retain only whole source lines. Never turn
    // omitted source into a synthetic code comment or leave an open code fence.
    let low = 0;
    let high = result.content.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (countContextTokens(finish(`${prefix}${result.content.slice(0, middle)}${partialSuffix}`, index)) <= budget) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    let lineEnd = result.content.lastIndexOf("\n", low - 1);
    let partial = `${prefix}${lineEnd < 0 ? "" : result.content.slice(0, lineEnd)}${partialSuffix}`;
    // Removing a suffix can change BPE token boundaries, so check the actual
    // whole-line rendering rather than assuming every shorter string fits.
    while (countContextTokens(finish(partial, index)) > budget) {
      lineEnd = result.content.lastIndexOf("\n", lineEnd - 1);
      partial = `${prefix}${lineEnd < 0 ? "" : result.content.slice(0, lineEnd)}${partialSuffix}`;
    }
    return finish(partial, index);
  }
  return finish(rendered, bodyLimit - 1);
}

export type ScoreFormat = "score" | "similarity";

export function formatSearchResults(results: SearchResult[], scoreFormat: ScoreFormat = "similarity"): string {
  const formatted = results.map((r, idx) => {
    const header = formatResultHeader(r, idx);

    const scoreLabel = scoreFormat === "similarity"
      ? `(similarity: ${(r.score * 100).toFixed(1)}%)`
      : `(score: ${r.score.toFixed(2)})`;

    return `${header} ${scoreLabel}${formatBlame(r)}\n\`\`\`\n${truncateContent(r.content)}\n\`\`\``;
  });

  return formatted.join("\n\n");
}
