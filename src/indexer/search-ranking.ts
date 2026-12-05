import type { ChunkMetadata } from "../native/index.js";
import { analyzeQueryIntent, rankFunctionEvidenceCandidates, rankIntentAwareCandidates } from "./intent-aware-ranking.js";

export type RankedCandidate = { id: string; score: number; metadata: ChunkMetadata };

export function applyCommunityBoost(
  candidates: RankedCandidate[],
  sameCommunityCandidateIds: ReadonlySet<string>,
  boost: number,
): RankedCandidate[] {
  if (boost <= 0 || sameCommunityCandidateIds.size === 0 || candidates.length <= 1) {
    return candidates;
  }

  const result = candidates.map((candidate) => sameCommunityCandidateIds.has(candidate.id)
    ? { ...candidate, score: candidate.score * (1 + boost) }
    : candidate);

  for (let index = 1; index < result.length; index += 1) {
    const candidate = result[index];
    const previous = result[index - 1];
    if (
      candidate && previous &&
      sameCommunityCandidateIds.has(candidate.id) &&
      !sameCommunityCandidateIds.has(previous.id) &&
      candidate.score > previous.score
    ) {
      result[index - 1] = candidate;
      result[index] = previous;
    }
  }

  return result;
}

interface HybridRankOptions {
  fusionStrategy: "weighted" | "rrf";
  rrfK: number;
  rerankTopN: number;
  limit: number;
  hybridWeight: number;
}

interface SemanticRankOptions {
  rerankTopN: number;
  limit: number;
  prioritizeSourcePaths?: boolean;
  eligibleIds?: ReadonlySet<string>;
}

interface HybridRanking {
  candidates: RankedCandidate[];
  displacedFunctionScores?: ReadonlyMap<string, number>;
  functionOverflowStart?: number;
}

const RANK_HYBRID_CACHE_LIMIT = 256;
const rankHybridResultsCache = new WeakMap<RankedCandidate[], WeakMap<RankedCandidate[], Map<string, HybridRanking>>>();

export function restoreFunctionLaneScores(
  results: RankedCandidate[],
  scores: ReadonlyMap<string, number> | undefined,
): void {
  if (!scores) return;
  for (const [index, candidate] of results.entries()) {
    const score = scores.get(candidate.id);
    if (score !== undefined && score > candidate.score) {
      results[index] = { ...candidate, score };
    }
  }
}

export function classifyQueryIntentRaw(query: string): "source" | "doc_test" | "neutral" {
  const intent = analyzeQueryIntent(query);
  if (intent.primary === "test" || intent.primary === "docs") return "doc_test";
  if (intent.preferSourcePaths) return "source";
  return "neutral";
}

export function fuseResultsWeighted(
  semanticResults: RankedCandidate[],
  keywordResults: RankedCandidate[],
  keywordWeight: number,
  limit: number
): RankedCandidate[] {
  const semanticWeight = 1 - keywordWeight;
  const fusedScores = new Map<string, { score: number; metadata: ChunkMetadata }>();

  for (const r of semanticResults) {
    fusedScores.set(r.id, {
      score: r.score * semanticWeight,
      metadata: r.metadata,
    });
  }

  for (const r of keywordResults) {
    const existing = fusedScores.get(r.id);
    if (existing) {
      existing.score += r.score * keywordWeight;
    } else {
      fusedScores.set(r.id, {
        score: r.score * keywordWeight,
        metadata: r.metadata,
      });
    }
  }

  const results = Array.from(fusedScores.entries()).map(([id, data]) => ({
    id,
    score: data.score,
    metadata: data.metadata,
  }));

  results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return results.slice(0, limit);
}

export function fuseResultsRrf(
  semanticResults: RankedCandidate[],
  keywordResults: RankedCandidate[],
  rrfK: number,
  limit: number,
  preserveLaneCoverage: boolean = false
): RankedCandidate[] {
  const maxPossibleRaw = 2 / (rrfK + 1);
  const rankByIdSemantic = new Map<string, number>();
  const rankByIdKeyword = new Map<string, number>();
  const metadataById = new Map<string, ChunkMetadata>();

  semanticResults.forEach((result, index) => {
    rankByIdSemantic.set(result.id, index + 1);
    metadataById.set(result.id, result.metadata);
  });

  keywordResults.forEach((result, index) => {
    rankByIdKeyword.set(result.id, index + 1);
    if (!metadataById.has(result.id)) {
      metadataById.set(result.id, result.metadata);
    }
  });

  const allIds = new Set<string>([...rankByIdSemantic.keys(), ...rankByIdKeyword.keys()]);
  const fused: RankedCandidate[] = [];

  for (const id of allIds) {
    const semanticRank = rankByIdSemantic.get(id);
    const keywordRank = rankByIdKeyword.get(id);

    const semanticScore = semanticRank ? 1 / (rrfK + semanticRank) : 0;
    const keywordScore = keywordRank ? 1 / (rrfK + keywordRank) : 0;

    const metadata = metadataById.get(id);
    if (!metadata) continue;

    fused.push({
      id,
      score: maxPossibleRaw > 0 ? (semanticScore + keywordScore) / maxPossibleRaw : 0,
      metadata,
    });
  }

  fused.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (preserveLaneCoverage) {
    applyRrfLaneCoverage(fused, rankByIdSemantic, rankByIdKeyword, rrfK);
  }
  return fused.slice(0, limit);
}

