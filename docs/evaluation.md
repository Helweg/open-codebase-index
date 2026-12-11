# Evaluation Harness

This project ships a first-class retrieval evaluation harness with CLI subcommands, versioned golden datasets, comparison mode, parameter sweeps, CI gating, and timestamped artifacts.

## Commands

### Run evaluation

```bash
npm run eval -- --dataset benchmarks/golden/small.json
```

To measure the same automatic definition-versus-concept routing used by the
agent-facing `codebase_context` gateway, run:

```bash
npm run eval:agent
```

Run the pre-edit-context dataset to exercise the edit-context path and any graph-neighbor checks:

```bash
npm run eval:pre-edit
```

Run the agent-facing dataset with its matching quality and context-efficiency gates:

```bash
npm run eval:agent:ci
```

Run the hand-labeled representative retrieval kernel:

```bash
npm run eval:representative
```

Run the same representative kernel against a local Ollama `nomic-embed-text` model without paid credentials:

```bash
npm run eval:representative:ollama
```

This command force-rebuilds the full local evaluation index and writes timestamped artifacts. It requires a running Ollama instance with `nomic-embed-text` installed. It is intentionally not a paid-provider comparison. Run OpenAI or Google comparisons only with explicit credentials, a defined spend cap, and approval before reindexing.

`benchmarks/golden/representative.json` is a compact, versioned quality set for
exact and nested definitions, conceptual source discovery, TypeScript, Rust,
Swift, and PHP, scoped file and directory filters, filter-relaxation recovery,
graded multi-file evidence, similarity, keyword-heavy retrieval, and a strict
negative filtered search. It complements the larger existing datasets rather
than replacing them.

Representative dataset version `2.3.0` explicitly opts its existing filter-recovery query into `args.allowUnscopedRecovery: true`. Expected labels are unchanged. The request and dataset fingerprint differ from `2.2.1`; historical reports and baselines are not rewritten or directly interchangeable.

Context-mode evaluation treats the packed context operation's selected evidence as authoritative. An explicit `args.symbol` uses live `codebase_context` exact matching on the evaluation index: spelling is case-sensitive except for PHP and Apex, and a miss stays on the definition route without conceptual fallback.

Explicit-symbol directory and file-type filters use the live exact lookup's path matching: a directory filter matches the cited path without resolving directory aliases, and a file-type filter can match a compound suffix such as `fixture.ts`. Both filters are strict unless the request opts into recovery.

Recovery never relaxes the branch constraint: `expected.branch` must match the current branch and opts into existing eval branch filtering; omitting it leaves retained branch catalogs eligible.

Inferred symbols and ordinary search keep their existing retrieval paths. Context-mode evaluation does not wire caller-aware `discoverTests` and therefore does not measure the production tool's linked test-discovery lane.

Version 2 golden queries can declare:

- `language`, `difficulty`, and bounded `tags` for per-query diagnostics
- `args.symbol`, `args.fileType`, and `args.directory`, which the runner passes
  through the same search/context paths used by production tools
- `args.allowUnscopedRecovery`, an optional boolean that permits context retrieval
  to remove directory/file-type filters after a scoped miss; omitted or false
  keeps those constraints. Expected recovery labels never enable this option.
- `args.callerLimit`, `args.calleeLimit`, and `args.tokenBudget`, which control
  `edit-context` graph expansion depth and response budget
- `expected.expectedRoute`, `expected.expectedOutcome`, and
  `expected.recoveryExpectation`
- `expected.gradedEvidence`, whose entries identify a repository-relative path,
  optional exact symbol, and relevance grade from 1 to 3

The pre-edit path additionally supports:

- `args.filePath` to scope an `edit-context` request to a file. Omitting it leaves
  symbol resolution unscoped, including ambiguity when multiple declarations
  match. `expected.filePath` only evaluates results; it never scopes or
  disambiguates the request.

- `expected.graphNeighbor` with:
  - `direction`: `caller` or `callee`
  - one of `filePath` or `symbol` (at least one required)

