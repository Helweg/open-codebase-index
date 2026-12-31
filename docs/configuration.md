# Configuration

Configuration is optional. Defaults are applied when fields are omitted.

## Configuration locations

| Host | Project config | Project index | Global config | Global index |
|---|---|---|---|---|
| OpenCode | `.opencode/codebase-index.json` | `.opencode/index/` | `~/.config/opencode/codebase-index.json` | `~/.opencode/global-index/` |
| Claude | `.claude/codebase-index.json` | `.claude/index/` | `~/.claude/codebase-index.json` | `~/.claude/global-index/` |
| Codex, Pi, omp (CLI alias for Pi), Jcode | `.codebase-index/config.json` | `.codebase-index/index/` | `~/.config/codebase-index/config.json` | `~/.codebase-index/global-index/` |

Non-OpenCode hosts can fall back to existing OpenCode configuration or index state when a host-specific location does not exist.

CLI `--host omp` normalizes to canonical `pi` and uses the same existing `.codebase-index` configuration and storage; it does not introduce a separate storage mode or change the programmatic `HostMode` values.

Linked worktrees without their own host-specific project config inherit both the config and project index from the main checkout. Project-owned paths are stored relative to the project root, while branch catalogs and branch-scoped runtime state keep each checkout's contents separate. Adding a project config inside a worktree creates a local config and index boundary instead.

Ordinary indexing updates only the active branch’s call graph, for every supported language and indexing mode. Existing catalogs convert each branch on its next normal refresh; refresh rules remain language-specific.

Because inheriting worktrees operate on the same project index, clearing or force-rebuilding it from one checkout affects the main checkout and every other inheriting worktree. Legacy project indexes that contain absolute stored paths must be rebuilt once with `index_codebase` and `force: true`. Global indexes continue to use canonical absolute paths.

Git project indexes store file-change and retry state in `file-hashes.<branch-hash>.json` and `failed-batches.<branch-hash>.json`. Non-Git project indexes and global indexes keep the unnamespaced `file-hashes.json` and `failed-batches.json` filenames.

## Global and project merge rules

Global configuration is the base; project configuration takes precedence before engine defaults are applied.

- `indexing`, `search`, `debug`, `effectivenessMetrics`, and `mcp` merge field by field. Nested objects, including `indexing.gitBlame` and `indexing.scipTypeScript`, merge recursively. Omitted fields and empty objects retain global values; explicit values such as `false` and `0` override them.
- Arrays inside these settings replace the global array, including an explicit empty array. For example, `"indexing": { "includeIgnored": [] }` clears inherited ignored-path inclusions.
- `customProvider`, `embeddingFallback`, and `reranker` remain whole-object replacements when supplied by the project. Credentials and omitted endpoint settings are not copied into a replacement object. `"embeddingFallback": false` still disables an inherited replica.
- Top-level `knowledgeBases` and `additionalInclude` arrays are union-merged and deduplicated. Top-level `include` and `exclude` arrays replace their global counterparts. Other fields retain project-over-global replacement behavior.

For example, with this global configuration:

```json
{
  "indexing": {
    "maxFileSize": 200000,
    "maxFilesPerDirectory": 500,
    "gitBlame": { "enabled": true }
  }
}
```

A project configuration of `{ "indexing": { "linesPerChunk": 15 } }` retains all three global settings and changes only `linesPerChunk`. To disable inherited blame metadata, set `"indexing": { "gitBlame": { "enabled": false } }`.

This changes earlier whole-section replacement behavior for the five ordinary settings sections. To reset an inherited field, set its intended value explicitly rather than relying on omission to restore an engine default.

## Minimal example

```json
{
  "embeddingProvider": "auto",
  "scope": "project"
}
```

## Embedding providers

Supported values:

- `auto`
- `ollama`
- `openai`
- `google`
- `custom`

Automatic detection order:

1. Ollama
2. OpenAI
3. Google

### Ollama

```bash
ollama pull nomic-embed-text
```

```json
{
  "embeddingProvider": "ollama"
}
```

#### Choosing an Ollama embedding model

`nomic-embed-text` remains the default local model. It is the smallest tested
option and is a good starting point for most projects:

```bash
ollama pull nomic-embed-text
```

For a quality-focused local index, set `embeddingModel` explicitly. The
following models were measured locally on the representative and frozen
cross-repository cohorts:

| Goal | Model | Trade-off |
|---|---|---|
| Small, fast default | `nomic-embed-text` | Lowest storage and latency among the tested models |
| Balanced quality | `embeddinggemma` | Higher ranking quality with moderately higher latency and storage |
| Maximum tested local quality | `qwen3-embedding:0.6b` | Best measured cross-repository nDCG, with higher latency and storage |