function applyRrfLaneCoverage(
  fused: RankedCandidate[],
  firstLaneRanks: ReadonlyMap<string, number>,
  secondLaneRanks: ReadonlyMap<string, number>,
  rrfK: number,
): void {
  for (const candidate of fused) {
    const firstPosition = firstLaneRanks.get(candidate.id);
    const secondPosition = secondLaneRanks.get(candidate.id);
    const firstRelevance = firstPosition === undefined ? 0 : (rrfK + 1) / (rrfK + firstPosition);
    const secondRelevance = secondPosition === undefined ? 0 : (rrfK + 1) / (rrfK + secondPosition);
    candidate.score = Math.max(candidate.score, firstRelevance, secondRelevance);
  }
  // Fusion owns these result objects; stable ties retain the original RRF agreement order.
  fused.sort((a, b) => b.score - a.score);
}

export function rerankResults(
  query: string,
  candidates: RankedCandidate[],
  rerankTopN: number,
  options?: { prioritizeSourcePaths?: boolean; diversifyByFile?: boolean }
): RankedCandidate[] {
  return rankIntentAwareCandidates(query, candidates, rerankTopN, options);
}

function diversifyEntriesByFileAndSymbol<T>(
  entries: T[],
  getCandidate: (entry: T) => RankedCandidate,
  enabled: boolean
): T[] {
  if (!enabled || entries.length <= 2) {
    return entries;
  }

  const groups = new Map<string, T[]>();
  const groupOrder: string[] = [];

  for (const entry of entries) {
    const candidate = getCandidate(entry);
    const filePath = candidate.metadata.filePath;
    if (!groups.has(filePath)) {
      groups.set(filePath, []);
      groupOrder.push(filePath);
    }
    groups.get(filePath)?.push(entry);
  }

  const diversifiedGroups = groupOrder.map((filePath) => {
    const group = groups.get(filePath) ?? [];
    return diversifyGroupBySymbol(group, getCandidate);
  });

  const result: T[] = [];
  let added = true;
  let round = 0;
  while (added) {
    added = false;
    for (const group of diversifiedGroups) {
      const entry = group[round];
      if (entry !== undefined) {
        result.push(entry);
        added = true;
      }
    }
    round += 1;
  }

  return result;
}

export function diversifyCandidatesByFile(candidates: RankedCandidate[], enabled: boolean): RankedCandidate[] {
  return diversifyEntriesByFileAndSymbol(candidates, (candidate) => candidate, enabled);
}

function diversifyGroupBySymbol<T>(
  entries: T[],
  getCandidate: (entry: T) => RankedCandidate
): T[] {
  if (entries.length <= 2) {
    return entries;
  }

  const seenKeys = new Set<string>();
  const primary: T[] = [];
  const remainder: T[] = [];

  for (const entry of entries) {
    const key = buildDiversityKey(getCandidate(entry).metadata);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      primary.push(entry);
    } else {
      remainder.push(entry);
    }
  }

  return [...primary, ...remainder];
}

function buildDiversityKey(metadata: ChunkMetadata): string {
  const normalizedPath = metadata.filePath.toLowerCase();
  const normalizedName = (metadata.name ?? "").trim().toLowerCase();
  if (normalizedName.length > 0) {
    return `${normalizedPath}#${normalizedName}`;
  }
  return normalizedPath;
}

export function rankHybridResults(
  query: string,
  semanticResults: RankedCandidate[],
  keywordResults: RankedCandidate[],
  options: HybridRankOptions & { prioritizeSourcePaths?: boolean }
): RankedCandidate[] {
  return rankHybrid(query, semanticResults, keywordResults, options, false).candidates;
}

export function rankHybridFunctionResults(
  query: string,
  semanticResults: RankedCandidate[],
  keywordResults: RankedCandidate[],
  options: HybridRankOptions & { prioritizeSourcePaths?: boolean }
): HybridRanking {
  return rankHybrid(query, semanticResults, keywordResults, options, true);
}