Pre-edit ranking metrics consume structured source and graph evidence in the
order actually published after final response fitting. Complete evidence rows
are tracked at rendering time; partially clipped rows and budget-omitted
neighbors receive no credit. Display ellipsis in long paths, or a location echoed
inside a risk message or source body, does not identify selected evidence.
Conceptual fallback packing prefers implementation paths classified relative to
the project root, not its ancestor directory names. The evaluator must not
substitute incoming search order or the raw candidate pool for the final evidence.

Each graded label declares its own matching granularity: a file-only label accepts
evidence from that file, while a symbol label requires both its path and exact
symbol. Mixing the two does not narrow the file-only labels. Explicit
`expected.symbol` (or `args.symbol` when no expected symbol is declared) instead
requires that symbol for every eligible label; contradictory symbol labels are
ineligible. Hit and reciprocal-rank metrics use these same matching rules.
nDCG uses the relevance grades, credits each label and source result at most
once, and retains the highest grade when explicit-symbol normalization merges
duplicate labels. Legacy `filePath` and `acceptableFiles` labels remain supported
as binary alternatives.
Expected paths are matched as exact repository-relative paths or as suffixes of absolute
result paths, never in the reverse direction. The per-query artifact retains
the declared axes plus route, outcome, and recovery matches for diagnosis.

This kernel measures retrieval and context packing on this repository. It does
not prove end-to-end agent success or universal state-of-the-art quality. Keep
cross-repository, provider-specific, latency, and production telemetry evidence
separate when making broader claims.

The Pi integration query labels `src/adapters/shared/extension-core.ts`, where
the Pi adapter composes the actual tool/session behavior. Its three-line
`src/adapters/pi/extension.ts` facade is not implementation evidence for that
conceptual query. This label correction is included in agent-context `1.0.1`;
do not compare its results against an older dataset fingerprint.

Generate the deterministic privacy-safe effectiveness report without embeddings, network access, or repository indexing:

```bash
npm run eval:effectiveness
```

This command evaluates five versioned synthetic scenarios only. Each scenario supplies one fixed ranked result list. Context, peek, and the exact-search snippet baseline receive the same first `maxResults` objects and the same final-response `tokenBudget`. Evidence recall is computed only from evidence markers visibly present in each final budgeted response. Context and peek are metadata-oriented here, so fixture result metadata does not receive hidden source-evidence credit. The oracle baseline emits only exact matching source lines from the capped objects and performs no arbitrary or complete file reads. There are no warmups, one deterministic formatting/token-count run per fixture, no latency measurements, and no embeddings, repository indexing, randomness, clocks, or network calls. Tokens use `cl100k_base`; reports aggregate median and nearest-rank p95 token counts plus mean/median/minimum final-text evidence recall across fixtures. The generator is run twice during validation and the outputs must be byte-identical.

The checked-in report at `benchmarks/baselines/privacy-safe-effectiveness.json` contains aggregate methodology and route statistics only. It contains no fixture source, symbols, paths, repository names, queries, scenario IDs, or evidence identifiers. This is a synthetic formatting comparison with fixed rankings and oracle markers. It excludes discovery cost and does not measure retrieval quality, latency, end-to-end agent success, causal impact, or production-repository performance.

The deterministic local ranker also has a focused fixed-candidate comparison:

```bash
npx vitest run tests/intent-aware-ranking-eval.test.ts
```

`benchmarks/fixtures/intent-aware-ranking.json` contains eight representative coding-agent queries for exact and Unicode-normalized definitions, test/docs/config/call-flow intent, evidence diversity, and a conceptual-search guardrail. The baseline sorts the supplied candidates by retrieval score and id, while the candidate run applies only the local intent-aware ranker. `benchmarks/baselines/intent-aware-ranking.json` records evidence recall@3 and MRR plus per-query values. The candidate pools and relevance ids are hand-labeled and fixed, so this comparison isolates post-retrieval ordering. It does not measure embedding recall, candidate generation, indexing quality, latency, external rerankers, production repositories, or end-to-end agent success.

The opt-in community signal has a separate transparent comparison:

```bash
npx vitest run tests/community-ranking-eval.test.ts
```

`benchmarks/fixtures/community-aware-ranking.json` compares supplied-score ordering with the local community boost on three fixed pools, including an improvement case and no-regression guardrails. `benchmarks/baselines/community-aware-ranking.json` records aggregate and per-query MRR. This isolates ordering only; it does not measure embedding recall, community-detection quality, indexing latency, or end-to-end agent success.