For example, to use the balanced option:

```bash
ollama pull embeddinggemma
```

```json
{
  "embeddingProvider": "ollama",
  "embeddingModel": "embeddinggemma"
}
```

Changing an embedding model requires a force rebuild of its index. Check the
current state with `index_status`, then run `index_codebase` with `force: true`.
Keep the default when the additional local model download and query latency are
not worthwhile for your project. See the [local model comparison](benchmarks/2026-08-12-local-embedding-model-comparison.md)
for the methodology and measured results.

#### Batching Ollama embeddings

The indexer sends multiple embedding texts to Ollama in one request. This decreases
the number of HTTP requests and accelerates indexing against a remote Ollama host.
The `/api/embed` endpoint accepts an array of texts and returns one vector per
text. The indexer uses this endpoint for batches of two or more texts. A single-text
batch uses the legacy `/api/embeddings` endpoint. A chunk that the splitter divides
into multiple parts sends one text per part, so a batch can carry several parts of
the same chunk.

If the batched endpoint is not available, the indexer falls back to the legacy
per-text endpoint and remembers the result, so later batches skip the probe. If one
text exceeds the model context length, the indexer truncates and retries that text
by itself. If the batch response is malformed, the indexer retries each text by
itself so a bad batch response re-embeds each text cleanly. This is not in-run
per-text isolation: if a text then hard-fails per-text, the whole request batch
fails and is marked failed. The chunks in that batch recover on the next `index()`
run, where the recovery path re-embeds one text per request so a persistently-failing
text is isolated from healthy texts.

Control the batch size with the `embedding.batch` section:

```json
{
  "embedding": {
    "batch": {
      "maxBatchItems": 32,
      "maxBatchTokens": 65536
    }
  }
}
```

| Option | Ollama default | Purpose |
|---|---:|---|
| `maxBatchItems` | `16` | Maximum number of embedding texts in one request |
| `maxBatchTokens` | `65536` | Maximum total estimated tokens in one request |

Ollama encodes each text independently. The model context length applies to each
text and not to the batch total. Set `maxBatchTokens` to bound the request size and
the processing time. Set `maxBatchItems` to bound the number of texts (a chunk split
into multiple parts counts as one text per part). Both values are optional and must
be at least 1. When you omit a value, the indexer uses the Ollama default. These
knobs are driven by the presence of an Ollama endpoint, primary or replica. With no
Ollama endpoint on either side they are ignored: OpenAI, Google, and custom primaries
keep their existing request behavior because their own default token cap is already
tighter than the Ollama default. When one of the endpoints is Ollama, the shared outer
batch is bounded by `maxBatchItems`, and an explicit `maxBatchTokens` override bounds it
by tokens as well. The fallback wrapper replays a failed outer batch in full on the
replica, so this shared bound is what protects an Ollama replica; the same bound also
applies to the primary request.

The indexer runs up to five Ollama requests at the same time. Each request carries
up to `maxBatchItems` texts, so the worst case is five times `maxBatchItems` texts
in flight (80 texts at the default 16). A remote or memory-limited Ollama host can
run out of memory or exceed the 120-second request timeout when this number is too
high. Lower `maxBatchItems` for a small or remote host. The Ollama concurrency is
fixed at five and is not configurable; the custom provider exposes concurrency
through `customProvider.concurrency`.

### OpenAI and Google

Set the provider and corresponding environment credentials:

```json
{
  "embeddingProvider": "openai"
}
```

```bash
export OPENAI_API_KEY=...
```

For Google, use `embeddingProvider: "google"` and configure the Google API credentials expected by your environment.

`github-copilot` is no longer supported for embeddings because GitHub Models retired its inference API. Migrate to OpenAI, Google, Ollama, or a custom OpenAI-compatible endpoint, then force-rebuild the index.

### Google models

`gemini-embedding-2` is available with Google's recommended code-retrieval query and document formatting. The default remains `gemini-embedding-001` until retrieval benchmarking supports changing it.

### Custom OpenAI-compatible endpoint

```json
{
  "embeddingProvider": "custom",
  "customProvider": {
    "baseUrl": "http://localhost:11434/v1",
    "model": "nomic-embed-text",
    "dimensions": 768,
    "maxTokens": 8192,
    "timeoutMs": 30000,
    "concurrency": 3,
    "requestIntervalMs": 0
  }
}
```

The `/embeddings` path is appended to `baseUrl`. `apiKey` and `maxBatchSize` are optional.

Response rows with no `index` fields are consumed in array order. If any row includes `index`, every row must supply a unique integer from `0` to the request's input count minus one; vectors are reordered into input order, and invalid or mixed indices are rejected as non-retryable malformed responses. Indices restart at zero for each request when `maxBatchSize` splits a batch.