function rankHybrid(
  query: string,
  semanticResults: RankedCandidate[],
  keywordResults: RankedCandidate[],
  options: HybridRankOptions & { prioritizeSourcePaths?: boolean },
  functionEvidence: boolean,
): HybridRanking {
  const prioritizeSourcePaths = options.prioritizeSourcePaths ?? classifyQueryIntentRaw(query) === "source";
  const cacheKey = `${query}\u0001${options.fusionStrategy}|${options.rrfK}|${options.hybridWeight}|${options.rerankTopN}|${options.limit}|${prioritizeSourcePaths ? 1 : 0}|${functionEvidence ? 1 : 0}`;

  let byKeyword = rankHybridResultsCache.get(semanticResults);
  if (!byKeyword) {
    byKeyword = new WeakMap<RankedCandidate[], Map<string, HybridRanking>>();
    rankHybridResultsCache.set(semanticResults, byKeyword);
  }

  let bucket = byKeyword.get(keywordResults);
  if (!bucket) {
    bucket = new Map<string, HybridRanking>();
    byKeyword.set(keywordResults, bucket);
  } else {
    const cached = bucket.get(cacheKey);
    if (cached) {
      return cached;
    }
  }

  // Identifier-rich source queries often match many test assertions before their
  // implementation declarations. Keep a wider fused pool so intent-aware
  // reranking can prefer the production evidence rather than losing it early.
  const overfetchFactor = prioritizeSourcePaths ? 12 : 4;
  const overfetchLimit = Math.max(options.limit * overfetchFactor, options.limit);
  const intent = analyzeQueryIntent(query);
  const preserveLaneCoverage = options.rerankTopN > 0 &&
    intent.primary === "conceptual" && intent.identifierHints.length === 0 &&
    semanticResults.length > 0 && keywordResults.length > 0 &&
    options.fusionStrategy === "rrf";
  // Preserve strong matches from either lane on the same relevance scale,
  // so admitting semantic evidence cannot bury an independent lexical match.
  // Public scores keep downstream filtering and context sorting consistent.
  const fusionLimit = preserveLaneCoverage
    ? semanticResults.length + keywordResults.length
    : overfetchLimit;
  const fused = options.fusionStrategy === "rrf"
    ? fuseResultsRrf(semanticResults, keywordResults, options.rrfK, fusionLimit)
    : fuseResultsWeighted(semanticResults, keywordResults, options.hybridWeight, fusionLimit);
  const rerankPoolLimit = Math.max(overfetchLimit, options.rerankTopN * 3, options.limit * 6);
  const displacedFunctionScores = functionEvidence && preserveLaneCoverage ? new Map<string, number>() : undefined;
  if (preserveLaneCoverage) {
    const laneRanks = (lane: RankedCandidate[]): Map<string, number> => {
      const displacedRanks = displacedFunctionScores && new Map<string, number>();
      const rankedLane = displacedRanks
        ? rankFunctionEvidenceCandidates(query, lane, options.rerankTopN, {
            prioritizeSourcePaths,
            diversifyByFile: false,
            onOverflow: (id, rank) => displacedRanks.set(id, rank),
          })
        : rerankResults(query, lane, options.rerankTopN, { prioritizeSourcePaths, diversifyByFile: false });
      const admissionRanks = new Map<string, number>();
      for (const { id } of rankedLane) {
        const displacedRank = displacedRanks?.get(id);
        if (displacedRank === undefined || !displacedFunctionScores) {
          admissionRanks.set(id, admissionRanks.size + 1);
        } else {
          const credit = (options.rrfK + 1) / (options.rrfK + displacedRank);
          displacedFunctionScores.set(id, Math.max(displacedFunctionScores.get(id) ?? 0, credit));
        }
      }
      return admissionRanks;
    };
    applyRrfLaneCoverage(fused, laneRanks(semanticResults), laneRanks(keywordResults), options.rrfK);
  }
  // Retrieval has already bounded both lanes. Keep their union when changing
  // admission order so displaced lexical evidence remains available to callers.
  const pool = preserveLaneCoverage ? fused : fused.slice(0, rerankPoolLimit);
  let overflowCount = 0;
  const ranked = functionEvidence
    ? rankFunctionEvidenceCandidates(query, pool, options.rerankTopN, {
        prioritizeSourcePaths,
        onOverflow: () => { overflowCount++; },
      })
    : rerankResults(query, pool, options.rerankTopN, { prioritizeSourcePaths });
  // Restore public relevance after admission and reranking. A displaced
  // expression can clear minScore without taking an unrelated top-N slot.
  const scores = displacedFunctionScores?.size ? displacedFunctionScores : undefined;
  restoreFunctionLaneScores(ranked, scores);
  const ranking: HybridRanking = {
    candidates: ranked,
    displacedFunctionScores: scores,
    functionOverflowStart: overflowCount > 0 ? ranked.length - overflowCount : undefined,
  };

  if (bucket.size >= RANK_HYBRID_CACHE_LIMIT) {
    const oldest = bucket.keys().next().value;
    if (oldest !== undefined) {
      bucket.delete(oldest);
    }
  }
  bucket.set(cacheKey, ranking);

  return ranking;
}

export function rankSemanticOnlyResults(
  query: string,
  semanticResults: RankedCandidate[],
  options: SemanticRankOptions
): RankedCandidate[] {
  const overfetchLimit = Math.max(options.limit * 4, options.limit);
  const bounded = semanticResults.slice(0, overfetchLimit);
  return rankIntentAwareCandidates(query, bounded, options.rerankTopN, {
    prioritizeSourcePaths: options.prioritizeSourcePaths ?? false,
    eligibleIds: options.eligibleIds,
  });
}