Opt-in runtime effectiveness counters complement these synthetic reports. `index_metrics` exposes fixed aggregate counters plus bounded per-route outcome, result-count, latency, and returned-token histograms. These route-specific views can reveal that one route has a higher no-result rate or larger response buckets, but they remain process-memory-only and contain no queries, paths, symbols, source, repository identity, or raw measurements. They cannot establish causal end-to-end agent success or compare trends across process restarts.

Evaluation comparisons require the same dataset name, version, query count, and dataset
fingerprint. Summaries created before fingerprints were added are intentionally rejected,
because matching metadata alone cannot prove that labels and query text are identical. Re-run
the trusted evaluation and follow the baseline blessing workflow below to regenerate a legacy
summary. Use the agent-context budget rather than the default search baseline when evaluating
`agent-context.json`.

Context-mode evaluation applies the production evidence packer with its default
1200-token response budget. The pack contains location evidence only and narrows
overlapping same-file hits to their longest contiguous uncovered source lines
rather than dropping them, so a fully covered hit contributes nothing while a
partially covered one keeps its novel lines. File diversity breaks ties in the
leading relevance score; a distinct file cannot displace a higher-scored declaration.
Configured-origin promotion retains its separate 80% relevance floor, and
explicit definition packs preserve lookup order.
Agents should drill into chosen locations with `implementation_lookup`,
`codebase_search`, or targeted file reads.

For conceptual queries without identifier hints, hybrid RRF retains the
retrieval-bounded lane union and uses the stronger of its normalized RRF
consensus score and the independently intent-ranked semantic and lexical lane
scores. Neither lane requires agreement from the other to reach the shortlist;
equal admission scores retain the original RRF agreement order. These scores
express rank-based relevance, not calibrated probabilities. Exact-symbol,
lexical, weighted-fusion, and hard-scope filtering policies are unchanged.

For those conceptual queries, ordinary name/path matches no longer place an
entire definition-priority lane ahead of hybrid evidence. The promotion and
retrieval lanes instead compete through RRF with independent lane relevance
floors, preserving useful lexical promotions and strong retrieval-only matches.
This balancing requires both semantic and keyword candidates, enabled local
reranking, and no external reranker. Explicit identifier lookups, lexical-only
fallback, weighted fusion, and external reranker ordering retain their existing
lane policies.

Source-path preference in conceptual searches does not require declaration-only
chunks. Large source files can exceed `indexing.maxChunksPerFile` and use the
supported `fallbackToTextOnMaxChunks` representation; those source text blocks
remain eligible alongside declarations. Explicit identifier lookups retain
declaration-only eligibility. Directory, file-type, chunk-type, branch,
and score filters still apply before selection.

Optional flags:

- `--project <path>`: project root (default: current directory)
- `--config <path>`: config JSON path
- `--output <path>`: output root (default: `benchmarks/results`)
- `--reindex`: force a full reindex before evaluation
- `--fusionStrategy <rrf|weighted>`
- `--hybridWeight <0-1>`
- `--rrfK <number>`
- `--rerankTopN <number>`

### Eval config validation and path resolution

The eval runner accepts `--config <path>` and loads the same config shape used by the main plugin, but it now validates that shape earlier and with file-specific errors.

An explicitly supplied `--config <path>` must exist. The CLI resolves relative `--config` paths from the invoking current working directory; a direct runner `configPath` resolves from `projectRoot`. A missing path fails with `Config file not found: <resolved path>` before indexing, including with `--reindex`. Omitting `--config` keeps the existing project, global, and default fallback.

Expected field shapes at the eval config boundary:

- `knowledgeBases`, `additionalInclude`, `include`, `exclude` must be arrays of strings
- `customProvider`, `indexing`, `search`, `debug`, `effectivenessMetrics`, `reranker` must be objects when present
- malformed JSON fails with a file-specific parse error before evaluation starts

Both incremental evaluation and `--reindex` load the selected config in memory. Neither creates nor replaces `.opencode/codebase-index.json`, even when evaluation fails.