Changing provider, model, dimensions, or embedding strategy can make an existing index incompatible. Check `index_status` and rebuild with `force: true` only when required.

### Embedding fallback replica

Configure one optional `embeddingFallback` in the global or project configuration. Each query,
document or batch tries the primary first, then the replica after a network failure, request timeout,
or HTTP 401, 403, 404, 429 or 5xx response. The next call tries the primary again. There is no
background probing or sticky routing. Without this option, provider behavior is unchanged.

```json
{
  "embeddingProvider": "custom",
  "customProvider": {
    "baseUrl": "https://primary.example/v1",
    "model": "nomic-embed-text",
    "dimensions": 768,
    "maxTokens": 8192,
    "timeoutMs": 120000
  },
  "embeddingFallback": {
    "provider": "custom",
    "baseUrl": "http://localhost:11434/v1",
    "model": "nomic-embed-text",
    "dimensions": 768
  }
}
```

- Required replica fields: `provider`, `baseUrl`, `model`, and positive integer `dimensions`.
  Providers are `custom`, `ollama`, `openai`, and `google`. Pin the primary provider explicitly
  (not `auto`) and specify `embeddingModel` for an Ollama primary.
- Both endpoints must serve the **same model, weights, quantization and preprocessing**. Model names
  must match exactly (including quantization tags), except for existing built-in Ollama `:latest` aliases.
  Replica requests use the configured model name. Vectors must match the primary dimensions. Equal dimensions alone do not
  establish compatibility. Verify actual retrieval quality when switching inference engines or hardware.
- `maxTokens` inherits the primary contract. Declare it for an uncatalogued Ollama primary: with fallback
  enabled, its contract comes from these explicit dimensions/token limits instead of online discovery.
  A supplied token limit must match the primary contract. An unreachable primary therefore cannot block startup.
- `custom` and `openai` append `/embeddings` to the base URL. `ollama` uses native `/api/embed` and
  `/api/embeddings`, so give the Ollama server root without `/v1`. Switching between these protocols is
  supported. Google must use another Google-compatible endpoint, preserving query/document tasks.
- Optional `apiKey` belongs only to the replica. Primary credentials are never inherited. URL and key
  strings support `{env:NAME}` substitution. Private addresses and localhost are allowed by the existing
  outbound URL policy.
- With a replica configured, missing primary OpenAI/Google credentials do not block startup. The primary
  request is still attempted, and an authentication failure follows the same 401/403 fallback rule with
  a warning. Without a replica, the existing startup authentication checks remain.
- The project replaces the entire global fallback object. Set `"embeddingFallback": false` in a project
  to disable an inherited replica. An incompatible effective configuration fails before embedding requests.
- Existing request deadlines remain in effect. A custom replica inherits the primary custom timeout
  (otherwise 120 seconds). Native Ollama, OpenAI and Google retain their 120-second request deadlines.
  A refused connection fails immediately, but a silent primary can consume its whole deadline on every call.
- A split batch is replayed in full on the replica, without persisting partial primary results. Existing
  indexing retries still apply if both endpoints fail. The primary identity remains in index metadata,
  so enabling a compatible replica does not require rebuilding the index or change cache keys.
- Cancellation, invalid vectors, malformed responses and other HTTP client errors do not trigger replica
  switching. Existing provider-internal recovery still applies, including Ollama's legacy endpoint support.
  A fallback warning on stderr records the primary status/timeout even when debug logging is disabled, without credentials or input text. If both fail,
  the error retains both causes and uses the final failure's retry policy. If indexing retries,
  a rate-limit response from either endpoint activates the existing shared backoff.

The opt-in live regression uses only synthetic source text and a temporary index. Provide two
OpenAI-compatible Ollama URLs and the exact shared model contract, then run:

```bash
CBI_LIVE_PRIMARY_URL=http://primary-host:11434/v1 \
CBI_LIVE_FALLBACK_URL=http://localhost:11434/v1 \
CBI_LIVE_MODEL=nomic-embed-text CBI_LIVE_DIMENSIONS=768 \
npm exec -- vitest run tests/embedding-fallback-live.test.ts
```

It compares semantic retrieval ranks to the primary-only reference, tests both replica protocols,
reopens the index to bypass query caches, and simulates an outage through a local relay. Neither
Ollama server is stopped. The standard suite uses deterministic HTTP replicas without external models.

## Scope

```json
{
  "scope": "project"
}
```

- `project`: use a project index, stored with the repository by default.
- `global`: use a host-wide index, stored at the host’s global index path by default.

Global storage does not add other projects’ files to this project’s source selection.

### Index location

```json
{
  "indexPath": "~/.local/share/my-indexes/my-repo"
}
```

