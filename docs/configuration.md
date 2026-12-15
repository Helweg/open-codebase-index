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

Because inheriting worktrees operate on the same project index, clearing or force-rebuilding it from one checkout affects the main checkout and every other inheriting worktree. Legacy project indexes that contain absolute stored paths must be rebuilt once with `index_codebase` and `force: true`. Global indexes continue to use canonical absolute paths.

Git project indexes store file-change and retry state in `file-hashes.<branch-hash>.json` and `failed-batches.<branch-hash>.json`. Non-Git project indexes and global indexes keep the unnamespaced `file-hashes.json` and `failed-batches.json` filenames.

## Repository config and shared store

A repository can carry its own host-neutral config at `<git common dir>/codebase-index/config.json`. The Git common directory is the `.git` directory of a normal clone, or the bare repository (or separate Git directory) that linked worktrees point at; `git rev-parse --git-common-dir` prints it. When this file exists, every checkout of the repository (the main worktree and every linked worktree, bare-base layouts included) uses one shared store and the file's settings, in every host mode. Without the file nothing changes.

For a normal clone at `~/src/example`, the file is `~/src/example/.git/codebase-index/config.json`:

```json
{
  "storage": { "indexPath": "/data/example-index" },
  "checkouts": {
    "primary": { "path": "~/src/example", "watchFiles": true, "autoIndexOnStartup": true },
    "secondary": { "watchFiles": false, "autoIndexOnStartup": false }
  },
  "indexing": { "autoIndex": true, "autoIndexWaitMs": 60000 },
  "search": { "maxResults": 30 }
}
```

An empty object (`{}`) is enough to turn on the shared store and roles with the defaults.

| Field | Purpose |
|---|---|
| `storage.indexPath` | Shared store. Absolute, `~/...`, or relative to the common directory. It may sit behind a symlink; locks and leases use the real path, so servers that reach the same store through another spelling coordinate with each other. Default: `<common dir>/codebase-index/index` |
| `checkouts.primary.path` | The primary checkout. Absolute, `~/...`, or relative to the common directory. Without it, the main worktree of a normal clone is primary; a bare-base layout (a bare repository, or a Git directory not named `.git`) has no primary until this is set |
| `checkouts.primary` / `checkouts.secondary` | Role overrides: `watchFiles` and `autoIndexOnStartup` are applied to `indexing` for checkouts in that role |
| any ordinary section | `indexing`, `search`, `include`, `exclude`, `knowledgeBases`, `additionalInclude`, `debug`, `mcp`, embedding settings and so on, applied to every checkout of the repository. Relative `knowledgeBases` resolve against the checkout root |

Roles: the primary checkout owns the store. Only the primary can clear it with `index_codebase` and `force: true`; secondary checkouts index, search, and recover an interrupted run in the shared store but cannot force-clear it. A configured primary that does not exist or belongs to another repository makes every checkout secondary, and status says why.

Without the file, stores stay at `<checkout>/<host dir>/index` with the worktree inheritance described above. The repository config is opt-in because the shared default store is a different directory, and switching to it silently would start an empty index.

### Merge order with a repository config

From lowest to highest precedence:

1. global config
2. the repository config (without `storage` and `checkouts`)
3. the role override from `checkouts.primary` or `checkouts.secondary`
4. the checkout's own project config (its host config, else for non-OpenCode hosts its own `.opencode/codebase-index.json`)

`indexing`, `search`, `debug`, `mcp` and `effectivenessMetrics` merge key by key across these layers, so a worktree's own `indexing` section keeps the repository config's other `indexing` keys while an explicit project value wins. `customProvider`, `reranker` and `embeddingFallback` are replaced whole by a higher layer, so a project-chosen endpoint never inherits a lower layer's API key. Arrays such as `include` and `exclude`, and scalars, are replaced; `knowledgeBases` and `additionalInclude` are unions.

With a repository config, a linked worktree no longer inherits the main checkout's project config; the repository config takes that role. Local `.claude/index`, `.codebase-index/index` and `.opencode/index` directories are not read; status warns when the checkout has its own host index directory.

An explicit `--config` file replaces the settings layers, as before. The store and roles still come from the repository config.