Path rebasing retains the selected config's origin:

- `.opencode/codebase-index.json` retains project-relative worktree rebasing for `knowledgeBases` and `additionalInclude`; paths inside the source project follow the eval worktree.
- Arbitrary explicit config files resolve relative `knowledgeBases` and `additionalInclude` entries from the config file's directory, then rebase them for the eval project root.

In a linked Git worktree, project-scoped eval without a configured `indexPath` uses `<projectRoot>/.opencode/index` for both incremental runs and forced reindexes, leaving the catalog there for reuse without writing a local config. This eval-only selection does not change normal host commands' shared-store lookup. The canonical base destination and active `structural/` child must stay inside the worktree and must not alias the main checkout's default store, including when the main path points inward through a symlink. Main-checkout defaults, configured paths, and global scope retain their existing storage resolution.

`--reindex` uses the indexer's force-rebuild lifecycle under its writer lease, honoring `indexPath` without deleting that directory or an unused default index. Structural mode rebuilds only the `structural/` store and preserves its hybrid sibling; global scope preserves other projects' indexed data. A linked worktree still cannot force-rebuild an inherited configured project index: run that rebuild from the owning main checkout.

### Compare against baseline

```bash
npm run eval:compare -- --against benchmarks/baselines/eval-baseline-summary.json --dataset benchmarks/golden/medium.json
```

This runs a fresh evaluation and writes `compare.json` with metric deltas.

If the referenced baseline summary file contains malformed JSON, compare mode now fails with a file-specific summary parse error instead of a raw JSON exception.

### CI gate mode

```bash
npm run eval:ci
```

The scheduled/manual `Eval Quality Gate` uses real embeddings and uploads the generated `summary.json`, `summary.md`, and `per-query.json` diagnostics for 14 days even when a budget fails. The daily smoke tier rejects Hit@5 below 0.75 or MRR@10 below 0.65. To keep CPU-only Ollama runs bounded, it indexes the relevant `src/indexer`, `src/adapters/opencode`, and `src/config` TypeScript source areas for four queries. A weekly full tier indexes the entire repository and runs the 14-query representative dataset across TypeScript, Rust, Swift, and PHP. Its separate measured budget keeps the same 0.75 Hit@5 floor and uses a 0.55 MRR@10 floor for the harder query mix. Contract tests ensure the smoke corpus covers its expectations and every representative evidence path and symbol remains current. The workflow also writes the latest summary to the GitHub Actions job summary. These artifacts contain the repository's checked-in evaluation dataset and result paths, not runtime effectiveness telemetry or user repository data.

Default script (explicitly scoped to the smoke dataset):

```bash
npx tsx src/cli.ts eval run --dataset benchmarks/golden/small.json --ci --budget benchmarks/budgets/default.json --against benchmarks/baselines/eval-baseline-summary.json
```

CI mode checks readiness after indexing, with or without `--reindex`. A structural index can enforce budgets without embeddings when the active branch catalog is indexed and contains searchable chunks. An empty or unusable active catalog fails before retrieval and produces no evaluation artifacts, even if other branches have indexed chunks. Hybrid CI still requires searchable vectors in both single runs and sweeps.

Ready indexes write the usual evaluation artifacts even when a budget fails. The command exits non-zero when configured thresholds regress beyond tolerance.

### CI integration in GitHub Actions

There are two CI levels:

1. **Main CI (`ci.yml`)** runs `npm run eval:smoke` with a local mock embedding server (`scripts/eval-mock-embeddings-server.mjs`) and `.github/eval-config.json`.
   - Purpose: verify eval harness integrity (CLI, schema validation, artifact writing, report generation) without external dependencies.
   - This is **not** a retrieval-quality signal.

2. **Quality gate workflow (`eval-quality.yml`)** runs the real retrieval evaluation with a local Ollama provider or explicit provider secrets.
   - Purpose: enforce actual quality/latency regressions against baselines/budgets.
   - The focused smoke tier runs daily at 03:00 UTC.
   - The full-repository representative tier runs Sundays at 04:00 UTC.
   - Manual runs expose a required `smoke` or `full` tier selector.
   - By default, both tiers install Ollama on the runner and pull `nomic-embed-text`. Smoke uses `benchmarks/budgets/ollama.json`; full uses `benchmarks/budgets/representative.json`.
   - If `EVAL_EMBED_BASE_URL` and `EVAL_EMBED_API_KEY` are both set, those explicit provider credentials override Ollama. Smoke uses the stricter baseline-driven budget in `benchmarks/budgets/default.json`; full retains its representative absolute budget because the checked-in baseline targets the smoke dataset.