`indexPath` replaces the scope's default index directory, for example to keep a project index out of the repository. It must be absolute or start with `~/`, and supports `{env:NAME}` substitution. With `scope: "project"`, stored paths stay root-relative, so linked worktrees that use the same configuration (for example the same `--config` file) share the index exactly as they share `.claude/index/`. The main checkout owns the index; force rebuilds and recovery from a linked worktree are refused as for any inherited index. Give each project its own `indexPath`.

## Indexing defaults

| Option | Default | Purpose |
|---|---:|---|
| `autoIndex` | `false` | Run first-use automatic indexing for retrieval tools |
| `autoIndexWaitMs` | `10000` | Maximum first-use wait time |
| `autoIndexMaxRetries` | `5` | Transient lock retries |
| `autoIndexRetryDelayMs` | `100` | Initial retry delay |
| `watchFiles` | `true` | Watch files and branches for incremental updates |
| `pauseBackgroundIndexingOnBattery` | `false` | On macOS, defer automatic background indexing on battery |
| `maxFileSize` | `1048576` | Maximum file size in bytes |
| `maxChunksPerFile` | `100` | Maximum semantic chunks per file |
| `semanticOnly` | `false` | Skip generic blocks and keep semantic chunks |
| `retries` | `3` | Embedding retry attempts |
| `retryDelayMs` | `1000` | Initial embedding retry delay |
| `autoGc` | `true` | Enable automatic orphan cleanup |
| `gcIntervalDays` | `7` | Cleanup interval |
| `gcOrphanThreshold` | `100` | Orphan threshold for cleanup |
| `requireProjectMarker` | `true` | Require `.git`, `package.json`, or another project marker before watching |
| `maxDepth` | `-1` | Directory traversal depth; unlimited by default so nested source packages are included. Set a nonnegative limit explicitly for a bounded scan. |
| `maxFilesPerDirectory` | `100` | Per-directory file cap |
| `fallbackToTextOnMaxChunks` | `true` | Fall back to line chunks when the semantic cap is reached, except for sanitized XML and SVG chunks |
| `linesPerChunk` | `30` | Max lines per chunk for line-based parsing (`.jsonl`, `.txt`, unknown extensions, and the AST fallback). Lower it for finer-grained retrieval on line-delimited files. Only the line-based path is affected; AST-parsed languages are unchanged |
| `gitBlame.enabled` | `false` | Store git blame metadata for filtering |

Unlimited depth retains hidden/build/ignored-path exclusions, does not follow symlinks, and keeps file-size and per-directory caps. Compared with older defaults, normal indexing can discover more source files and therefore take more time or use more embedding tokens in hybrid mode. Existing explicit `maxDepth` settings are preserved; set `5` to retain the former depth bound.

When file watching uses Chokidar, an identified Node `watch` registration failure (`EPERM` or `EACCES`) for a readable, selected source file or directory, including the project root, can trigger the existing one-shot polling recovery, just like open-file exhaustion. The error must name an absolute path inside the project, and the target and all its ancestors must remain eligible under the watcher traversal, exclusion, Git-ignore, and protected-path policy. Readiness follows the replacement watcher, with policy-filtered catch-up for changes during replacement. Polling is not the default; unreadable, restricted, unselected, configuration-only, and unidentified or relative error targets do not enable this recovery.

Chokidar also receives explicit targets for local module configuration dependencies discovered at startup, including transitive `tsconfig` dependencies. This retains its independent first-change coverage when macOS omits an initial recursive directory notification. Existing selection, exclusion, and protected-path policies still apply; configuration notifications do not broaden which files are indexed.

With automatic indexing enabled, the combined watcher requests one ordinary coordinated refresh once file and Git subscriptions are ready, even if no caller waits for readiness. Readiness confirms the refresh was requested, not that indexing has finished. This catches edits made after the initial scan but before subscriptions became ready, including during background-leader promotion. Existing in-flight indexing coalesces the refresh; unchanged chunks reuse their embeddings. Watcher-only mode (`autoIndex: false`) and a watcher stopped before readiness do not request a startup refresh.

For the disabled-by-default compiler-index pilot, see [Optional SCIP TypeScript enrichment](scip-typescript.md).

Python call graphs support conservative local relative imports such as `from .formatting import format_payment` and explicit aliases. The importer and target must be indexed, package paths must have indexed `__init__.py` files, and the target must be a unique top-level function. Absolute/namespace imports, multiline imports, decorated targets, ambiguous modules, shadowing and detected dynamic rebinding are not resolved by this extension. Complex string interpolation also causes conservative abstention. This is static source analysis, not execution of Python's runtime import machinery. Normal indexing updates older graph metadata and refreshes affected Python graph sources in both indexing modes.