### Errors and changes

- A repository config that is not valid JSON, or whose fields have the wrong type (for example a non-string `storage.indexPath` or `checkouts.primary.path`, or a non-boolean role flag), is a config error naming the file. So is a file that exists but cannot be read (a permission error, a directory, or a symbolic link whose target is missing). The checkout does not fall back to a local store. Unknown keys are ignored.
- A secondary checkout never deletes shared store files. It refuses `index_codebase` with `force=true` and clears, and when the shared keyword index or database is unreadable or corrupted it reports an error naming the primary checkout (or asking for `checkouts.primary.path`) instead of resetting the store. Rebuild from the primary.
- The evaluation CLI follows the same routing: without `--config` it uses the merged settings; an explicit `--config` replaces all settings. Project-scope `--reindex` is refused in every checkout of a repository with a repository config, before any file is written or deleted, because it would clear the shared store.
- Each process resolves its store and role once. Editing the file does not move a running server to another store; `index_status` reports that the repository config changed since start until the server restarts.

### Status

`index_status` (in every host, including Pi and omp) and `ocbi status` end with the route:

```text
Store: /data/example-index (repository config <common dir>/codebase-index/config.json)
Checkout role: secondary - linked worktree; the main worktree <main worktree path> is primary
```

The source is `repository config <path>` (from `storage.indexPath`), `repository default store` (`<common dir>/codebase-index/index`) or `host default` (no repository config). When the effective scope is `global`, the line reads `Store: <path> (global scope)` with no checkout role. Pi and omp print no route block for a checkout without a repository config. Warnings follow on `Warning:` lines.

### Git post-checkout hook

A checkout that skips the startup index (`checkouts.secondary.autoIndexOnStartup: false`) gets its first index from the first retrieval, or earlier from the post-checkout hook the package ships:

```bash
ocbi hooks install --repo <repo> --host claude   # a checkout, linked worktree or bare repository
ocbi hooks status --repo <repo>                  # what is installed, and whether it runs this package
ocbi hooks uninstall --repo <repo>
```

`install` writes `hook.ocbi-post-checkout.event` and `hook.ocbi-post-checkout.command` to the repository's local git config when git supports config-based hooks (`git hook list` exists; git 2.54 has them). On an older git, or with `--method file`, it writes a managed `post-checkout` script into the hooks directory git uses (`git rev-parse --git-path hooks`: `<git common dir>/hooks`, or `core.hooksPath`). An existing `post-checkout` script or link there is moved to `post-checkout.ocbi-chained` and runs first; `uninstall` moves it back. A `core.hooksPath` outside the repository may be shared by other repositories, so the script method refuses it; use the config method, or call `ocbi hook post-checkout "$@"` from that hook yourself. One inside the working tree gets a warning: each worktree resolves it to its own directory, and the script shows up as a working-tree change. `install` refuses a `hook.ocbi-post-checkout` it did not write, and `uninstall` leaves one alone. Every run is idempotent, and a reinstall keeps the installed `--host` unless you pass one.

The command names the node binary and the `ocbi` script by absolute path, so it keeps working across upgrades installed in the same place. When either path is gone (a removed node version, say) the hook does nothing rather than fail the checkout, and `status` reports it as `stale` and as `other-install` when it runs a different copy of the package; rerun `install` then. `--node <path>` picks another node binary.

The hook, `ocbi hook post-checkout <prev> <new> <flag>`, returns at once and refreshes in a detached, low-priority `ocbi index` run:

- It runs after a branch checkout (flag `1`), which includes `git worktree add` and `git clone`. File checkouts, rebases and `OCBI_PREWARM=0` are skipped.
- It runs only in a repository with a repository config, and only when the checkout's project-scope store is the repository's store; a `global` scope from any layer makes it do nothing. It never forces a rebuild.
- One refresh runs per checkout. A checkout during a refresh queues one more pass; further checkouts while one is queued add nothing. `INDEX_BUSY` (another process indexing the store) is logged and not retried; retrieval refreshes on demand.
- A refresh cannot write over a vector index that no longer loads. The run that finds one records it next to the store (`vectors.integrity.json`, see [Vector index files](#vector-index-files)), and while that record names the store's current publication the hook logs `== skipped` with the broken file and the repair command instead of refreshing. It refreshes again once `ocbi repair` or a rebuild has replaced the publication. A checkout configured for a structural index has no vector index and is refreshed whatever such a record says.
- The refresh runs without the `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and other repository-pinning variables git exports to hooks.
- Logs and locks live in `<git common dir>/codebase-index/logs/post-checkout/`, named after the checkout directory plus a hash of its real path.
- After a refresh, or a refresh skipped for a broken vector index, at most once a day per repository, it runs three checks and logs their results. They only log and notify; the hook never rebuilds, repairs or prunes.
  - **Compatibility**: the verdict `ocbi status --json` reports as `compatibility`. The store is incompatible when its embeddings come from another provider, model or dimension count than the config names, or when a release changed a store format (the embedding strategy, or legacy checkout-absolute path storage). That follows a config change or an upgrade, and it is the only case that needs a full rebuild. With `install --stale-notify <command>`, an incompatible store gets a "Rebuild needed" notification with a Rebuild action that runs `ocbi-rebuild <checkout>` when `ocbi-rebuild` (the [local wrapper](local-wrapper.md)'s rebuild) is on the hook's `PATH`; otherwise the message ends with the manual `ocbi index --force` command. A store that needs a rebuild skips the stale count. `OCBI_COMPAT_CHECK=0` turns this check off.
  - **Integrity**: whether the store's vector index and its metadata load, as `ocbi status` finds. With `--stale-notify`, a store whose vector index is broken gets a "Repair needed" notification naming the store and the broken file, with a Repair action that runs `ocbi repair` for the checkout. The repair rebuilds the vector index from the embeddings in the store's database without re-embedding, and says so when the store needs a full rebuild instead. The check is skipped for a store that needs a rebuild, which replaces the vector index anyway. `OCBI_INTEGRITY_CHECK=0` turns this check off.
  - **Stale catalogs**: how many catalogs of deleted branches and worktrees `ocbi prune` would remove. From `OCBI_STALE_THRESHOLD` (15) on, with `--stale-notify`, a "Worth a cleanup" notification with a Prune action that runs `ocbi prune --apply`. Stale catalogs never need a rebuild. `OCBI_STALE_CHECK=0` turns this check off.

  These checks need no timer. The [local wrapper](local-wrapper.md#scheduled-check)'s scheduled check (`ocbi-schedule`) runs the compatibility and stale-catalog checks on a clock and is optional; it does not check integrity.

  The notifier runs as `<command> <title> <body> [<action label> <action command>]`, the contract of the local wrapper's `ocbi-notify.sh`, which shows the action as a button. A notifier that accepts only a title and a body, such as bare `notify-send`, needs a wrapper script. Each check runs at most once a day per repository, by one worker at a time when the git directory is used from one machine; workers on several machines sharing a git directory can send duplicate notices. While the day's compatibility verdict is incompatible, later checkouts that day skip the stale count too. A check that could not run (an unreadable store, say), or a pass skipped because the refresh found the store busy, is retried after the next checkout without repeating a check that already ran that day.

Windows is not supported: `ocbi hooks` exits with an error and the hook does nothing.

### Vector index files

A hybrid index keeps its vectors next to the database, under the index directory:

| Path | Content |
|---|---|
| `vectors.pointer.json` | Names the current generation, with the size and fingerprint of its two files. Replaced by one rename. |
| `vectors.generations/<id>/vectors` | The usearch index of one generation, ending in a trailer that binds it to its metadata. |
| `vectors.generations/<id>/vectors.meta.json` | The chunk keys and metadata of that generation. |
| `vectors.generations/<id>/pointer.pending` | The generation's pointer until it is published. Publishing renames this file to `vectors.pointer.json`, so a generation directory without it has been published, and a store that has one and no pointer is a broken store, not an empty one. |
| `vectors.generations/.staging-<id>/` | A generation while it is written. |
| `vectors.integrity.json` | Present only after a load found the current publication broken: which file, why, and when. |
| `vectors`, `vectors.meta.json` | The layout before 0.38.2-gd.12, written in place. Read when there is no pointer. |

A save writes a complete new generation, checks it, syncs it to disk, and then publishes it by renaming the pointer. A save that stops at any point before the rename leaves the previous publication current; one that stops after it leaves the new one. The generation before the current one stays on disk until the next save, and anything older, with files a stopped save left behind, is removed then. Clearing an index, as a forced rebuild does first, publishes an empty generation the same way, so the cleared one stays current if that save fails. The same holds when an index run finishes a clear that was interrupted, or resets a project store whose database is corrupt: the empty generation is published before anything else is removed.

A store saved by an earlier release needs no rebuild: it loads as it is, and the next ordinary index run that writes the vector index publishes it as a generation. The first such run keeps the old `vectors` and `vectors.meta.json` as the previous publication, and the one after it removes them. A pointer always wins over those two files, so a process still running an earlier release does not see what newer ones publish; restart hosts after upgrading. To go back to an earlier release, copy the current generation's two files to `vectors` and `vectors.meta.json`, then remove `vectors.pointer.json` and the `vectors.generations` directory.

When a publication does not load, the first load to notice records it in `vectors.integrity.json`. Every later `index_status`, retrieval call, `ocbi status` and hook pass answers from that record without reading the index again, until the publication changes: another pointer, even one that names the same generation, or a vectors or metadata file replaced or rewritten under its name. A store that has published a pointer and no longer has one is reported the same way, as a missing pointer, and is not read as an empty store or from an older `vectors` file. `ocbi repair` ([Human CLI](installation.md#human-cli)) reads the publication itself, so it also clears a record that no longer holds. A pointer whose `version` this release does not read was written by another release: it is reported as unreadable, not as broken, and nothing in this release writes over it or removes it: an index run, a forced rebuild, a clear, the repair, and an index run that would finish an interrupted clear all stop with the release to use, and leave the publication and any recovery marker as they are.

### Sharing a store with older servers

The store format and metadata are unchanged. Older servers do not read the repository config. While an older server and a newer one share a store (for example through a symlinked host index directory), keep settings that change index content (`embeddingProvider`, `embeddingModel`, `customProvider`, `include`, `exclude`, `additionalInclude`) in the global config so both read the same values. Older servers do not know about roles and can still force-clear the store.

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

- `project`: store the index with the repository.
- `global`: use the host-specific global index path.

## Indexing defaults

| Option | Default | Purpose |
|---|---:|---|
| `autoIndex` | `false` | Run first-use automatic indexing for retrieval tools |
| `autoIndexOnStartup` | `true` | Run the automatic index when a server starts. `false` skips only that run; retrieval-triggered refresh and watchers still run. Usually set per role in a [repository config](#repository-config-and-shared-store) |
| `autoIndexWaitMs` | `10000` | Maximum time a retrieval call waits for automatic indexing or for another session's index refresh, in ms. Values are clamped to 0-600000. MCP calls report progress while they wait |
| `autoIndexMaxRetries` | `5` | Transient lock retries |
| `autoIndexRetryDelayMs` | `100` | Initial retry delay |
| `watchFiles` | `true` | Watch files and branches for incremental updates |
| `allowForceRebuild` | `true` | Allow forced rebuilds (`index_codebase` with `force: true`, `/reindex`, `ocbi index --force`, evaluation `--reindex`). When `false`, every host refuses them with `FORCE_REBUILD_DISABLED`; incremental indexing is unaffected. The setting is re-read from the project, repository and global config for each forced request, and the stricter value wins over a config passed with `--config`. A global or repository `false` stays in force when a project `indexing` section omits the key; an explicit project value wins. Checkout role overrides cannot set it. A forced request fails if the project, repository or global config cannot be read. The CLI override is `ocbi index --force --allow-shared-rebuild` |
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

With automatic indexing enabled, file/Git watcher readiness requests one ordinary coordinated refresh. This catches edits made after the initial scan but before subscriptions became ready, including during background-leader promotion. Existing in-flight indexing coalesces the refresh; unchanged chunks reuse their embeddings. Watcher-only mode (`autoIndex: false`) does not request a startup refresh.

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

To keep a Codex server watching files while it is idle, pass `--mcp-idle-timeout 0`.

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