This split keeps regular CI stable while preserving meaningful retrieval-quality gating.

### Package/runtime compatibility CI

Ordinary Linux Node 24 CI and the macOS consumer job also check package replacement
against pinned published artifacts. These are native/runtime compatibility checks,
not retrieval-quality measurements or the private sandbox qualification protocol.
The macOS job builds the native module, runs the existing affected context and omp
tests, and exercises the packed packages rather than a globally installed extension.
Packed omp coverage loads the manifest entrypoint and its extension API contract;
it does not claim an interactive omp application or LLM session.

After building and running the intended tests, create fresh package evidence and
run the compatibility check:

```bash
npm run smoke:package -- --output-dir /tmp/ocbi-packed-new
npm run smoke:compatibility -- \
  --packages /tmp/ocbi-packed-new/validated-packages.json \
  --output-dir /tmp/ocbi-compat-new
```

Both output directories must be new. Run packing after the final test/build
sequence: the full-suite pretest rebuilds native and TypeScript artifacts.
The compatibility check uses a tiny temporary fixture, isolated child configuration,
and a deterministic local embedding provider. For each package identity it creates
an index with the published artifact, replaces only the package with the supplied
candidate tarball, reads the persisted index before explicit candidate indexing,
then checks fixture updates and reopening. It never uses a live user index.

Published and checked-in candidate packages may both report `0.38.2`; the report
therefore records distinct tarball integrities and installed artifacts. This is
artifact-replacement compatibility, not a claimed SemVer version upgrade.
The baseline stays pinned while the candidate version comes from the supplied
manifest. Dependency changes required by that candidate are recorded, not rejected
merely because an ordinary package replacement updates its dependencies.
CI retains the package and compatibility reports as ordinary workflow artifacts.

### Authentication for `eval-quality.yml`

Default path (no API key required):

- The workflow installs and starts Ollama on the GitHub-hosted runner.
- Model: `nomic-embed-text`
- Dimensions: `768`
- Budgets: `benchmarks/budgets/ollama.json` for smoke and `benchmarks/budgets/representative.json` for full

GitHub Models was retired on July 30, 2026. The local Ollama path replaces that retired service and keeps the scheduled gate independent of external embedding credentials. It uses an absolute-floor budget instead of a provider-specific relative baseline.

Optional override for another OpenAI-compatible provider:

Configure these GitHub repository secrets:

- `EVAL_EMBED_BASE_URL` (required for override) — OpenAI-compatible base URL ending in `/v1` when applicable
- `EVAL_EMBED_API_KEY` (required for override)
- `EVAL_EMBED_MODEL` (optional, default `text-embedding-3-small`)
- `EVAL_EMBED_DIMENSIONS` (optional, default `1536`)

If you set one of `EVAL_EMBED_BASE_URL` or `EVAL_EMBED_API_KEY`, you must set both. Partial override configuration fails fast.

The workflow materializes `.github/eval-quality-config.json` for the selected provider and runs:

```bash
npx tsx src/cli.ts eval run --dataset benchmarks/golden/small.json --config .github/eval-quality-config.json --reindex --ci --budget benchmarks/budgets/default.json --against benchmarks/baselines/eval-baseline-summary.json
```

#### Example values

- Ollama in Actions (default):
  - installed and started by the workflow
  - model `nomic-embed-text`
  - uses `benchmarks/budgets/ollama.json`

- OpenAI direct:
  - `EVAL_EMBED_BASE_URL=https://api.openai.com/v1`
  - `EVAL_EMBED_API_KEY=<your OpenAI-compatible API key>`
  - `EVAL_EMBED_MODEL=text-embedding-3-small`
  - `EVAL_EMBED_DIMENSIONS=1536`
  - uses `benchmarks/budgets/default.json` plus `benchmarks/baselines/eval-baseline-summary.json`