`indexing.mode` defaults to `"hybrid"`. Set it to `"structural"` for a separate provider-free keyword and graph index. See [structural indexing](structural-indexing.md) for storage isolation and unsupported semantic operations.

XML and SVG are opt-in formats. Add `**/*.xml` or `**/*.svg` to `additionalInclude` when they are useful to the project. XML chunks preserve element paths, text, and bounded attributes. SVG chunks preserve `text`, `title`, `desc`, and accessibility attributes while excluding geometry, styles, classes, and layer metadata.

Search and similarity results, as well as external reranker documents, use the reconstructed semantic XML/SVG chunk rather than raw source lines. `contextLines` does not expand markup snippets, and reported line numbers remain the original chunk's source coordinates. If the current source or parser settings no longer reproduce the indexed chunk, its content is reported as unavailable until the file is reindexed.

Example:

```json
{
  "indexing": {
    "autoIndex": false,
    "watchFiles": true,
    "maxFileSize": 1048576,
    "maxChunksPerFile": 100,
    "requireProjectMarker": true,
    "gitBlame": {
      "enabled": false
    }
  }
}
```

## Search defaults

| Option | Default | Purpose |
|---|---:|---|
| `maxResults` | `20` | Default result limit |
| `minScore` | `0.1` | Minimum accepted score |
| `includeContext` | `true` | Read source context for full results |
| `hybridWeight` | `0.5` | Keyword weight for weighted fusion |
| `fusionStrategy` | `rrf` | `rrf` or `weighted` |
| `rrfK` | `60` | Reciprocal-rank fusion constant |
| `rerankTopN` | `20` | Deterministic reranking pool |
| `contextLines` | `0` | Extra source lines around results |
| `routingHints` | `true` | Inject host routing guidance |
| `routingGraphHandoffHints` | `false` | Include graph handoff guidance |
| `routingHintRole` | `system` | `system` or `developer` |
| `communityBoost` | `0` | Opt-in multiplicative boost (`0` to `1`) for candidates in an exact query symbol's call-graph community |

`communityBoost` is experimental and disabled by default. It activates only when the query contains one unambiguous exact symbol already present in the active branch catalog. Existing branch, directory, file-type, chunk-type, blame, and score filters run first, so community context can reorder only candidates that already passed normal search scope. Missing or ambiguous symbols and unavailable graph data fall back to the existing ranking.

## MCP operation runtime

```json
{
  "mcp": {
    "stallTimeoutMs": 300000
  }
}
```

`mcp.stallTimeoutMs` limits inactivity, not total operation duration. Every phase change, heartbeat, and raw indexing progress event rearms the timer. The default is `300000` milliseconds. Set it to `0` to disable stall detection. Positive values are normalized to the safe timer range from `1000` through `2147483647` milliseconds.

The MCP server writes redacted per-process runtime state below `<indexRoot>/mcp-runtime/`. These records contain operation names, phases, timestamps, process identity, and ordered-shutdown state only. They never contain tool arguments, queries, paths, provider URLs, response bodies, raw exception causes, or secrets. Active records are updated atomically, phase changes are persisted immediately, disk heartbeats are limited to one every five seconds, and records older than seven days are removed during status inspection. Cross-process status checks allow one disk-heartbeat interval before reporting a suspected stall so the persistence throttle does not create a false warning.

## Include and exclude patterns

```json
{
  "include": ["**/*.ts", "**/*.tsx"],
  "additionalInclude": ["scripts/**/*.mjs"],
  "exclude": ["**/build/**", "vendor/internal/private/**"],
  "indexing": {
    "includeExcluded": ["build-tools/**", "vendor/internal/**", ".github/**"],
    "includeIgnored": ["build-tools/**"]
  }
}
```