- Gateway/proxy (LiteLLM, vLLM, OpenRouter-like OpenAI-compatible endpoint):
  - `EVAL_EMBED_BASE_URL=https://your-gateway.example.com/v1`
  - `EVAL_EMBED_MODEL=<gateway embedding model id>`
  - `EVAL_EMBED_DIMENSIONS=<model output dimensions>`

If dimensions do not match returned vectors, eval fails fast with a clear mismatch error.

### Ollama quality gate (manual/local)

If you do not have OpenAI API access, run the quality gate locally with Ollama:

- Config: `.github/eval-ollama-config.json`
- Command: `npm run eval:ci:ollama`

For a representative-only local check with the same installed `nomic-embed-text` model:

```bash
npm run eval:representative:ollama
```

Prerequisites:

1. Ollama installed and available in `PATH`
2. `ollama serve` running on `127.0.0.1:11434`
3. `nomic-embed-text` pulled (`ollama pull nomic-embed-text`)

### Parameter sweeps

Run sweeps by passing comma-separated values:

```bash
npm run eval -- \
  --dataset benchmarks/golden/small.json \
  --sweepFusionStrategy rrf,weighted \
  --sweepHybridWeight 0.3,0.5,0.7 \
  --sweepRrfK 30,60 \
  --sweepRerankTopN 10,20
```

For each search setting, the per-run swept value takes precedence over a fixed
override. Settings with neither a swept value nor a fixed override inherit the
parsed config.

The harness emits an aggregate `compare.json` containing all runs and best configurations.

## Golden dataset schema

Golden sets are versioned JSON files:

- `benchmarks/golden/small.json`
- `benchmarks/golden/medium.json`
- `benchmarks/golden/large.json`
- `benchmarks/golden/agent-context.json`
- `benchmarks/golden/pre-edit-context.json`

Schema:

```json
{
  "version": "1.0.0",
  "name": "small",
  "description": "optional",
  "queries": [
    {
      "id": "def-rank-hybrid-results",
      "query": "where is rankHybridResults implementation",
      "queryType": "definition",
      "retrievalMode": "context",
      "expected": {
        "filePath": "src/indexer/index.ts",
        "acceptableFiles": ["src/indexer/index.ts"],
        "symbol": "rankHybridResults",
        "branch": "optional-branch-name"
      }
    }
  ]
}
```

### `queryType`

Allowed values:

- `definition`
- `implementation-intent`
- `similarity`
- `keyword-heavy`
- `conceptual`

### `retrievalMode`

- `search` (default) evaluates the raw hybrid search path.
- `context` evaluates agent-facing gateway behavior. Confident symbol queries
  use authoritative definition lookup; other questions use conceptual search.
- `edit-context` evaluates the edit workflow context path. If symbol resolution is
  successful, route and resolved-route metrics will report `definition`.
  Otherwise they remain `search`. This mode passes through
  `args.tokenBudget`, `args.callerLimit`, and `args.calleeLimit`.

The per-query artifact records both `resolvedRoute` and `routedQuery`, making
automatic routing decisions visible rather than hiding them inside aggregate
quality scores.

### `expected.graphNeighbor`

`expected.graphNeighbor` is a single-hop follow-up assertion used by
`graphNeighborRecall`. The evaluator matches a result when:

- `graphDirection` equals `expected.direction`
- `filePath` matches the expected path (exact or suffix)
- if `symbol` is provided, chunk `name` equals that symbol

Important caveats:

- Only queries that declare `expected.graphNeighbor` are included in the
  `graphNeighborRecall` denominator.
- In non-`edit-context` retrieval modes, graph direction metadata is typically
  absent, so this metric is usually not recoverable there.
- `callee` matching depends on successful edit-context target resolution and
  emitted callee detail.

### `expected`

Required: at least one of:

- `expected.filePath` (exact target)
- `expected.acceptableFiles` (acceptable target list)

Optional:

- `expected.symbol`
- `expected.branch`
- `expected.graphNeighbor`

Validation errors are surfaced with clear path-specific messages (e.g. `queries[2].expected.acceptableFiles must be an array of strings`).