- `include` replaces the default include patterns.
- `additionalInclude` extends the defaults.
- `exclude` replaces the default exclude patterns. Explicit exclusions always win, even when the same path matches an opt-in pattern. Directory globs such as `**/generated/**` skip the whole tree.
- `indexing.includeExcluded` defaults to `[]`. It selectively permits paths blocked by automatic exclusions, including build-named paths, dependency/output directories, hidden paths, and default minified/bundled-file patterns. For example, the configuration above permits source under `build-tools/`, `vendor/internal/`, and `.github/`, but still excludes `build/` output and `vendor/internal/private/`.
- Opt-in patterns are project-relative globs. Use a file pattern for one file or `directory/**` for its descendants. Parent directories are traversed when they could contain a match, but unselected files and sibling trees remain filtered. Files must still match `include` or `additionalInclude`, and indexing size, depth, and per-directory limits still apply.
- Automatic default excludes are distinguished from explicit `exclude` arrays. You can omit `exclude` and opt in selected paths without disabling the remaining defaults. An explicitly supplied array remains authoritative, even if it repeats a default pattern.
- Git metadata, index-storage directories, and watcher restricted-path safeguards cannot be opted in. These protections also apply when an opt-in pattern is broad. Dedicated configuration-file notifications remain separate from source indexing.
- Discovery, indexing, freshness checks, watcher snapshots, and both Chokidar and native watcher filtering use the shared path policy. Automatic build-directory exclusions match a dash/underscore-delimited `build` token: `build/`, `build-debug/`, `_build/`, `app-build/`, and `cmake-build-debug/` remain filtered, but `clap_builder/`, `builder/`, `rebuild/`, `build.rs`, and `build.gradle` are not excluded merely for containing those letters. Explicit `exclude` arrays and `.gitignore` still apply; an explicitly configured `**/*build*/**` remains authoritative.
- Incremental `/index` and `retryFailedBatches` drop stale failed-batch retries for paths that are now explicitly excluded, so previously failed chunks are not re-embedded. A selected automatic exclusion does not itself make an otherwise eligible failed batch excluded.
- `.gitignore` is also respected. Tracked Git files can still be excluded from the index with `exclude`; `.git/info/exclude` is not read.
- `indexing.includeIgnored` remains a separate, Git-only opt-in for matching project files ignored by `.gitignore`. It does not bypass automatic exclusions or explicit `exclude` patterns. If a source path is blocked by both Git rules and automatic filters, select it in both `includeIgnored` and `includeExcluded`, as shown for `build-tools/**` above.
- `includeExcluded` patterns are evaluated relative to each additional knowledge-base root too. Project `includeIgnored` patterns do not bypass a knowledge base's Git-ignore rules.
- Use narrow patterns: opting in broad excluded trees can index generated or sensitive files and increase indexing time or embedding costs. Git itself continues to ignore these paths.

## Private GitHub history

`repositoryHistory.repositories` is a **project-local only** source list. Each source requires `repository: "[HOST/]OWNER/REPO"` and explicit `enabled: true`; `initialSince` optionally bounds initial **created-at** history. Omit it to include all history. Bare `owner/repo` defaults to GitHub.com; explicit `github.com/OWNER/REPO` is an alias for the same lowercase `owner/repo`. Enterprise identities canonicalize to lowercase `hostname/owner/repo`. The optional host must be a DNS hostname: URLs, credentials, ports, and traversal components are not accepted. History configuration is independent of embedding/code-index configuration and is not inherited from global settings or another worktree.

```json
{
  "repositoryHistory": {
    "repositories": [
      { "repository": "owner/repo", "enabled": true, "initialSince": "2026-10-01" },
      { "repository": "github.example.com/team/service", "enabled": true, "initialSince": "2026-10-01" }
    ]
  }
}
```

For Enterprise authentication, use normal `gh auth login --hostname github.example.com` yourself. History uses existing `gh` authentication without copying credentials or changing authentication; supported sync requires REST and GraphQL access through `gh` on the selected server.

```sh
ocbi history sync --project /path/to/repo --host omp --repository github.example.com/team/service
```

The server hostname participates in source, cache, staging, citation, and permission identity, keeping identical owner/repo names on different servers isolated. Existing GitHub.com snapshots remain compatible; valid legacy GitHub.com staging can resume under its lease after fresh repository/principal/window proof, but Enterprise never adopts legacy hostless staging. Citation URLs and `#number` references derive from the selected host. Explicit URL references are validated, not rewritten across hosts or fetched from another host. Access-loss cleanup affects only the selected source.

Use `ocbi history sync` manually, then local `history search`, `status`, and `clear` (pass the appropriate `--project`/`--host`). The matching `repository_history_*` tools are available across hosts. `open-codebase-index-mcp --history-only --project /path --host codex` starts without code-index/embedding-provider initialization; status/clear also work without the native addon, while enabled sync/search uses native BM25. No history embedding/reranker requests occur. Full per-page reconciliation remains explicit/resumable; ETags reduce unchanged response bodies and supported GET primary-quota cost, not HTTP count or secondary limits. Unchanged lexical content reuses its serialized index. An initial `--since` overrides configuration, and the configured baseline is recorded separately so later unchanged configuration keeps that effective window; changed/removed bounds give clear-first feedback. Status reports `initialSinceMismatch` and `lexicalRebuildRequired`; older lexical caches rebuild locally before first search, without network or cursor/freshness advancement. Old raw staging is retired under lease. Disabled sync/search do not access APIs or cached bodies; clear removes published/projected/staged history and orphan preparations even when disabled. See [privacy, permissions, timestamp provenance and lifecycle](tools.md#private-github-repository-history).

## Knowledge bases

Index additional directories alongside the project:

```json
{
  "knowledgeBases": [
    "../shared-docs",
    "/absolute/path/to/reference-source"
  ]
}
```

Paths can be absolute or relative to the project root. OpenCode and Pi also expose host-native tools for adding, listing, and removing knowledge bases. When multiple repositories are configured, repository retrieval tools search the current configured repository index by default rather than automatically fanning out across every configured repository.

A neighboring repository is **not** searched automatically just because it is named in the question. Add its directory here (or with a knowledge-base tool), index the project, and verify that the resulting evidence includes files from both roots. `codebase_context` and `codebase_search` search the configured index rather than independently querying every repository. Results from multiple configured roots include an origin label and a repository-relative source path in conceptual context evidence.

### Opt-in PDF text indexing

PDF discovery is disabled by default. To index text-based PDFs in the project or
configured knowledge bases, add an explicit include pattern:

```json
{
  "additionalInclude": ["**/*.pdf"],
  "knowledgeBases": ["../shared-docs"]
}
```

The normal `indexing.maxFileSize` discovery limit still applies first and defaults
to 1 MiB. Increase it explicitly if intended PDFs are larger. After admission, the
PDF extractor also enforces internal defaults of 20 MiB input, 500 physical pages,
and 2,000,000 extracted characters. OCR, password entry, remote downloads, and
image-only PDFs are not supported. Invalid, protected, scanned, blank, or over-limit
documents are reported per file without preventing other files from indexing.

Search and context results cite physical, 1-based positions such as `manual.pdf,
p. 3` or `manual.pdf, pp. 3-4`; source line fields remain reserved for source files.
Extracted text and page metadata are stored inside the index so search, retries, and
reranking do not reread PDF bytes as UTF-8. Treat the index as sensitive plaintext
data and protect it like the source documents. Extraction itself is local, but the
extracted text is sent to the configured embedding provider and, when enabled, the
configured reranker under the same privacy rules as source code.

## External reranking

Reranking is disabled unless configured.

```json
{
  "reranker": {
    "enabled": true,
    "provider": "cohere",
    "model": "rerank-v3.5",
    "apiKey": "...",
    "topN": 20,
    "timeoutMs": 10000
  }
}
```

Providers:

- `cohere`, default base URL `https://api.cohere.ai/v1`
- `jina`, default base URL `https://api.jina.ai/v1`
- `custom`, requires `baseUrl`

When reranking is enabled, `topN` defaults to `15` and `timeoutMs` defaults to `10000`. Directory, file-type, chunk-type, branch, and blame filters are applied before candidates are sent to the reranker.

## Debug and metrics

```json
{
  "debug": {
    "enabled": true,
    "logLevel": "info",
    "metrics": true
  },
  "effectivenessMetrics": {
    "enabled": false
  },
  "mcp": {
    "stallTimeoutMs": 300000
  }
}
```

Debug defaults:

- logging disabled
- log level `info`
- search, embedding, cache, GC, and branch categories enabled when logging is active
- operational metrics enabled when debug logging is active

`effectivenessMetrics.enabled` separately opts into privacy-safe, process-lifetime repository-tool aggregate counters.

### Embedding request metrics (Prometheus textfile)

Set `OCBI_EMBEDDING_METRICS_FILE` **in the environment of the process that sends
embedding requests**. Use an absolute `.prom` path in an existing, writable
local directory. No file or listener is created by default. This is separate
from debug logging and `index_metrics`.

```sh
OCBI_EMBEDDING_METRICS_FILE=/var/lib/node_exporter/textfile/ocbi.prom ocbi index
```

Start Prometheus Node Exporter with
`--collector.textfile.directory=/var/lib/node_exporter/textfile` and scrape Node
Exporter's `/metrics` as usual. For a one-shot command, the `ocbi.prom` file
remains readable after the process exits, so collection does not require the
CLI to still be running at scrape time. A long-lived embedding process publishes
atomic snapshots at most once per second while recording requests, with a
final pending snapshot written on normal exit. Abrupt termination (e.g.
`SIGKILL`) can lose observations since the last snapshot. Export errors do
not fail embedding requests or indexing.

Use one dedicated, fixed file per scrape target, with only one embedding
process writing to it at a time. Multiple OCBI files in one collector directory
can produce duplicate series. Node Exporter's own `node_textfile_mtime_seconds`
metric includes the configured snapshot path; use a neutral path and drop that
collector metric with Prometheus metric relabeling if paths must not be stored.
A supervised MCP worker needs the variable in the worker's environment; with
isolated mode, setting it only on the CLI or relay does not measure the
service. Snapshots are process-lifetime totals, not a durable event
log: each publisher replaces the previous snapshot, and a scrape can miss an
entire run if the next run replaces its file first. The last snapshot stays
visible until replaced or removed; remove retired targets' files. A process
that never constructs an embedding provider (for example, structural-only
indexing) leaves the file untouched.

Each provider request contributes one observation, including retries, fallback
requests, and provider-side client batch splits. A success is a completed,
validated embedding response; timeouts and rejected or invalid responses are
failures. Duration excludes queue time and retry backoff. Cache hits and
provider detection probes are not embedding requests. Labels are limited to
the built-in provider kind (`custom`, `google`, `ollama`, `openai`), outcome
(`success`, `failure`), and fixed histogram bounds. No model names, request
contents, file paths, repository identifiers, endpoint URLs, credentials, or
run IDs are exported.

Example PromQL (filter to your Node Exporter target as needed):

| Question | Query |
| --- | --- |
| Attempts by outcome in the latest snapshot | `ocbi_embedding_request_items_count{provider="custom"}` |
| Mean input items per attempt in the latest snapshot | `ocbi_embedding_request_items_sum{provider="custom"} / ocbi_embedding_request_items_count{provider="custom"}` |
| Batch-size distribution in the latest snapshot (cumulative buckets) | `ocbi_embedding_request_items_bucket{provider="custom"}` |
| Largest actual batch vs. configured `customProvider.maxBatchSize` (example: `32`) | `ocbi_embedding_request_items_max{provider="custom"} / 32` |
| P95 request duration by outcome over five minutes (long-lived process) | `histogram_quantile(0.95, rate(ocbi_embedding_request_duration_seconds_bucket{provider="custom"}[5m]))` |

Use snapshot totals rather than `rate()` to inspect a single short-lived run.
Other constraints, such as the token budget, can keep actual batches below the
configured item limit.

## Complete representative example

```json
{
  "embeddingProvider": "auto",
  "scope": "project",
  "indexing": {
    "autoIndex": false,
    "watchFiles": true,
    "pauseBackgroundIndexingOnBattery": false,
    "maxFileSize": 1048576,
    "maxChunksPerFile": 100,
    "semanticOnly": false,
    "requireProjectMarker": true,
    "maxDepth": -1,
    "maxFilesPerDirectory": 100,
    "fallbackToTextOnMaxChunks": true,
    "gitBlame": {
      "enabled": false
    }
  },
  "search": {
    "maxResults": 20,
    "minScore": 0.1,
    "includeContext": true,
    "hybridWeight": 0.5,
    "fusionStrategy": "rrf",
    "rrfK": 60,
    "rerankTopN": 20,
    "contextLines": 0,
    "communityBoost": 0
  },
  "knowledgeBases": [],
  "debug": {
    "enabled": false,
    "logLevel": "info",
    "metrics": true
  },
  "effectivenessMetrics": {
    "enabled": false
  }
}
```

For recovery steps, see [Troubleshooting](../TROUBLESHOOTING.md). For internals, see [Architecture](../ARCHITECTURE.md).

### MCP engine idle timeout

The MCP command keeps a lightweight stdio supervisor connected while its indexing
engine is idle. For `--host codex`, the engine shuts down after 900 seconds without
useful work. Other hosts retain their existing direct lifecycle by default.

Use `--mcp-idle-timeout <seconds>` to choose a non-negative integer timeout.
A positive value enables supervision for any MCP host. `0` disables supervision.
For example:

```sh
open-codebase-index-mcp --host codex --project /path/to/project --mcp-idle-timeout 900
```

Calls, automatic indexing, and pending watcher work prevent idle shutdown. MCP
pings and background lease renewal do not reset the timeout. Sleeping stops file
watching and releases the engine's memory and background-worker lease. The next
useful request starts a new engine, replays the MCP initialization internally,
and uses the existing incremental freshness checks. Concurrent requests share
one startup. Changes made while sleeping are picked up on restart.

After an unexpected engine exit, `index_status` may be retried once. Other
requests already submitted to the engine fail explicitly and are not replayed,
because their outcome may be uncertain. Startup is bounded to ten seconds.
Messages are limited to 8 MiB per newline-delimited frame. The supervisor retains
at most 128 pending messages and 16 MiB of queued/request data. Excess requests
receive an explicit overload error. Notification overflow or an oversized frame
closes the connection with a stderr diagnostic. Stream backpressure pauses the
corresponding reader. Cancellations remove unsent requests even while engine input
is blocked. At most 128 reverse requests may be outstanding.

Closing the client also closes its engine, with a five-second forced-shutdown
fallback. Lifecycle diagnostics go to stderr without tool arguments or source
content.

External process cleaners must preserve the lightweight MCP supervisor while its
client connection is open. Terminating the supervisor itself still closes stdio
and requires client-side reconnection. Upgrading the package does not change
external cleanup scripts or reconnect existing client sessions.