## Metrics

The harness computes:

Context response budgets and response-token metrics use the `cl100k_base` tokenizer rather than a character heuristic.

- Hit@1, Hit@3, Hit@5, Hit@10
- MRR@10
- nDCG@10
- Graph-neighbor recall (for queries declaring `expected.graphNeighbor`)
- Latency p50/p95/p99
- Token estimate + embedding call counts + estimated embedding cost
- Context response-token total/average/p95/max
- Context duplicate-candidate and selected-file ratios
- Context Hit@5 and MRR@10 per 1,000 returned response tokens
- Failure buckets:
  - `wrong-file`
  - `wrong-symbol`
  - `docs-tests-outranking-source`
  - `no-relevant-hit-top-k`

The separate `npm run eval:effectiveness` report uses:

- median and nearest-rank p95 returned-token counts across synthetic fixtures
- final-text evidence recall = expected literal evidence markers visible after route budgeting / expected evidence markers
- a versioned oracle exact-search snippet baseline that emits matching lines only and excludes discovery cost
- byte-stable JSON output with no network calls and no raw fixture content in the report

## Artifact layout

Each run writes to:

`benchmarks/results/<timestamp>/`

Files:

- `summary.json` — machine-readable summary
- `summary.md` — human markdown report
- `per-query.json` — per-query details and top-k hits
- `compare.json` — baseline deltas or sweep aggregate (when baseline/sweep used)

For reproducible multi-repository comparison methodology and disclosure controls,
see [Public Benchmark Matrix](./public-benchmark-matrix.md).

## Baseline blessing workflow

1. Run a trusted evaluation:

   ```bash
   npm run eval -- --dataset benchmarks/golden/medium.json
   ```

2. Copy the generated `summary.json` into the baseline path:

   ```bash
   cp benchmarks/results/<timestamp>/summary.json benchmarks/baselines/eval-baseline-summary.json
   ```

3. Re-run compare:

   ```bash
   npm run eval:compare -- --against benchmarks/baselines/eval-baseline-summary.json
   ```

4. If deltas are expected and acceptable, keep the updated baseline in version control.

## CI budget tuning

Search-only smoke budget: `benchmarks/budgets/default.json`, paired with
`benchmarks/golden/small.json`.

Checked-in budget:

```json
{
  "name": "default-eval-budget",
  "baselinePath": "benchmarks/baselines/eval-baseline-summary.json",
  "failOnMissingBaseline": true,
  "thresholds": {
    "hitAt5MaxDrop": 0.03,
    "mrrAt10MaxDrop": 0.03,
    "rawDistinctTop3RatioMaxDrop": 0.1,
    "p95LatencyMaxMultiplier": 1.35,
    "p95LatencyMaxAbsoluteMs": 4000,
    "minHitAt5": 0.4,
    "minMrrAt10": 0.25,
    "minRawDistinctTop3Ratio": 0.5
  }
}
```

For context token caps, ratios, and quality-per-token floors, see the
[pre-edit context budget](../benchmarks/budgets/pre-edit.json) paired with
`benchmarks/golden/pre-edit-context.json`. The search-only smoke budgets
(`default.json` and `ollama.json`) omit these thresholds. Configuring any context
threshold when no context queries are measured fails with
`contextMeasurementRequired`; use a context-bearing dataset or omit context
thresholds from a search-only budget.

Guidance:

- Tighten `hitAt5MaxDrop` / `mrrAt10MaxDrop` gradually.
- Keep `p95LatencyMaxMultiplier` tolerant enough for CI variance.
- Use absolute floor metrics (`minHitAt5`, `minMrrAt10`) to prevent silent quality drift.
- Keep context response caps at or below the production default unless a dataset intentionally exercises a larger `tokenBudget`.
- Add route/outcome gates (`minRouteAccuracy`, `minOutcomeAccuracy`) for datasets that assert `expectedRoute`/`expectedOutcome` so fallback behavior is enforced as an observable quality signal.
- Track quality-per-token floors together with absolute quality so smaller responses do not pass by becoming less useful.
- Duplicate-candidate gates measure retrieval waste before packing; the selected-file floor prevents evidence from concentrating in too few files.
