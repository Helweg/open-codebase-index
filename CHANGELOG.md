# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- The local `ocbi-mcp` launcher can release idle engines for linked worktrees in selected folders. Connections stay open and the next request wakes the engine. The setting is opt-in because watching pauses while the engine sleeps.
- The local health monitor raises a `partial-index` alert when a refresh, even one that exits 0, leaves at least 100 files unindexed (configurable with `partialIndexFileCount`, 0 disables it) and its summary shows that files could not be read, as when a temporary checkout disappears during a refresh.

## [0.38.2-gd.16] - 2026-12-16

Fork release on top of 0.38.2-gd.15. Existing stores stay readable. No forced rebuild is needed.

### Fixed

- When the shared knowledge-base cache has no matching record, refreshing an unchanged file keeps the current branch's chunk IDs. This prevents a refresh or a newly seeded branch from picking up older versions stored at the same path for other branches. Previously added entries remain until the file is reprocessed.

## [0.38.2-gd.15] - 2026-12-16

Fork release on top of 0.38.2-gd.14. Existing stores stay readable. No forced rebuild is needed.

### Changed

- JavaScript and TypeScript refreshes compare the inputs used to resolve imports. Version bumps, dependency ranges, scripts, formatting and new directories with no config no longer invalidate the whole project. With a trusted dependency record, changes to aliases, workspace exports or module formats refresh affected callers, including callers using re-exports.
- An explicit index run adopts the new digest without reprocessing files when the legacy config still matches. If it has already changed, the first refresh conservatively re-resolves JavaScript and TypeScript files. The first change to workspace package resolution also refreshes files that lack package lookup records.

### Fixed

- On macOS, the optional local monitor now uses physical footprint to count compressed memory. It falls back to resident memory if the system measurement is unavailable. Delayed process listings no longer discard live workers, and the sustained memory timer starts at the first high reading.

## [0.38.2-gd.14] - 2026-12-16

Fork release on top of 0.38.2-gd.13. Existing stores need no migration or rebuild.

### Fixed

- After removing stale chunks, the indexer now counts only embeddings and chunks to decide whether to run automatic garbage collection. This avoids scanning every branch's catalog while holding the writer lock. The cleanup threshold and `index_status` output are unchanged.
- The optional local monitor gives the process listing more time under load. It logs failed notification attempts and retries while the problem persists. Alerts held back by the hourly limit get another chance when a slot opens.
- Conceptual searches now favor the hybrid result in a first-place tie with a name or path match when it also scores higher among the top keyword hits.

## [0.38.2-gd.13] - 2026-12-16

### Added

- Optional [local monitor](contrib/local-wrapper/monitor/README.md) for indexing delays, integrity failures and sustained resource use.

### Fixed

- **Removing symbols from a branch no longer slows down with the size of the store.** Every symbol that left a branch made SQLite read all of that branch's call-edge targets, so an index run that dropped a few hundred symbols from a large branch could spend minutes in the database, and emptying a branch after a failed seed took longer still. The cost now depends only on the removed symbols' own call edges. Existing stores are fixed the first time this release opens them for writing: one trigger is replaced, no rows are rewritten and no rebuild is needed. Earlier releases keep the replaced trigger when they open the same store.

## [0.38.2-gd.12] - 2026-12-15

Fork release on top of 0.38.2-gd.11. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Fixed

- **An interrupted save can no longer leave a store unreadable.** The vector index and its metadata were written in place, one after the other, so a save that stopped in between left a vectors file without its trailer next to metadata from the publication before it, and every later load failed. A save now writes both as a new immutable generation under `vectors.generations/`, checks and syncs it, and publishes it by renaming one pointer file, `vectors.pointer.json`. The previous generation stays until the next save. The rebuild that drops removed chunks, the clear, the recovery of an interrupted clear and the reset of a project store with a corrupt database publish the same way. A store saved by an earlier release loads unchanged and moves to generations on its next ordinary index run; no rebuild is needed after upgrading. See [Vector index files](docs/configuration.md#vector-index-files).
- A forced rebuild of a project-scope store now starts when the store's vector index is broken, instead of failing on the index it was asked to replace.
- Clearing an index publishes an empty vector index before anything of the cleared one is removed, so a clear that fails there leaves the store as it was.

### Added

- `ocbi repair [--allow-partial] [--json]` rebuilds a vector index that no longer loads from the embeddings stored in the database, without re-embedding. It leaves a readable store untouched, changes nothing when chunks have no stored embedding unless `--allow-partial` accepts that, and names the full rebuild when the embeddings belong to another model, in the form that can run: for the primary checkout of a shared store, with `--allow-shared-rebuild` when that checkout's policy asks for it, and as a manual restore for a global-scope store. When the database cannot be read, or an earlier clear of the store stopped before it finished, it changes nothing either and exits 1, and names the index run that finishes the clear only when that run can. With the database and the vector index both unreadable it names the full rebuild, not the database's schema upgrade.
- The post-checkout hook's once-a-day pass also checks that the store's vector index and metadata load. With `--stale-notify` a broken store gets a "Repair needed" notice whose Repair action runs `ocbi repair`; the hook never repairs or rebuilds. `OCBI_INTEGRITY_CHECK=0` turns the check off.

### Changed

- A broken vector index is reported at once and by name. A load checks sizes, the trailer and the metadata digest before it hashes the vectors file, and the verdict is recorded once per publication in `vectors.integrity.json`, so later calls and other processes answer from the record instead of reading the index again. A store that published a pointer and lost it is reported as broken too, not read as empty. `index_status` and the retrieval tools name the store, the broken file, the reason and the `ocbi repair` command instead of the generic "run index_codebase, then retry"; the MCP error keeps the code `INDEX_UNAVAILABLE` and is no longer marked retryable in this case. A retrieval call from any checkout returns the failure immediately instead of waiting up to `indexing.autoIndexWaitMs` for a publication that cannot come.
- `ocbi status` exits 2 when the store it reports on cannot be read (a broken vector index or metadata file, or an unreadable database). The text and JSON on stdout are unchanged, and a readable store still exits 0 whether or not it is indexed. Scripts that only parse the output are unaffected; scripts that test the exit code now see the failure.
- An ordinary index run stops with the same message when the vector index is broken, instead of failing later or writing over it.
- A vector publication whose pointer has a `version` this release does not read is left alone by every writer, including an index run that would otherwise finish an interrupted clear over it. The run stops and names the release to use.
- The post-checkout hook does not refresh a store while its current vector publication is recorded as broken: it logs one `== skipped` line per checkout with the repair command, and refreshes again once the publication changes. Busy stores are handled as before.

### Upgrade notes

- Processes still running an earlier release read only the old `vectors` and `vectors.meta.json`, which newer processes stop updating, so restart hosts after upgrading. To return to an earlier release, copy the current generation's two files to those names and remove `vectors.pointer.json` and the `vectors.generations` directory.

## [0.38.2-gd.11] - 2026-11-24

Fork release on top of 0.38.2-gd.10. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Changed

- The post-checkout hook's once-a-day pass now also reads the store's `compatibility` verdict, as `ocbi status` reports it, in-process without spawning the CLI. An incompatible store (embeddings from another provider, model or dimension count, or a store format a release changed) is the only reason for a full rebuild. With `--stale-notify` the hook sends "Rebuild needed: <repo>" with a Rebuild action that runs `ocbi-rebuild <checkout>` when it is on `PATH` (relative entries resolve against the checkout), else the manual `ocbi index --force` command in the message. The hook never rebuilds or prunes. `OCBI_COMPAT_CHECK=0` turns the check off; `OCBI_STALE_CHECK=0` now turns off only the stale count.
- The hook's notifier now runs as `<command> TITLE BODY [ACTION_LABEL ACTION_COMMAND]`, the contract of the local wrapper's `ocbi-notify.sh`; the stale-catalog notice carries a Prune action instead of a trailing `Run:` command. A notifier that takes only a title and a body (bare `notify-send`) needs a wrapper. A notifier that fails to start is logged.
- Each daily check keeps its own day under a repository-wide claim, so workers of checkouts finishing together notify once when the git directory is used from one machine; workers on several machines sharing a git directory can send duplicate notices. A recorded incompatible verdict keeps the stale count off for the rest of that day. The pass is skipped after a refresh that found the store busy (a running rebuild, say), and a check that could not run is retried after the next checkout without repeating the other.
- The local wrapper's scheduled check (`ocbi-schedule`, `ocbi-check.sh`) is now documented as optional: the hook covers both checks after checkouts.

## [0.38.2-gd.10] - 2026-11-24

Fork release on top of 0.38.2-gd.9. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Added

- **Local wrapper rebuild and notifications on Linux**: `contrib/local-wrapper` gains a daily check (`ocbi-check.sh`) that notifies when a store needs a full rebuild after an embedding provider or model change, or when `ocbi prune` would remove 15 or more catalogs, with a Rebuild or Prune action; it never rebuilds or prunes by itself. `ocbi-schedule install|uninstall|status` loads, removes and reports the jobs: launchd agents on macOS, systemd user units (`ocbi-rebuild.service`, `ocbi-check.service`, `ocbi-check.timer`) on Linux, where `ocbi-rebuild` now starts the rebuild through its unit. `ocbi-notify.sh` uses `notify-send` on Linux, with an action button where the notification server supports actions and `notify-send` has `--action` (libnotify 0.7.10 or later); otherwise the command ends the notification's text, and where there is no desktop session the notification and its command are printed.

## [0.38.2-gd.9] - 2026-11-24

Fork release on top of 0.38.2-gd.8. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Changed

- **Claude Code and Codex plugins launch the installed fork release**: `.claude-plugin/plugin.json` and `.mcp.json` run a POSIX `sh` launcher that starts the `ocbi-mcp` on `PATH` (a new bin for `dist/cli.js` that only releases with plugin version checks declare, so older releases and the registry package fall through) (install it with `npm install -g <release tarball>` or the local wrapper's new `mcp` piece) and falls back to `npx -y --package <release tarball> open-codebase-index-mcp`, where the tarball is this repository's GitHub release asset for the plugin's own version, instead of the npm registry package. On Windows the launcher stops with directions (or fails to spawn without `sh`); register the server directly there. `npm run sync:plugin-manifests`, run by `npm version`, writes the URL and version into every plugin and marketplace manifest and into the terminal rebuild command of `/index` and `/status`; the release workflow and the tests refuse stale manifests, and `npm run smoke:package` starts both hosts' servers through the launcher from the packed tarball, once through `npx` and once from the installed binary, and completes the MCP handshake.
- **Marketplace**: The repository is a Claude Code and Codex marketplace named `open-codebase-index` (`/plugin marketplace add filip-gooddata/open-codebase-index`, `codex plugin marketplace add filip-gooddata/open-codebase-index`), listing `codebase-index`.
- **Claude Code plugin contents**: The plugin lists the `index`, `status`, `search`, `find`, `peek`, `definition`, `call-graph` and `pr-impact` commands; `reindex` and the OpenCode-only `visualize` are no longer offered to Claude Code. When a forced rebuild is refused (`FORCE_REBUILD_DISABLED`) or the checkout is secondary, `/index` and `/status` give the terminal rebuild with this release's `ocbi` against the primary checkout instead of retrying. The Codex plugin server sets `startup_timeout_sec = 300` and `tool_timeout_sec = 420`. The Codex SessionStart hook moved to `.codex-plugin/hooks.json`, because Claude Code also loads a root `hooks/hooks.json`; Claude Code gets its routing guidance from the server's MCP instructions only.

### Added

- **Plugin version skew warning**: The plugins pass their version in `OCBI_PLUGIN_VERSION`; the server records it next to the host's global config (`codebase-index-plugin-launch.<host>.json`), and `index_status` and `ocbi status` print a `Warning: Version skew: ...` line with the install command when the installed package's version differs. Status JSON gains `versionWarning` in that case.
- **Local wrapper `mcp` piece**: `install.sh` places `ocbi-mcp` in the bin dir, running `$OCBI_HOME/pkg` with the chosen Node.js, so the plugins start the pinned package without `npx`; it is placed only in front of a package that reports plugin version skew.

### Fixed

- **`ocbi hooks` in a common dir without a working tree**: `ocbi hooks install|status --repo <path>` no longer fails with "must be run in a work tree" when `<path>` is a non-bare git dir whose checkouts are all linked worktrees and `core.hooksPath` is set; the hook is installed in its config without a checkout.

### Removed

- **Local wrapper plugin**: `contrib/local-wrapper/claude-plugin` and the `plugin` piece of `install.sh` (with `--marketplace-dir`) are gone; install the repository's marketplace instead.

## [0.38.2-gd.8] - 2026-11-23

Fork release on top of 0.38.2-gd.7. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Added

- **Post-checkout hook in the package**: `ocbi hook post-checkout` refreshes a checkout's index in a detached, low-priority `ocbi index` after a branch checkout or a new worktree, in repositories with a repository config. It skips file checkouts, rebases and `OCBI_PREWARM=0`, never forces, runs one refresh per checkout with at most one queued follow-up, and logs under `<git common dir>/codebase-index/logs/post-checkout/`. Lock names hash the checkout's real path, so worktrees with the same directory name no longer collide, and the refresh no longer inherits git's `GIT_DIR`-style variables. A daily stale-catalog count replaces the shell hook's check, with an optional `--stale-notify` command. macOS and Linux; Windows reports it as unsupported.
- **`ocbi hooks install|uninstall|status [--repo]`**: Registers the hook as `hook.ocbi-post-checkout.*` in the local git config where git has config-based hooks, else as a managed `post-checkout` script that chains to an existing hook and restores it on uninstall. Works for normal and bare clones, is idempotent, and `status` says whether the installed command still runs this package.

### Removed

- **Local wrapper hook piece**: `contrib/local-wrapper/hook/ocbi-post-checkout.sh` and its tests. `install.sh` rejects `--pieces hook` and prints the `ocbi hooks install` command instead. `docs/local-wrapper.md` describes replacing the shell hook's `hook.ocbi-prewarm` registration.

## [0.38.2-gd.7] - 2026-11-23

Fork release on top of 0.38.2-gd.6. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Added

- **Repository config and shared store**: A repository can carry a host-neutral config at `<git common dir>/codebase-index/config.json`. When it exists, every checkout of the repository (main worktree, linked worktrees, bare-base layouts) uses one store in every host mode, `storage.indexPath` or by default `<common dir>/codebase-index/index`, and the file's settings merge between the global config and the checkout's own project config. Checkouts get a primary or secondary role (`checkouts.primary.path`, else the main worktree of a normal clone) with per-role `watchFiles` and `autoIndexOnStartup`; only the primary can force-clear the store. An invalid file is a config error. Secondary checkouts refuse force rebuilds and clears before taking the writer lease, and report an unreadable or corrupted shared keyword index or database with a pointer to the primary instead of resetting it. An ordinary index run on a secondary still finishes a clear that the primary started and was interrupted, which resets the shared store's index files. `ocbi prune --apply` from a secondary still removes stale branch catalogs and their sidecar files from the shared store. A file that exists but cannot be read (permission error, directory, dangling symbolic link) is also a config error. `index_status` in every host (including Pi and omp) and `ocbi status` show the store, its source, the role and its reason, and routing warnings; a global-scope store shows as `(global scope)` with no role. The evaluation CLI uses the merged settings when `--config` is absent and refuses project-scope `--reindex` in a checkout with a repository config. Without the file, store paths and config inheritance are unchanged.
- **`indexing.autoIndexOnStartup`** (default `true`): Set to `false` to skip the automatic index run when a server starts; retrieval-triggered refresh and watchers still run, and the file watcher skips its catch-up index when it becomes ready.
- **`ocbi unlock`**: Shows the index lock, a recovery in progress inside it, and blocking recovery markers with their raw contents, and clears them when the owner has exited. It never clears a lock whose owner is running on this machine. An owner on another machine, an unreadable record, or a lock under 15 minutes old needs `--force`. A cleared lock directory with a readable record leaves a recovery marker for the next run; a legacy single-file lock is cleared without one; the command says when a record was unreadable and nothing can be recovered. `INDEX_BUSY` for an unverifiable, legacy or stuck lock now names this command instead of asking for the lock to be removed by hand.

### Changed

- **`indexing.allowForceRebuild` with a repository config**: The repository config file can set it, and each forced request re-reads that file along with the global and project configs, so a `false` written after the server started still refuses the request with `FORCE_REBUILD_DISABLED`; a repository config that cannot be read fails the request with a `Cannot confirm indexing.allowForceRebuild` error. A repository `false` stays in force when a project `indexing` section omits the key, an explicit project value wins, and checkout role overrides cannot set it. Evaluation `--reindex`, which clears the index root, now fails with an error starting `FORCE_REBUILD_DISABLED:` when the setting is `false` in the merged config on disk (checked before the evaluation copies a `--config` file into the checkout) or in the config the evaluation runs with. When the setting on disk allows rebuilds, a project-scope evaluation in a checkout with a repository config is refused for using the shared store before the evaluation's own config is checked, so it reports that refusal instead of `FORCE_REBUILD_DISABLED`.
- **Local wrapper relies on the repository config**: `contrib/local-wrapper` uses `<git common dir>/codebase-index/config.json` instead of its own routing. The `ocbi-mcp.sh` launcher, `projects.conf`, `profiles.conf`, and the `--link-only` and `--cbi` modes are removed. The Claude Code plugin starts `dist/cli.js --host claude` directly, and Codex is registered with `--host codex`.
- **`ocbi-rebuild` takes any checkout**: It takes a checkout of the repository instead of a project name, forces only in a checkout the package reports as primary, and checks the route before every attempt.
- **Post-checkout hook checks the store**: It indexes only where the package reports the repository's store, and runs the daily stale-catalog check through `ocbi prune --json`.
- **Local wrapper installer**: `install.sh` installs the package first, refuses packages without repository-config support, takes `--node`, and removes the plugin's old session-hint hook. `docs/local-wrapper.md` describes the migration from `projects.conf` and when the old `.claude` links can be removed.

### Fixed

- **Stale lock recovery after a hostname change**: New locks record a hashed machine id (Linux machine-id plus PID namespace, macOS platform UUID, Windows MachineGuid), so a lock left by a dead process is recovered after any rename, and two machines that share a hostname are no longer mistaken for one. A lock without a machine id is recovered when it names one of the machine's current names (the OS hostname, a different spelling, or on macOS the configured HostName or the Bonjour LocalHostName, with or without `.local`) and the index sits on storage known to be local; on any storage not known to be local it now waits for `ocbi unlock`. Older readers ignore the new field and still see such locks as held.

## [0.38.2-gd.6] - 2026-11-20

Fork release on top of 0.38.2-gd.5. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Added

- **`indexing.allowForceRebuild`**: When `false`, forced rebuilds are refused before any lock is taken, for MCP `index_codebase` with `force: true`, the OpenCode, Pi and omp `index_codebase` tools, the `/reindex` command and `ocbi index --force`. The setting is re-read from config on disk for each forced request, and a global `false` survives a project `indexing` section that omits the key. Tools return `FORCE_REBUILD_DISABLED` with the CLI command for the same host and project; MCP reports it as an error result with that code. `ocbi index --force --allow-shared-rebuild` is the explicit operator override; there is no override from tools. Defaults to `true`, which keeps current behaviour.

### Changed

- **Rust sources pass `cargo fmt --check` and `cargo clippy -- -D warnings`**, so the upstream `CI` workflow's lint steps pass on the fork. No behaviour change.

- **`index_status` for Claude Code**: With `--host claude`, `index_status` returns only text content, with the MCP diagnostics (active and latest interrupted operations) appended as text. Claude Code shows `structuredContent` instead of the text when both are present, which hid the formatted status. The switch keys on `--host claude`, so another client started with that host gets the same text-only result. Other hosts still receive the structured status with `mcpDiagnostics`.
- **Local wrapper uses the native force refusal**: The example store config in `contrib/local-wrapper/` sets `indexing.allowForceRebuild: false`, and `ocbi-rebuild` runs `ocbi index --force --allow-shared-rebuild`. A checkout of a listed project that cannot be linked to its shared store (including a store config without the key set to `false`) no longer falls back to the global config: the launcher starts neither the server nor the CLI there and logs `refusing to start:` with the reason, as it does when the installed package predates the setting; `docs/local-wrapper.md` lists the upgrade steps.

### Removed

- **Local wrapper force guard and status hook**: `contrib/local-wrapper/launcher/mcp-force-guard.mjs`, the launcher's `--guard-force` and `--status-output` modes, and the Claude plugin's PreToolUse and PostToolUse hooks that called them. `indexing.allowForceRebuild` and the text-only Claude `index_status` replace them; the `Routing:` line the status hook added is gone, and link failures stay in the MCP log. The plugin keeps its SessionStart hint.

### Documentation

- How to rebuild a shared index deliberately after an embedding-model change, Codex `tool_timeout_sec` versus `indexing.autoIndexWaitMs`, and `--mcp-idle-timeout 0` for a Codex server that should keep watching files.

## [0.38.2-gd.5] - 2026-11-19

Fork release on top of 0.38.2-gd.4. Not published to npm; the GitHub release ships native binaries for linux-x64-gnu (glibc 2.35 or newer) and darwin-arm64, built by GitHub Actions.

### Added

- **Local launcher wrapper (`contrib/local-wrapper/`)**: An optional, self-contained bundle for running one shared index per project across many worktrees and hosts: an MCP launcher (`ocbi-mcp.sh`) that resolves the project store and profile, a guard that blocks forced `index_codebase` calls, a post-checkout prewarm hook, a local Claude plugin, a rebuild job and a notifier. `install.sh` installs pieces one at a time (`--pieces`, `--dry-run`, path overrides) and only prints host and hook registration. The launcher, guard, hook and installer run on macOS and Linux; the rebuild job (launchd) and the notifier (Swift) are macOS-only for now, with Linux support planned. See `docs/local-wrapper.md`.
- **Fork release workflow (`fork-release.yml`)**: On a `v*-gd.*` tag push, builds the native module for linux-x64-gnu and darwin-arm64, packs the tarball with both binaries, installs it on Ubuntu 22.04 and macOS, loads the native module and runs `ocbi index --dry-run` on a small fixture to check native parsing and chunking, then creates the GitHub release with the tarball, the `.node` files and `SHA256SUMS`. It never publishes to npm and never modifies an existing release. Manual dispatch is a dry run that uploads a workflow artifact.
- **Linux CI (`fork-ci.yml`)**: Runs build, typecheck, lint, the Vitest suite and `cargo test --release` on ubuntu-latest, plus the wrapper's own test runner.

### Changed

- **`build.yml` publish job skips on forks**, so a release created on a fork cannot attempt an npm publish.

## [0.38.2-gd.4] - 2026-11-19

Fork release of filip-gooddata/open-codebase-index on top of 0.38.2-gd.3. Not published to npm; the GitHub release ships a darwin-arm64 native binary only.

### Added

- **`ocbi prune`**: Removes branch catalogs that no checked-out worktree uses, without a forced rebuild. A catalog is stale when its key is neither the branch of a worktree of the project's repository nor the seven-character SHA of a detached worktree HEAD. The command is a dry run that lists each stale catalog with its per-table rows; `--apply` removes their `branch_chunks`, `branch_symbols`, `branch_call_edges` and `branch_call_edges_stale` rows, their metadata keys and their `file-hashes.*`, `file-dependencies.*` and `failed-batches.*` sidecars (with temp files an interrupted publish of them left) under the index lock, then runs the orphan collections once. Catalogs that remain only in the call-edge tables are listed too. Explicit catalog keys narrow the set; when one is the catalog of a checked-out worktree (or, in a global index, of another project) the command removes nothing and exits 1. The deletes commit only if a fresh worktree read after them still finds every catalog unused; otherwise they roll back. Worktrees are named the way the indexer names its own checkout, Git runs without inherited `GIT_DIR`-style overrides, the `default` catalog (what a project root without its own `.git` indexes into) is always kept, and apply refuses to run while another interrupted writer's recovery is pending; an interrupted prune resumes on the next apply.

### Changed

- **Faster branch listing**: Listing a store's branch catalogs (used by `status` and by retrieval readiness checks) walks the `branch` index of `branch_chunks` and `branch_symbols` with a recursive skip-scan instead of a `UNION` over every row. On a 350-catalog store `status` drops from minutes to a few seconds; the branch list is unchanged.
- **Faster orphan collection**: The orphan symbol, chunk and call-edge collections use `NOT EXISTS` with explicit guards that keep the old `NOT IN` NULL behavior.
- **Scoped branch call-edge cleanup**: Deleting a call edge or a branch's symbol queues the affected `branch_call_edges` rows in `branch_call_edges_pending_gc` through `AFTER DELETE` triggers (which also capture deletes by older writers); orphan collection drains only the queued rows instead of checking every branch twice per refresh. Health checks and auto-GC still run the all-branch sweep as a repair. The first writable open by this version installs the queue and defers a one-time all-branch sweep to the next drain.
- **Incremental catalog replacement**: Refreshing a branch catalog applies the difference between the stored and new memberships inside the write transaction instead of clearing and re-adding the whole branch.

## [0.38.2-gd.3] - 2026-11-12

Fork release of filip-gooddata/open-codebase-index on top of 0.38.2-gd.2. Not published to npm; the GitHub release ships a darwin-arm64 native binary only.

### Changed

- **Longer retrieval waits**: `indexing.autoIndexWaitMs` now accepts up to 600000 ms (10 minutes); the cap was 60000. The default stays 10000. A session that follows another session's background index refresh can now wait for it to publish instead of failing after a minute.
- **Progress while following a refresh**: An MCP retrieval call that waits for another session to publish an index now sends progress notifications when the request carries a progress token, so clients that reset their request timeout on progress keep the call open.

## [0.38.2-gd.2] - 2026-11-12

Fork release of filip-gooddata/open-codebase-index on top of 0.38.2-gd.1. Not published to npm; the GitHub release ships a darwin-arm64 native binary only.

### Fixed

- **Keyword tokenizer upgrade on new branches**: When a store's keyword index still holds pre-versioning tokens, the first index of a new branch now retokenizes every legacy chunk it adopts, including knowledge-base chunks shared with other branches, and knowledge-base reuse skips files whose chunks still carry legacy tokens. Previously the run left those chunks on the old tokenizer, freshness reported `keyword-index-outdated`, and the next run reparsed the whole branch.
- **Plugin manifest versions**: The Claude plugin, Claude marketplace, and Codex plugin manifests now carry the package version. 0.38.2-gd.1 left them at 0.38.2.

## [0.38.2-gd.1] - 2026-11-12

Fork release of filip-gooddata/open-codebase-index on top of upstream 0.38.2 plus upstream `main` at e3f4899. Not published to npm; the GitHub release ships a darwin-arm64 native binary only.

### Added

- **Explicit source freshness**: Add opt-in `index_status({ checkFreshness: true })` and `ocbi status --check-freshness --json` across supported hosts. Keep stored catalog readiness, source freshness, and coordinator state distinct; expose shared structured status without refreshing indexes.
- **Source-linked pre-edit tests**: Add opt-in `includeTests` to `codebase_edit_context`, reusing current-source JS/TS discovery for direct target and one-hop caller references. Return complete budgeted citations and selected-only structured evidence across hosts, distinguish discovery caps from response omissions, and preserve explicit non-coverage labels.
- **Working-tree impact**: Add `pr_impact({ workingTree: true })` and `ocbi impact --working-tree [--json]` for current indexed staged, unstaged, and untracked file-level graph evidence. Require explicit incremental refresh for stale bytes, preserve local Git/index state, disclose path/provenance/consistency limits, and report UNKNOWN for deleted, unindexed, symbol-free, or capped coverage.

### Changed

- **Knowledge-base reuse across branches**: Indexing a new branch no longer re-parses, re-extracts calls for, or re-catalogs unchanged knowledge-base files. A shared `knowledge-base-files.json` next to the index records each knowledge-base root whose content, indexing fingerprint, and call edges stay inside the root; a root is reused only as a whole and only while its chunks, symbols, and vectors still exist. Changed, failed, or project-dependent roots are reprocessed as before; JavaScript and TypeScript knowledge-base files are also reprocessed when a project `tsconfig.json`, `jsconfig.json`, or workspace manifest appears or changes, but not when project sources are added in new directories. Existing indexes need no migration.
- **Unified codebase explorer**: Replace separate architecture/network/symbol views with a categorized module directory and one module → exact file → symbol drill-down. Stable caller → focus → callee layouts use paged neighbors, direct navigation, and inspectable original callsites, including self-calls. Refine typography, category cards, snapshot totals, metadata density, and evidence panels; show module-anchored display paths while preserving original locations and add sticky narrow-layout section jumps. Keep whole-snapshot Changes, Hotspots, and Cycles in Analyze without losing exploration state. Preserve offline HTML, public export/tool arguments, safe snapshot data, search/history, responsive dialogs, and dark/light themes; remove draggable-network layout code.
- **Faster new-branch indexing**: Seed a never-indexed branch's chunk and symbol catalog, file-hash cache, module dependency graph, and version metadata from the nearest complete, current, unnamespaced indexed branch (by commit distance), then reprocess only files that differ plus the importers whose resolution they affect. Fall back to a full build for global scope, prepared or SCIP-namespaced catalogs, structural mode, stale versions, pending embedding batches, an ancestor without a call-edge record, or a failed copy. `index` stats report `seededFrom` or `seedFallbackReason`, `reprocessedFiles`, and `callExtractionFiles`.
- **Dependency-scoped call-graph refresh**: A JavaScript-family or Python change now reprocesses only files whose recorded local imports, re-exports, or module probes resolve through the changed, added, deleted, or renamed path, or whose CommonJS eligibility depends on a nearest `package.json` format that has since changed, instead of every file in that language family. Project-scope runs without SCIP record these dependencies in a per-branch `file-dependencies.json`; a missing or mismatched record, scoped runs, and SCIP keep the previous family-wide rule. Go keeps its per-directory rule.
- **Branch-safe call-edge reuse**: Call-edge rows are shared by every branch with an identical caller file, so indexing one branch can repoint another branch's edges. `file-dependencies.json` (now version 3; a branch with an older or missing record re-resolves every file that owns call edges once, and falls back to the family-wide rule for changes) also records per-file fingerprints of the branch's resolved edges after each complete run, and the next run, including a seeded first run, re-resolves any file whose shared rows no longer match. Each branch now keeps its own resolved targets in a `branch_call_edges` table, so indexing one branch no longer changes the call graph, path, PR-impact, or community results of another. A branch without its own target for an edge (edges written by 0.34.0 or earlier) reads the shared target only while that symbol is a member of the branch. The table is added in place on first open by a writer, without re-parsing or re-embedding and without changing the schema version, so 0.34.0 processes can still open and read the store. Edges written by 0.34.0 or earlier are re-resolved by the next run on the branch. Mixed-version use is safe: when a 0.34.0 process rewrites a shared edge's target, every branch that contains the caller keeps reading its previous target instead of the new one, and the next index on each such branch re-resolves the affected caller files without re-embedding them. Behaviour change: an edge whose only matching target lives on another branch now reads as unresolved on the current branch, and path lookups resolve by unique name within the branch. The store keeps schema version 8; the overlay table, its trigger, and migration marker 3 are added in place.
- **Cached call-extraction queries and parsers**: Native `extractCalls` compiles each language's tree-sitter call query once per process and keeps one parser per thread, instead of rebuilding both for every file. Extracted calls are unchanged.
- **Node.js runtime floor and Chokidar 6**: Raise both package identities' minimum from Node.js 22.13.0 to 22.22.0 to satisfy Chokidar 6's declared engine requirement. Existing platform, binary, and host contracts remain unchanged.

- **Complete history sync scheduling**: Reconcile up to four entities concurrently through one sync-local request budget of four active calls and eight starts per rolling second, without skipping historical edits, deletions, or conditional page validation. Drain real requests before publication, cancellation settlement, or cleanup; retain resumable checkpoints on transient failures and let late access denials take precedence.
- **Compatible dependency updates**: Update ignore to 7.0.13, NAPI CLI to 3.10.9, ESLint to 10.13.0, Rollup to 4.65.0, and typescript-eslint to 8.72.0; retain OpenCode SDK/plugin 1.3.13 together and the published Node.js 22.22.0 minimum.

### Fixed

- **Faster index refresh on large stores**: Index compatibility checks, reader refreshes, and structural keyword loading now probe SQLite for row presence instead of counting every index table, removing a full-table scan that cost seconds per refresh on multi-gigabyte indexes. `index_status` and health checks still report the same counts.
- **Identifier-word retrieval**: Match natural-language terms inside camelCase, PascalCase, and acronym-bearing identifiers in BM25, and preserve word boundaries in lexical definition fallback without colliding with lowercased cache entries. Keep whole-identifier queries distinct from searches for shared identifier words.
- **Keyword cache upgrades**: Keep older keyword snapshots readable and expose `keyword-index-outdated` through explicit freshness checks. Ordinary indexing refreshes affected active-branch tokenization without regenerating unchanged embeddings; structural caches rebuild from persisted source. Track partially refreshed branch chunks across snapshot reloads. Reject unsupported newer keyword formats without deleting their snapshots or resetting catalog/vector data, including reused structural writers. Validate persisted versions without replacing unsaved keyword state needed after a failed publication.
- **Hybrid keyword readability**: Keep semantic retrieval available when only optional keyword reads degrade, but expose `keyword-index-unreadable` rather than claiming the index is current. Prevent ordinary coordinated indexing from skipping validation of an unsupported newer keyword format as healthy/current; retain source-freshness and blocking-read safeguards.
- **Code-request source preference**: Prefer implementation paths when a search explicitly asks for code, while preserving explicit test, documentation, and configuration intent.
- **Initial module-config watching**: Register startup-discovered local module configuration dependencies as explicit Chokidar targets, preserving transitive alias-graph updates when an initial recursive directory notification is omitted, including when an explicit host configuration path is supplied.
- **MCP shutdown persistence**: Treat late completion of an already-interrupted operation as a no-op. Prevent cancelled startup diagnostics from scheduling writes after ordered shutdown has drained, including recreation of removed runtime storage.
- **Startup watcher catch-up**: Request one ordinary coordinated refresh after file/Git subscriptions become ready when automatic indexing is enabled. Recover edits made during initial watcher startup or background-leader promotion without changing watcher-only startup or queuing work after stop.
- **Consumer-visible evidence correctness**: Count only retained source and graph rows in pre-edit details, close truncated source fences at whole lines, and reserve outer-heading/final-truncation overhead before source fitting. Credit source only when its complete fitted block survives final composition. Allow structural-mode architecture maps to read branch files from SQLite without a vector store. Add native-backed citation, Unicode/CRLF, scope, and token-budget acceptance.
- **Conceptual source overlap**: Preserve the longest uncovered source interval from overlapping same-file retrieval hits, slice aligned source bodies to emitted lines, and omit declaration columns on fragments. Exclude terminal LF delimiters from expanded source coordinates so citations do not claim a phantom trailing source line. Keep definition lookup ranges and PDF page evidence unchanged.
- **Pre-edit source identity and cancellation**: Resolve canonical native symbol IDs before fitting target source, including large fragmented declarations, instead of accepting ranked body slices, suffix paths, or enclosing declarations. Cap source blocks at 512 tokens, withhold missing source, preserve default host roots, and share the exact lookup with evaluation. Keep selection-hook test references metadata-only and honor cancellation after empty lookups.
- **Working-tree snapshot integrity**: Detect concurrent database publication even when source hashes and catalog counts are unchanged. Reject lossy UTF-8 Git paths and retain only project-local endpoints for cross-boundary renames.

- **Concurrent branch materialization**: Use invocation-unique worktree registration names and a common-Git-directory lease around registration/deregistration, preventing overlapping calls from reading or recycling partially initialized peer metadata. Keep fetches and indexing callbacks concurrent, preserve cancellation cleanup and fail-closed retention, and cover peer preservation plus real multiprocess overlap.
- **Directory watcher permission recovery**: Recover readable, policy-selected directory and project-root registrations rejected with `EPERM` or `EACCES`, including empty directories that later gain source files. Reuse the one-shot polling cutover and catch-up reconciliation without broadening ignored, excluded, restricted, protected-index, unreadable, or external-configuration scope. Exercise actual Chokidar 6 directory resources in the watcher/Indexer acceptance checks.
- **Visualizer cyclic groups and graph scale**: Detect module and symbol strongly connected components iteratively, including direct recursion and loops longer than five symbols. Preserve distinct symbol IDs and page search, hotspot, relationship, and cyclic-group lists instead of silently capping results.

## [0.38.2] - 2026-10-26

### Fixed

- **Watcher failure capture visibility**: Preserve failure-only capture expectations independently of snapshot writes and report retained, retention-failed, expected-missing, and unavailable-status diagnostics in CI summaries and a separate status artifact without replacing the original test failure or requiring captures for unrelated failures. Unavailable status storage does not imply a missing capture.
- **Unavailable PR diffs in history sync**: Preserve structured GitHub REST error codes without exposing private error bodies. Only PR-files HTTP `422`/`not_available` responses retain the PR and discussions with an empty, explicitly incomplete file list and allow sync to continue, including PRs reporting zero changed files and commits. Other API failures, cancellation, and atomic publication behavior are unchanged.

## [0.38.1] - 2026-10-24

### Added

- **Enterprise history and omp CLI alias**: Support private history selectors `[HOST/]OWNER/REPO` for GitHub Enterprise DNS hosts while preserving bare and explicit `github.com` compatibility, isolating source/cache/staging/citation/permission identity by server, and using existing `gh` authentication with selected-server REST/GraphQL access. Accept CLI `--host omp` as an alias for canonical Pi mode with the same existing `.codebase-index` configuration/storage and no new programmatic `HostMode`.

### Fixed

- **Legacy history staging compatibility**: Resume valid GitHub.com projected v2 staging under its lease after fresh repository, principal, and initial-window proof; Enterprise sources never adopt legacy hostless staging.
- **Cancellation retirement regression setup**: Keep an existing handler active while checking 130 submitted cancellations, preserving the same-generation, capacity, no-response, and sleep/resume assertions and original timeouts. This repairs the test precondition without changing production behavior or attributing the earlier untraced PID failure.
- **Selected-source watcher registration recovery**: Reuse Chokidar's one-shot polling recovery when Node rejects a `watch` registration with `EPERM` or `EACCES` for an identified, readable, selected source file under traversable project ancestors. Keep default polling off and preserve unreadable, excluded, restricted, configuration-only, and unidentified-target handling. Retain early backend-error/readiness anchors and phase counts in failure-only contributor captures. This repairs a controlled, demonstrated false-ready path; it does not attribute an earlier watcher failure whose registration evidence was unavailable.
- **Dependency security and standalone types**: Resolve patched body-parser and fast-uri runtime dependencies and the Pi development host's Undici dependency. Keep the existing bundled OpenCode helper and safe direct Zod, raise its declared floor to `^4.6.7`, and move the exact OpenCode plugin build dependency out of production installs. Retain only original declarations for its existing schema type ABI, plus the safe client SDK as a shared type dependency; no legacy schema runtime is shipped. Check standalone ESM/CommonJS consumers separately from unmodified SDK type interoperability. The published Node.js minimum remains `22.13.0`.

## [0.38.0] - 2026-10-22

### Added

- **Private GitHub repository history**: Add manually synchronized, project-opt-in local issue and pull-request history with cited local search, status, and explicit cache clearing across supported tool hosts and CLI surfaces.

### Changed

- **History retrieval contract**: Rank entity metadata once and return one selected passage per issue/PR, prioritize direct identifiers/permalinks and primary descriptions, support short technical terms, and select whole-token source excerpt windows. Older lexical snapshots rebuild locally before search; unknown review edit times are nullable with explicit timestamp provenance.
- **History conditional reconciliation**: Revalidate every required REST page with published ETags where available, reusing minimal source-bound representations for `304` responses—including `gh api`'s nonzero exit status—without skipping deletion/tail reconciliation or fresh capability checks. Reuse unchanged serialized BM25 state; keep projected checkpoints instead of raw foreign issue bodies.

- **Inert override cleanup** (Refs #379): Remove the obsolete tsup 8.x scoped esbuild override after equal fresh resolutions with and without it. tsup 9 already declares patched esbuild `^0.28.2`; the checked-in lockfile, retained security floors, bundler version, and published Node.js `22.13.0` minimum are unchanged. This is configuration cleanup, not new security remediation.

### Fixed

- **IP-address security floor**: Raise the qualified ip-address override floor to 10.7.4 and resolve 10.7.4, addressing the IPv6 zone-identifier quadratic-time parsing vulnerability in [GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5) (CVE-2026-111997). The SDK and parent dependency ranges, other locked package versions, and published Node.js minimum are unchanged.
- **History cancellation and private cleanup**: Honor host cancellation through local indexing/snapshot preparation before atomic publication, preserve published bytes and resumable staging on observed precommit cancellation, retire already-committed stage leftovers, and reclaim orphan preparations under the history lease. Known denials override cancellation and purge projected cache data as well as searchable/staged content.
- **History initial-window provenance**: Preserve explicit initial CLI overrides across later unchanged configuration and staged-only cancelled retries. Changed/removed or ambiguous legacy bounds now receive clear-first feedback rather than silent scope drift or deletion.

- **MCP root help**: Both `open-codebase-index-mcp` and `opencode-codebase-index-mcp` now print useful root usage to stdout and exit successfully for `--help` and `-h`, before loading project configuration or starting the MCP worker, providers, indexing, or watchers. Subcommand routing and no-argument stdio MCP startup are unchanged.

## [0.37.2] - 2026-10-21

### Fixed

- **Published TypeScript declarations**: Generate the root plugin's declarations from `src/index.ts` and route ESM and CommonJS consumers to their respective `.d.ts` and `.d.cts` contracts, preserving the actual `id`, `setup`, and v1 `server` types. Previous packages declared a root type file without shipping it.
- **Zero-directory globstar selection**: Match whole `**/` directory segments at any position against zero or more directories. Conventional includes such as `src/**/*.ts` now select direct source files as well as nested files, with the same exclusion precedence and path boundaries.
- **Hono security floor**: Raise the qualified Hono override floor to 4.13.11 and resolve 4.13.13, addressing the `serveStatic` double-decoding middleware bypass in [GHSA-5r4p-p66f-jhc7](https://github.com/advisories/GHSA-5r4p-p66f-jhc7) (CVE-2026-111757). The SDK and peer dependency ranges, other dependency versions, and published Node.js minimum are unchanged.

### Changed

- **Packed release acceptance**: Compile isolated ESM and CommonJS consumers of both package identities with strict TypeScript 5.9.3 and complete declaration checking, alongside the packed runtime and CLI checks. Validate both identities before publication and publish only those retained, SHA512-checked tarball bytes, without restaging unchecked packages.

## [0.37.1] - 2026-10-20

### Added

- **Watcher failure diagnostics for contributors** (#451): Retain bounded, test-owned observations and private fixture snapshots only when the default-root-build watcher rejection scenarios fail, with failure-only CI artifact pickup. Production watcher behavior, consumer assertions, and test deadlines are unchanged; unavailable internal observations are explicitly marked missing.

### Changed

- **Runtime dependencies** (#446, #449): Update the internal queue from `p-queue` 9.3.3 to 10.0.0 and locked Zod from 4.6.5 to 4.6.7. The published Node.js minimum remains 22.13. Custom-provider `requestIntervalMs` values above 2,147,483,647 ms are now rejected by the queue instead of overflowing Node's timer delay.
- **Development toolchain** (#447, #448, #449): Update tsup from 8.5.1 to 9.0.0, the Pi development host to 1.3.0, Vitest and coverage tooling to 5.0.5, and typescript-eslint to 8.71.2. Development requires Node.js 22.19 or newer within 22.x, 24.11 or newer within 24.x, or 26 or newer; this does not raise the published runtime floor.
- **Linked citation regression coverage** (#453): Assert selected caller-test citation paths and source ranges alongside the existing linkage expectations without changing production test-discovery behavior.

### Fixed

- **Fresh-checkout builds**: Build the native module before TypeScript's built-CLI smoke so `npm ci` followed by `npm run build` works without a pre-existing native binding. Keep the actual CLI smoke enabled.
- **Large BM25 index saves** (#452, #454): Stream borrowed native index data directly to a lease-owned temporary file instead of cloning the index and transferring complete JSON through a JavaScript string. Preserve the existing JSON format, atomic rename and cleanup, and structural generation ordering; report buffered-write failures before publication. The native `save(destination)` option is a backward-compatible API addition supporting this fix.
- **Pi real-host prompt tests** (#448): Use Pi 1.3's user-trigger/options runner API, retaining sibling section/append preservation and intentional override assertions in both extension orders. The optional Pi peer contract, production extension, legacy string-return fallback, and omp behavior are unchanged.

## [0.37.0] - 2026-10-16

### Added

- **Caller-aware test discovery**: Route symbol-focused natural-language test requests containing one exact identifier through bounded, current-source-verified target/caller references in active-branch indexed JavaScript/TypeScript tests, using provider-free indexed lexical navigation before source-verification caps. Select direct target references before separately labeled related caller tests; neither label claims invariant coverage. Use native lexical module ownership, exact call/declaration identity and opt-in callback-body positions to reject real shadows, unsupported member and outside-test calls, with conservative runtime escaped-name handling. Reuse immutable per-file linkage records and lazily sliced test text, refresh selected package ambiguity without retaining stale in-flight export cache results, and fail linkage closed when nearer configuration is unknown or unresolved. Preserve behavioral qualifiers' ordinary query relevance, definition-only explicit symbols, hard output scopes and disclosed opt-in recovery, ordinary unlabelled fallback when linkage is uncertain, result/token budgets and generic retrieval scoring, without additional expansion embedding calls.
- **Frozen candidate body/retrieval evidence**: Publish a separately sealed nine-repository, 100-task preferred-registry 0.36.2 versus source-candidate study with all 36 cold cells, 400 primary outcomes and 1,200 records. Preserve the original metrics, report a CRLF visible-fence extractor defect through separate EOL-preserving forensics, and disclose explicit-file discovery loss, structural wins/losses, strict citation exceptions and timing/gradeability limits. The measured candidate remains unmerged; no blind, speed or general-superiority claim.
- **Historical candidate / current release distinction**: The frozen study's #432 candidate was rejected and closed without merging. The later #434 fixes and #435 release shipped 0.36.3 separately; this evidence publication does not rescore the original study or evaluate the published 0.36.3 release.

### Changed

- **Dependency override hygiene**: Remove five fresh-resolution-proven inert pins and obsolete `@hono/node-server`/`express-rate-limit` exact pins; retain Hono, IP-address, PostCSS, and Vite security floors using same-major selectors and patched caret ranges. Scope the necessary esbuild security exception to tsup 8.x, restoring chord's exact esbuild 0.28.2 edge and the native CLI's declared js-yaml 5.x range without broadly refreshing the lock or dropping existing Linux libc selectors. Both packed identities retain Node.js 22.13 compatibility; the OpenCode plugin remains pinned at 1.3.13.
- **Runtime and development dependencies**: Include the seven reviewed minor/patch updates from #438, retaining the Node.js 22.13 minimum and the OpenCode plugin 1.3.13 compatibility pin.
- **Explicit context scopes**: Keep `codebase_context` directory/file-type constraints in definition and conceptual retrieval by default, including inferred-symbol fallbacks. Add `allowUnscopedRecovery: true` across MCP, OpenCode, Pi and omp to request the previous filter-relaxation behavior, retaining visible notices and structured diagnostics. Unscoped retrieval and `from`/`to` graph routing retain their existing policy; retrieval filters do not constrain graph paths.
- **Scope-recovery evaluation input**: Support explicit recovery opt-in in golden-query arguments. Migrate the existing representative recovery request to dataset `2.3.0` without changing expected labels or rewriting historical evidence. Preserve context-mode no-results as authoritative instead of substituting generic-query evidence that disagrees with the reported route and recovery metadata; ordinary search mode is unchanged.

### Fixed

- **Watcher readiness across polling fallback**: `FileWatcher.waitUntilReady()` now waits for the replacement readiness promise when an EMFILE polling fallback swaps watchers during the first watcher's ready emission, so changes made right after it returns are no longer swallowed by the still-scanning polling watcher.
- **Watcher continuity after polling replacement**: Recover selected source and configuration changes made while an EMFILE-triggered polling replacement is starting, even after the initial `waitUntilReady()` has returned. Catch up in one policy-filtered batch, retain deletions and newer live events, and keep external-configuration recovery separate from an active native source watcher.
- **Incremental recovery after source-read failure**: Leave a file uncached when its source cannot be read after hashing, so the next ordinary index retries unchanged restored bytes instead of permanently skipping their definitions. Preserve parse-failure diagnostics and recovery across indexer restarts without a forced rebuild.
- **Pi prompt composition**: Add codebase-index guidance through native prompt sections instead of a whole-prompt override, preserving sibling section and append instructions in either extension order while respecting intentional whole-prompt overrides. Retain the legacy string-return fallback on older Pi hosts; omp's array-valued prompt contract and tool registration remain unchanged.
- **Deterministic keyword ties**: Order equal BM25 scores by stable chunk ID before applying the native result limit. Repeated queries, reloads and equivalent index construction now retain tied ordering and cutoff membership instead of feeding randomized ranks into hybrid fusion. Keep BM25 scoring, score normalization and fusion formulas unchanged.
- **Scoped test-discovery precedence**: Complete scoped caller-aware discovery and ordinary scoped retrieval before any opted-in unscoped recovery. Keep useful in-scope alias tests selected identically with recovery omitted, disabled or enabled, without manufactured linked labels or filter-relaxation notices.
- **Test-reference citation compatibility**: Append direct/related evidence labels after the existing range-and-score citation instead of inserting them inside its grammar. Keep text source locations aligned with structured selected references.
- **Bounded related-test relevance**: Rank verified caller-test bodies by target-identifier word overlap before indexed lexical file order, rather than alphabetic paths. Retain the strongest source-verified candidates within the 20-reference cap even when stronger evidence appears after the initial insertion boundary. Preserve direct-reference precedence, fixed discovery caps, scopes and token/result limits without additional embedding or expansion calls.
- **Exact executable test linkage**: Use native AST module ownership and lexical binding identity for JavaScript/TypeScript imports, same-file callers and bounded static CommonJS ancestry. Resolve a unique current runtime target despite type-only/ambient declarations, recognize conventional standalone `test.js`/`spec.js`, and accept constructions of ordinary functions while rejecting arrow/async/generator constructors and class bare calls. Keep real shadows, stale coordinates, unknown module format and competing runtime definitions unlinked; preserve scopes, configuration/source caps, direct precedence and result/token limits. These labels prove static source linkage, not runtime test coverage.
- **Constructor-owned one-hop test owners**: Include exact, unambiguous literal ESM and CommonJS exported classes as related-test callers only when the verified edge belongs to that class's nearest nonstatic instance constructor, including default parameter calls. Use opt-in current native AST ownership to reject stored anonymous callbacks, static methods and nested-class containment guesses. Reuse the current module parse for call evidence and resolver proofs; keep mutation, shadow, scope, stale-source and result-bound guards.
- **Executable binding soundness**: Select mode-specific `import`/`require` exports with Node's default `node`, `node-addons`, `module-sync` and `default` conditions in declaration order; legacy `require` uses `main`, not `module` or `types`. Track loop-header writes and commented/nested parenthesized assignments and updates. Keep computed method names in the enclosing arguments/constructor environment while ordinary parameters and bodies retain their own scope. Invalidate existing body-level declarations affected by sloppy block-function hoists without changing parameter/var aliasing guards, strict-mode or lexical-shadowing controls.
- **Aliased test linkage**: Verify bare calls and constructions by their exact resolved declaration identity instead of requiring the local callee spelling. Qualify one-hop caller owners by their known source file when names are reused. When the eligible indexed test inventory fits the existing 200-file verification budget, check all files after ranked candidates so short import/require headers omitted from chunks cannot hide aliases. Load ranked importer configuration before appended files, then configure additional test calls on demand instead of batch-probing unrelated workspaces. Prove canonical spellings before other bound calls so unrelated imported helpers cannot consume their module budget first. Larger inventories retain lexical-only navigation; scope, module/configuration/source caps, direct precedence and result/token budgets remain unchanged.

## [0.36.3] - 2026-10-09

### Fixed

- **Visible definition bodies**: Remove `implementation_lookup`'s fixed 30-line preview cap across hosts. Use an optional bounded `tokenBudget` (default 1,200 estimated tokens), preserve whole source lines and closed fences, and disclose partial bodies and omitted locations outside the source. Structured results and other search previews remain unchanged; retrieved chunks are not a declaration-completeness guarantee.
- **Definition file discovery**: Reserve original-ranked citations for distinct retrieved files before allocating `implementation_lookup` source bodies. Keep later files visible when large earlier declarations exhaust the body budget; report body and location omissions separately without clipping citations or changing structured results.
- **Structural prose ranking**: Keep incidental prose matches in declaration names and paths from prepending a synthetic definition-priority lane ahead of lexical relevance. Preserve explicit identifier/definition lookups, hard scopes, minimum-score filtering and existing hybrid lane behavior.
- **Ordinary source token counting**: Preserve literal tokenizer control spellings such as `<|endoftext|>` in budgeted definition bodies and context evidence instead of failing token counting.

## [0.36.2] - 2026-10-08

### Added

- **Published-release comparison evidence**: Publish a paired comparison of registry `open-codebase-index@0.35.3` and `@0.36.1` across the unchanged, development-exposed nine-repository cohort. Preserve all 36 cold-index cells, 400 primary outcomes, and 1,200 query records; distinguish relevant-file discovery from complete returned declaration bodies and disclose timing, coverage, and gradeability limits without a speed or general-superiority claim.

### Fixed

- **Pending storage migration visibility**: Report branch parser, symbol, and call-graph migrations separately from catalog presence and provider compatibility in shared and public status. Workspace status no longer labels migration-pending catalogs ready. Ordinary `index_codebase` with `force=false` remains the upgrade path; status does not rebuild or delete stored data.

## [0.36.1] - 2026-10-08

### Fixed

- **Ruby callable definitions**: Persist distinct instance and singleton method declarations instead of silently dropping them from exact lookup. Preserve declaration-owned predicate, bang, setter, and operator names without borrowing singleton receivers or body identifiers. Ordinary indexing repairs unchanged Ruby caches once per branch while retaining unrelated language catalogs and embeddings; Ruby call extraction remains unsupported.

## [0.36.0] - 2026-10-07

### Added

- **Competitive evaluation diagnostics**: Report per-task wins, losses, ties, metric deltas, ranked paths, operational failures and unsupported interfaces. Publish a dated historical replay and fresh-study protocol without treating development data as a blind holdout or claiming SOTA.
- **Study preparation evidence**: Publish a sanitized maintainer exposure register, current-version public-interface calibration and isolated broker/evaluator feasibility observations. Distinguish passing infrastructure controls from the failed bounded model repair attempt.
- **Assistant-run exploratory comparison**: Publish frozen nine-repository, 100-task results across seven conditions, all 2,100 query-pass records and a verified evidence replay. Report OCBI's exact-symbol and natural-language deficits, source-policy/declaration coverage failures and explicit self-curation limits; no outside-review prerequisite or SOTA claim.
- **Kotlin declarations and calls**: Parse `.kt` and `.kts` into named classes, interfaces, objects and companions, functions and methods, properties, enums, annotations, and typealiases, with nested source ranges and KDoc. Persist declarations for definition lookup and extract syntax-based calls. Ordinary incremental indexing upgrades unchanged Kotlin text caches once per branch without reparsing unrelated files or deleting the index.
- **Fresh candidate comparison**: Freeze the fully gated Kotlin/retrieval candidate before acquiring nine new repositories and 100 source-grounded tasks. Publish all 700 primary outcomes and 2,100 pass records, three setup failures, clustered uncertainty and verified raw-evidence replay separately from the unchanged prior study and exposed-development diagnosis.
- **Named-expression candidate comparison**: Publish a separately preregistered nine-repository, 100-task comparison with all 700 primary outcomes and 2,100 pass records, including four failed setup cells and separately unsupported interfaces. Preserve historical scores and frozen evidence; append prose-count errata without rewriting archives. Humanizer's five-minute provider-bound setup failure remains unresolved.

### Fixed

- **Fresh-study evidence integrity**: Require paired study-approval and novelty-evidence paths, and verify the evidence file's exact-byte SHA-256 before creating a workspace or acquiring source. Preserve underlying errors when validation fails.
- **Competitive CBM conformance**: Explicitly request JSON snippet output before parsing it, preserving exact symbol/path/source identity checks. Retain the original calibration failure and a separate corrected native-API smoke.
- **Production source discovery**: Preserve legitimate builder/rebuild source directories and build-script filenames instead of excluding every path containing `build`. Keep delimited generated-build directories, dependency/cache/hidden guards, Git-ignore rules and explicit exclusions effective across indexing and watcher filters.
- **Go receiver-method definitions**: Extract actual method names for value, pointer and generic receivers instead of return-type names or missing declarations. Upgrade the symbol-extractor marker so ordinary indexing repairs unchanged cached symbol/chunk catalogs without a forced rebuild.
- **Named JavaScript-family function expressions**: Persist normal, async, generator and async-generator expression names and canonical declaration chunks, including exported expressions such as Pino's `getCallers`. Preserve enclosing chunks and anonymous generator bindings. Ordinary indexing upgrades unchanged JavaScript/TypeScript-family caches once per branch without reparsing unrelated files or deleting the index.
- **Natural-language source ranking**: Do not infer exact identifiers from “where is” wording or the first few prose words. Balance ordinary source-term promotions with hybrid evidence rather than placing the whole identifier lane first; preserve quoted/code-shaped identifiers and path-qualified lowercase lookups.
- **Kotlin grammar recovery and caller ownership**: Patch the pinned grammar's scanner so same-line nested class/companion closures cannot swallow following declarations. Local-property initializer calls belong to their enclosing callable, not the property definition.
- **Representative evaluation labels**: Move the path-hint extraction label to its canonical intent module and bump the dataset to `2.2.1`; prior dataset fingerprints are not comparable.
- **Pre-cancelled MCP requests**: Stop before diagnostic initialization so an already-cancelled request cannot start runtime/index writes that outlive its return or race shutdown.

## [0.35.3] - 2026-10-06

### Changed

- **Runtime dependencies**: Update `p-retry` to 8.0.1, `ignore` to 7.0.11, and `unicode-case-folding` to 1.1.2. The supported Node.js runtime floor remains 22.13.
- **Development dependencies**: Update `@napi-rs/cli`, Node.js types, Vitest, and coverage tooling to their reviewed patch releases.

### Fixed

- **Runtime dependency security**: Update the MCP SDK's transitive `proxy-addr` dependency to 2.0.8, addressing critical IP spoofing advisory GHSA-jqcg-44mw-7w3h (CVE-2026-90711).
- **Development dependency security**: Update development-only `source-map-js` to 1.2.2, addressing indexed source-map denial of service advisory GHSA-68fv-2mgg-jv7q (CVE-2026-93749).
- **Source text-fallback evidence**: Keep supported text-fallback chunks eligible for source-preferred conceptual searches when large files exceed the semantic chunk cap. Declaration-only eligibility remains reserved for explicit identifier lookups; hard scopes and score thresholds are unchanged.
- **Conceptual evidence selection**: Balance ordinary name/path promotions with hybrid retrieval through RRF and independent lane relevance floors, rather than allowing an entire definition-priority lane to bury strong evidence. Preserve exact-symbol, lexical-only, weighted-fusion, disabled-local-reranking, and external-reranker lane policies.
- **Context packing relevance**: Use file diversity only to break leading relevance ties, so lower-scored distinct files cannot displace stronger non-overlapping declarations from the same file. Configured knowledge-base origin promotion retains its existing relevance floor.
- **Pre-edit evaluation visibility**: Grade structured evidence retained after final response fitting instead of reconstructing selection from display text. Long ellipsized paths retain their correct ranks; budget-omitted or partially clipped evidence and location echoes in risk/source text receive no false credit. Labels, budgets, rendered tool output, and retrieval policies are unchanged.

## [0.35.2] - 2026-10-05

### Changed

- **Task-specific retrieval guidance**: Align OpenCode, MCP, Pi, omp, and bundled skills around compact context for unfamiliar repository orientation, direct symbol definitions and graph relationships, and optional bounded pre-edit context. Already-scoped tasks no longer receive conflicting instructions to repeat context retrieval before every search.

### Fixed

- **Native tool cancellation and indexing progress**: Pi and omp now pass host cancellation into supported shared retrieval, graph, and indexing operations. Native `index_codebase` emits partial phase/count/percentage updates and preserves cancellation and stall interruptions instead of converting them into ordinary result text.
- **OpenCode cancellation propagation**: Forward tool abort signals through shared operations, including the OpenCode v2 bridge, and preserve PR-impact interruptions. Pre-aborted synchronous knowledge-base operations reject before changing configuration. MCP's existing cancellation/progress lifecycle remains unchanged.

## [0.35.1] - 2026-10-04

### Changed

- **Pi development dependency**: Upgrade `@earendil-works/pi-coding-agent` to 1.0.1, which removes its published shrinkwrap and resolves patched `brace-expansion` 5.0.12. The existing development dependency already required Node 22.19; the package's supported runtime floor remains Node 22.13.

### Fixed

- **Native dependency security**: Raise the `xxhash-rust` minimum and locked version to 0.8.16, addressing GHSA-6g2r-675j-hx59. The advisory's custom-secret entry point is not used by the native hashing wrappers; default-secret hash outputs remain unchanged.
- **Pre-edit evaluation ordering**: Grade visible target and conceptual evidence in its final published response order rather than the incoming search order. Implementation-first fallback packing now receives the same ranking credit that agents actually observe; dataset labels and quality budgets are unchanged.
- **Pre-edit source preference**: Classify fallback evidence relative to its project root, so checkout directories named `snapshot`, `tests`, or `docs` do not misclassify every source file as a fixture, test, or document.
- **Pinned OpenCode dependency**: Remove the redundant broad optional peer declaration that could override the direct `@opencode-ai/plugin` 1.3.13 pin during clean installation. Published installs retain the tested plugin version and Node 22.13 compatibility without adopting the deferred beta-dependent plugin upgrade.

## [0.35.0] - 2026-10-03

### Added

- **omp (oh-my-pi) package**: The package now declares an `omp` manifest with `dist/omp-extension.js` and the `codebase-search` skill, so omp loads the native tool surface (`omp plugin install npm:open-codebase-index`, or the bundled `helweg-plugins` marketplace) instead of depending on the root MCP fallback. omp exposes its own TypeBox-compatible parameter builder, which the extension prefers when present; the Pi manifest, the Pi tool surface, and `.codebase-index/` storage are unchanged.

### Removed

- **External graph tool name in routing hints**: The discovery hint and `skill/SKILL.md` no longer name a third-party graph tool; they list the shipped `call_graph`, `call_graph_path`, and `pr_impact` tools.

### Fixed

- **Nested-directory CLI and MCP startup**: Discover the nearest containing Git checkout before loading configuration and selecting the branch catalog, so ordinary child/package directories reuse the repository index instead of selecting a separate `default` catalog. Explicit `--project` scopes and non-Git projects are unchanged; nested repositories, submodules, and linked worktrees retain their own boundaries.
- **Codex installation docs**: Restored `codex plugin add` in the installation examples; Codex uses `add`, not omp's `install` action.
- **omp prompt preservation**: Keep existing system-prompt blocks intact when adding codebase-index guidance. omp's `before_agent_start` prompt is an array, unlike Pi's string-valued prompt; each adapter now preserves its host's format.
- **Pi extension `typebox` resolution**: Move `typebox` from `dependencies` to `peerDependencies` with a `*` range. The Pi extension loader treats `typebox` as host-provided, so an installed copy could bypass the loader and load a second module instance; the non-optional peer keeps the extension's fallback schema builder resolvable on hosts that expose none.
- **Conceptual retrieval recall**: Preserve independently ranked semantic and lexical evidence in hybrid RRF scores instead of requiring agreement between lanes to reach the shortlist. Equal admission scores retain RRF agreement order, and strong lexical fallback evidence is no longer buried by semantic-only admission floors. File diversity now applies only among comparably relevant head candidates, in both local ranking and context packing, so weak distinct files cannot evict stronger declarations from the same file. Exact-symbol, lexical, weighted-fusion, and scope-filter policies are unchanged.
- **Retrieval pool performance**: Avoid quadratic cross-file evidence comparisons in expanded candidate pools by grouping candidates once by normalized file path. Symbol, nested-range, and PDF-page deduplication rules remain unchanged.
- **JavaScript and TypeScript generators**: Index generator declarations and expressions as named functions, including exported and asynchronous generators, and attribute calls inside their bodies to the correct function. Preserve compact named function boundaries. Incremental indexing reparses unchanged JavaScript-family files once per branch to migrate existing chunks, symbols, and call edges without deleting the index.
- **Call-graph edge preservation**: Update existing SQLite symbol rows in place rather than replacing them, so imported-symbol refreshes in later indexing batches cannot cascade-delete their outgoing calls. Single and batch upserts preserve edges. Graph resolution version 11 incrementally rebuilds affected unchanged source files to repair previously lost edges while reusing existing embeddings.
- **Mixed evaluation evidence**: Grade file-level and symbol-level labels independently rather than dropping file labels whenever a query also names symbol evidence. Explicit symbol lookup remains strict; normalization precedes deduplication so binary legacy labels cannot downgrade an overlapping graded label.
- **Pi integration evaluation**: Point the conceptual integration query at the shared tool/session implementation rather than its three-line Pi composition facade. The corrected agent-context dataset is version `1.0.1`; previous dataset fingerprints are not comparable.

## [0.34.0] - 2026-10-02

### Added

- **Selective automatic-exclusion opt-in**: Added `indexing.includeExcluded` to index and watch selected source paths otherwise blocked by automatic defaults, including build-named, vendor, hidden, and minified/bundled paths. Shared discovery and watcher filtering retains normal include rules, explicit exclusion precedence, separate Git-only `includeIgnored` behavior, and Git/index-storage protections. This replaces the unpublished build-only `excludeBuildPaths` option.

### Fixed

- **Dependency security**: Raise the `overrides` pins to the patched releases — `brace-expansion` 5.0.12, `fast-uri` 3.1.8, `hono` 4.13.7, `ip-address` 10.7.1 — resolving GHSA-q2hr-2g5m-vwhr, GHSA-hrr3-gc8f-f4qj, GHSA-hxh3-vqpv-xpqv, GHSA-j6r3-76f7-8jcv, and GHSA-h3mg-xc3c-68pw. The previous pins (5.0.9, 3.1.7, 4.13.5, 10.5.1) sat below every fix version, which kept the resolved tree vulnerable and left the Dependabot update job unable to produce a fix. A dev-only `brace-expansion` 5.0.9 copy remains inside the `@earendil-works/pi-coding-agent` shrinkwrapped tree, where root `overrides` cannot reach it.

- **Custom provider warning**: Keep the `customProvider.baseUrl` API-version warning free of parsed configuration values, so it can no longer echo credentials embedded in a URL and no longer trips the clear-text-logging static check.

- **Automatic-exclusion wildcard traversal**: Keep matching ancestor directories traversable for selective opt-ins such as `build-*/src/*.ts` and `.g*/scripts/*.ts`, while retaining strict source selection, explicit exclusions, and Git/index-storage protections.
- **Selected-source module configuration watching**: Watch the nearest TypeScript/JavaScript configuration and safe local `extends` dependencies used by source-only automatic-exclusion opt-ins, so configuration changes refresh module resolution on both watcher backends without separately opting in each JSON file.

## [0.33.0] - 2026-09-29

### Added

- **Selective ignored-path indexing**: Added `indexing.includeIgnored` to opt specific `.gitignore`-ignored project source paths into initial indexing and file watching while retaining normal include rules, explicit excludes, and built-in hidden, build, dependency, output, and restricted-path safety filters.

### Fixed

- **Dependency security**: Updated transitive `fast-uri` to 3.1.7 and `ip-address` to 10.5.1 to resolve four GitHub Dependabot advisories affecting the runtime dependency tree.

- **Conceptual evidence locations**: Render complete repository-relative source paths for configured project and knowledge-base hits, including knowledge bases configured through symlinks, instead of machine-specific absolute paths clipped to 120 characters. Keep origin labels for multi-repository results, escape control characters in evidence paths and labels without altering normal bracketed paths, and preserve exact-symbol ordering.

- **OpenCode answer-guidance lifetime**: Retain source-verification guidance for the current turn after a discovery tool consumes the one-shot routing hint. A new user message clears or replaces it. Small exploratory studies found better supporting citations but did not establish improved factual accuracy.

- **A/B questions in codebase context**: Treat uppercase slash-separated letters and compound terms such as `A/BRunner` as terminology rather than inferring a component as an exact symbol. Natural questions about A/B evaluation now retain conceptual retrieval while explicit single-symbol lookup remains available.

- **Package staging**: Exclude transient top-level test directories from staged release packages.

- **Source explanation routing**: Do not treat incidental `npm`, package, crate, or framework terminology as a web lookup. Source-grounded explanations spanning files or repositories, including questions about how official documentation is generated locally, remain eligible for the OpenCode `codebase_context` hint even when the request also names paths, builds, or tests. Explicit external lookups, workflow analyses such as test coverage reports, and simple known-path reads retain their prior routing.

- **OpenCode retrieval guidance**: Keep `codebase_context` first for conceptual questions in the current configured repository index. Describe `codebase_peek` as metadata-only semantic navigation, use Read for known paths and grep for literal identifiers, and use `codebase_search` when implementation content is needed.

- **OpenCode routing hint delivery**: Keep a discovery hint available across multiple system transforms for the same user turn. OpenCode can generate a session title before the main agent request, which previously consumed the one-shot hint before the agent received it. A relevant codebase tool call or the next user message still clears or replaces the hint.

- **Repository trace routing**: Treat a standalone `PR` as a non-discovery cue without mistaking words such as `protected` for PR chores, and recognize requests to trace a code path as conceptual discovery. This restores a `codebase_context` hint for source-tracing questions previously suppressed by substring matching.

### Changed

- OpenCode conceptual retrieval guidance now requests verification of implementation guards and failure branches and full repository-relative paths with supporting line ranges. Its overall answer-quality effect remains unproven.

- Conceptual `codebase_context` evidence now keeps the top-ranked hit and promotes the first retrieved hit from each other configured repository or knowledge-base origin before ordinary file diversity when the result limit and token budget permit, with explicit origin labels and unchanged exact-symbol ordering.

- For source-grounded discovery with a ready index and an unknown location, OpenCode now suggests one bounded `codebase_context` query before exploratory shell or file searches, followed by source verification. Known paths and identifiers still route directly to Read or grep, and broad investigations are not suppressed merely because they mention a file path.

## [0.32.1] - 2026-09-22

### Fixed

- Prevented OpenCode v2 initialization failures from logging raw error details that could contain resolved API keys or other sensitive configuration values.

## [0.32.0] - 2026-09-22

### Added

- **OpenCode 2.x native plugin support**: Added OpenCode 2.x native plugin API support via combined default export (`id`, `setup`, and `server`), allowing the same entrypoint to load across OpenCode 2.x and OpenCode 1.x (≥ 1.3.4).
- **Fresh-study novelty gate**: Cross-repository source validation can require an independently reviewed approval bound to the exact cohort manifest and repository pins. Invalid or rejected approvals fail before a workspace is created or Git fetches sources, preventing protocol-invalid cohorts from being presented as fresh holdout evidence.

### Changed

- **OpenCode peer dependency range**: Narrowed `peerDependencies["@opencode-ai/plugin"]` from `^1.0.0` to `^1.3.4` to reflect object entrypoint compatibility, while keeping the runtime dependency pin at `1.3.13`. Verified against the OpenCode loader source at tag v1.3.4 (object entrypoints accepted from that release), verified live against OpenCode 1.3.4 and 1.18.32 (plugin loads, 10 commands registered) and 2.0.12; the upstream migration guide states 1.18.29 or newer — see the pull request discussion for the maintainer's decision on the published floor.
- **OpenCode routing hints on v2**: The `developer` routing hint role folds into `system` prompts on OpenCode 2.x because OpenCode 2.x no longer exposes a separate developer message channel.
- **Built CLI smoke tests**: Smoke tests now assert the combined plugin object export (`server` and `setup`).

## [0.31.1] - 2026-09-20

### Changed

- **Primary terminal command**: Use `ocbi` for the human CLI. `cbi` remains a compatibility alias to the same executable. MCP binaries, package identities, configuration paths, and existing indexes are unchanged.

### Fixed

- **Human CLI index help**: `ocbi index --help` now displays human CLI usage instead of MCP-server usage. The `cbi` compatibility alias shares this behavior.

## [0.31.0] - 2026-09-18

### Added

- **Windows ARM64 native binary**: Prebuilt `aarch64-pc-windows-msvc` bindings are now published alongside the existing macOS, Linux and Windows x64 targets, and the module resolves them from `win32`/`arm64` hosts. Previously no binding shipped for Windows on ARM, so the native module failed to load on those devices.

### Changed

- **Release resilience**: The Windows ARM64 target builds on the public-preview `windows-11-arm` runner, so it is now best-effort and can no longer block a release. Publishing verifies the guaranteed binary set explicitly and warns when the Windows ARM64 binding was not produced, so an incomplete package is reported rather than shipped silently.

## [0.30.0] - 2026-09-16

### Added

- **Embedding fallback replica**: Configure one compatible secondary endpoint for queries, documents and indexing batches. Calls prefer the primary and switch on network failures, timeouts or HTTP 401/403/404/429/5xx, including when the primary sends an eligible status and then drops the connection while the error body is read. Supports OpenAI-compatible and native Ollama protocol changes, Google-compatible replicas, offline primary startup, independent credentials and project-level disabling without rebuilding compatible indexes. An Ollama replica keeps its default request-size guards, so a replayed batch is split into requests of at most sixteen texts.

### Fixed

- **Ollama evaluation gate**: Corrected `eval:ci:ollama` to use the documented absolute Ollama budget without comparing against the paid-provider baseline.
- **reStructuredText discovery**: `.rst` documentation files are now included by default and use the existing bounded generic-text parser.
- **Identifier-bearing explanatory queries**: Only broad `conceptual`/`overview` cues now keep the conceptual ranking path. Queries that are identifier-focused and only say “explain”/“explanation” now stay source-oriented/neutral, preserving explicit definition, implementation, documentation, test, configuration, and call-flow priorities.
- **CLI output redaction**: Successful `cbi index` output now redacts API keys, tokens, passwords, secrets, and authorization values before writing to stdout.

## [0.29.1] - 2026-09-14

### Fixed

- **Descriptive code retrieval**: Queries that mention identifiers while describing behavior no longer promote large identifier-match lanes ahead of stronger fused evidence. Relevant implementation-path blocks remain eligible for these queries, while explicit definition/lone-identifier lookup and source-preferring queries without identifier hints retain their existing behavior.

## [0.29.0] - 2026-09-13

### Added

- **Resumable MCP engine idle shutdown**: Codex keeps a lightweight stdio connection while its indexing engine stops after fifteen idle minutes and restarts on demand. Active calls, indexing, and pending watcher work prevent shutdown. Other MCP hosts can opt in with `--mcp-idle-timeout <seconds>`, and `0` preserves the direct lifecycle. Interrupted `index_status` calls can retry once without replaying other submitted operations.
- **Provider-free structural indexing**: Opt-in `indexing.mode: "structural"` builds a separate SQLite, BM25 and call-graph index without initializing an embedding provider. Hybrid remains the default; semantic similarity and embedding-cost operations are explicitly unsupported in structural mode.
- **Optional TypeScript compiler evidence**: Disabled-by-default SCIP import enriches eligible unresolved local JS/TS call edges using an explicitly generated compiler artifact, with bounded decoding, local-source validation and branch-isolated enrichment state.
- **Bounded API change evidence**: `codebase_edit_context` accepts `includeApiImpact` across MCP, OpenCode and Pi, associating supported local Express registrations with literal relative `fetch` consumers and candidate test files. Evidence is labeled syntactic and does not claim resolved call edges or runtime test coverage.
- **Read-only workspace readiness**: `cbi workspace status --repo NAME=PATH` reports independent checkout identity and index coverage for up to 20 repositories. SQLite snapshots preserve live-WAL visibility without creating sidecars in the source repository; source freshness is explicitly not checked.

### Fixed

- **MCP supervisor cancellation and sleep recovery**: Cancelled requests release protocol bookkeeping in both directions while running handlers still prevent idle shutdown. Sleep negotiation now times out after five seconds and stops the old engine before resuming queued calls in a replacement.
- **Python relative-import graph resolution**: Direct calls through unambiguous, single-line relative `from` imports can resolve to indexed top-level functions, including aliases and explicit package paths. Shadowed, detected dynamically rebound, ambiguous and unsupported bindings remain unresolved. Normal indexing migrates prior graph resolution and refreshes Python callers after source additions, edits or deletions without requiring a forced rebuild.
- **Deep source discovery**: Default scans no longer stop at five directory levels, allowing deeply nested source packages such as Maven Java layouts to be indexed. Explicit `indexing.maxDepth` limits, ignored/hidden/build paths, symlink handling and per-directory file limits remain unchanged. Existing indexes can discover the additional sources through normal indexing.
- **Active-branch readiness**: Status distinguishes globally stored chunks from the active branch's catalog and provides normal-index recovery guidance. Known-empty completed catalogs no longer fall back to stale unscoped evidence; genuinely legacy catalogs retain compatibility handling.

## [0.28.0] - 2026-09-10

### Added

- **Semantic XML and SVG indexing**: Added native, opt-in XML element extraction and accessible SVG text extraction. SVG geometry, style, class, and layer metadata are excluded from embeddings, search and similarity results, and external reranker documents, including when a file exceeds the semantic chunk cap. Markup retrieval reconstructs the indexed semantic chunk without raw context lines and reports unavailable content when the source no longer matches.
- **Opt-in PDF text indexing**: Explicit PDF include patterns now use a shared binary-aware ingestion path across CLI, MCP, OpenCode, and Pi. Text is extracted locally into deterministic page-aware chunks, persisted for vector and keyword retrieval, retries, branch indexes, snippets, and reranking, and returned with truthful physical-page citations. Incremental updates, invalid replacements, renames, and deletions remove stale passages without blocking valid files. PDF discovery remains disabled by default; OCR and password entry are not supported.

### Changed

- **Test tooling**: Upgraded Vitest and its V8 coverage provider together to 5.0.0, keeping test and coverage tooling aligned.

### Fixed

- **PDF page preservation in search**: Evidence deduplication now distinguishes physical PDF page ranges, so passages on different pages are not collapsed merely because they share page-local line numbers or identical text. Same-page and ordinary code deduplication remain unchanged.
- **Transitive dependency security**: Updated dependency overrides for `hono` to `4.13.5` and `js-yaml` to `4.3.2`, with a lockfile-only bump of `nanoid` to `3.3.18`, addressing the current security advisories in these packages.
- **PDF definition exclusion**: Definition-oriented retrieval now excludes PDF passages before ranking and external reranking, while ordinary document search retains page-aware results.

## [0.27.0] - 2026-09-08

### Added

- **Cancellable and diagnosable MCP operations**: All MCP tools now support cooperative cancellation, exact-token monotone progress, and inactivity detection through `mcp.stallTimeoutMs`, which defaults to five minutes and can be disabled with `0`. Failures consistently return `isError: true` with a redacted `structuredContent.error`, while seven-day runtime records under `<indexRoot>/mcp-runtime/` are summarized by `index_status.mcpDiagnostics`. Shared indexing detaches cancelled callers without stopping work still awaited by another consumer, while exclusively owned cancelled work rolls back and releases its index lease. MCP SDK `1.29.0`, public tool names, request schemas, package identities, and index formats remain unchanged.

### Changed

- **Breaking Node.js runtime requirement**: Raised the minimum supported Node.js version from 20 to 22.13 in preparation for planned PDF text indexing. CI tests Node.js 22 and 24, with packed-package smoke checks on 22.13. Node.js 24 LTS remains recommended and is used for release packaging. The bundled `@opencode-ai/plugin` dependency is pinned to `1.3.13` to preserve the Node.js 22.13 runtime floor, while its peer compatibility range remains `^1.0.0`. PDF indexing is not included in this release.

### Fixed

- **Context retrieval quality**: Code-focused `codebase_context` searches now honor source-path prioritization, and explicit definition lookups retry without invalid directory or file-type hints before reporting a miss while remaining definition-only.
- **Swift indexing stability**: Deduplicated identical Swift chunk windows, applied deterministic last-wins chunk-ID deduplication before embedding and publication, rejected duplicate native vector-store batch keys atomically, and bumped the Swift parser cache version so existing indexes receive a one-time reparse.
- **Transitive dependency security**: Pinned `fast-uri` to 3.1.6 and `qs` to 6.16.0 through npm overrides, resolving the current URI parsing and query-string parsing Dependabot advisories in the MCP runtime dependency tree.

## [0.26.0] - 2026-08-29

### Added

- **Source-backed architecture context**: Added the portable `architecture_context` tool across OpenCode, MCP, and Pi. It produces deterministic, token-bounded repository maps with source-derived responsibility excerpts, cited community and boundary evidence, strict query and directory focus, graph-sparse source-directory fallback, uncertainty notes, precise follow-up tool calls, and optional Git-backed recent activity. Architecture planning evaluation now measures graded evidence relevance and actual response token cost.
- **Local JavaScript module graph resolution**: TypeScript and JavaScript call edges now resolve through local relative ES module imports, aliases, default and namespace imports, named re-exports, and `export *` chains. Resolution remains conservative for ambiguous or missing modules and exports, existing indexes migrate without re-embedding unchanged chunks, and graph coverage diagnostics report branch-aware resolved and unresolved totals by language.
- **Local Go package call resolution**: Direct, unshadowed Go function calls now resolve conservatively to a unique function declared by another eligible indexed file in the same directory and package. Selector calls, build-constrained files, incompatible test files, different packages or directories, and ambiguous targets remain unresolved, while package membership and source changes refresh affected callers without re-embedding unchanged chunks.
- **Workspace package call graph resolution**: TypeScript and JavaScript call edges now follow project-local package imports selected by root `package.json` workspace array or object patterns, including exclusions, ordered static ESM `node`, `import`, and `default` conditions, exact source-facing declarations, bounded safe single-wildcard entries, and safe package-relative subpaths. Discovery remains bounded to known project sources, exact and null or invalid declarations block broader fallbacks, wildcard precedence follows Node's deterministic package-export specificity, and malformed, encoded-traversal, `node_modules`, escaping, external, or duplicate mappings remain unresolved rather than being guessed. Root ownership, manifest changes, and the resolution-version migration refresh unchanged graph edges without re-embedding source chunks.

## [0.25.1] - 2026-08-23

### Fixed

- **MCP background worker coordination**: Concurrent MCP sessions for the same project now elect one local background worker for file watching and automatic indexing. Other sessions do not start background work and continue serving normal MCP requests, including explicit indexing operations. No daemon, installation, configuration, index-path, or storage migration is required.
- **Config exclude**: `exclude` globs now omit matching files from indexing instead of recording them as skipped and still embedding them. Directory globs such as `**/common/**` skip the tree, and incremental `/index` plus `retryFailedBatches` drop stale failed-batch retries for newly excluded paths.
- **Failed-batch retries**: Project-owned stored paths are matched against `exclude` globs after normalizing to the project root, so a hidden parent directory (for example `~/.work/project`) no longer makes valid failed batches look excluded in global scope.

## [0.25.0] - 2026-08-19

### Added

- Added a `dryRun` option to `index_codebase` and an `index --dry-run` CLI flag: a read-only preflight that parses the real file set and reports the exact embedding token total (files, source chunks, tokens) without requesting embeddings or writing to the index. The total serves as a fixed, monotonic denominator for live indexing progress (a force index climbs to ~100%; an incremental index tops out below 100% because cached chunks are counted but not re-embedded) and as a cost preview before committing GPU or time.
- Added query-weighted quality aggregates to cross-repository benchmark reports, alongside clearly labelled per-repository macro averages, so uneven cohort sizes cannot obscure the headline Hit@k, MRR, or nDCG results.
- Added a concise `cbi` terminal command for status, indexing, search, definition lookup, and direct caller or callee inspection, while keeping the existing MCP binary unchanged.

### Changed

- Documented optional `codebase_edit_context` guidance for Pi, MCP, and OpenCode workflows, while leaving retrieval discretionary rather than mandatory.

### Fixed

- **Definition retrieval**: Ruby classes and modules are retained in the call-graph symbol catalog so nested Ruby declarations can be resolved by definition lookup.

## [0.24.0] - 2026-08-18

### Added

- Added batched Ollama embedding requests through `/api/embed`, preserving fallback compatibility with servers that only expose the legacy single-text endpoint.
- Added configurable `indexing.linesPerChunk` for line-based chunking, including strict native-boundary validation and overflow-safe clamping.
- Added MCP knowledge-base management tools for all MCP clients, with matching host-specific aliases for OpenCode and Pi.
- Added inclusive `blameUntil` retrieval filters across search, peek, and find-similar tools. Temporal bounds now constrain native vector and keyword candidate retrieval using SQLite blame timestamps instead of filtering only after candidate generation.
- Added an Ollama-only representative retrieval evaluation command with expanded coverage for embedding failure recovery, index-lock recovery, and duplicate-definition path disambiguation.
- Added `--embedding-model` to the cross-repository benchmark runner, preserving `nomic-embed-text` as the default while recording the selected local Ollama model in its artifacts.
- Expanded the frozen mixed-intent cross-repository cohort to 100 reviewed queries across JavaScript, Python, Go, Rust, Java, C#, PHP, and Ruby, with additional hard Ruby and C# cases.
- Added a deterministic pull-request CI gate that clones each pinned cohort revision and validates every evidence path plus definition symbol without invoking embeddings.

### Changed

- Pi now uses compact, adaptive repository-retrieval guidance: it recommends `codebase_context` for repository orientation rather than mechanically for every task, requests a small initial evidence pack, and avoids duplicate broad reads when that evidence is sufficient.
- Retired the unavailable `github-copilot` embedding provider with an actionable migration error. GitHub Models retired its inference API.
- Added Google `gemini-embedding-2` support with its recommended code-retrieval formatting.
- Documented local Ollama model trade-offs and reproducible Nomic, EmbeddingGemma, and Qwen 0.6B comparison results.

### Fixed

- **Interrupted indexing resume**: Interrupted indexing runs now persist incremental checkpoints (database, vectors, BM25, failed batches, and file hashes), so a subsequent run resumes incrementally instead of re-embedding the whole project. Interrupted global clears and force-indexes are completed on recovery (scoped to the current project when foreign data is present), and checkpointed failed batches and pending retries survive for later retry runs. Checkpoint persistence orders the BM25 index before the vector store so a crash between the two cannot orphan chunks from keyword search. Project-scope dead-lease recovery preserves checkpointed artifacts for incremental resume instead of resetting the local index. Pending retry chunks are no longer duplicated across multiple checkpoints, empty failed-batch state is published before new file hashes, and finalization deduplicates failed-batch records by chunk ID (keeping the highest attempt count).
- **Interrupted recovery safety**: Recovery of an interrupted global clear or clearing-phase force-index now replays the clear against the originating project scope persisted with the lease, so a project reclaiming a dead lease can no longer delete another project's indexed data. The destructive phase and effective embedding configuration are bound to the lease owner; legacy or configuration-mismatched clears fail closed and retain their recovery marker instead of applying the reclaiming project's settings. Retry runs restore SQLite chunk rows that a recovery health check may have collected as orphans, so a branch reference can never point at a chunk without metadata.
- **Forced re-embed migration safety**: While a project-scoped forced re-embed is pending, checkpoints no longer stamp new embedding metadata or a compatibility certificate, unchanged scope files are re-embedded instead of skipped, and `retryFailedBatches` only clears the pending migration after the main run has committed its new metadata. This prevents an interrupted migration from resuming into a silent mix of old and new vector spaces.
- **Pi watcher startup**: Pi now starts the filesystem watcher after a successful index initialization, so codebase changes are observed rather than silently remaining stale.
- **Indexer resilience**: Unreadable files no longer abort indexing, and invalid Pi indexing configuration is reported as a clear configuration error.
- **Definition retrieval**: Large declarations and Ruby classes or modules nested in modules are now indexed and ranked correctly for definition lookups.
- **Conceptual context retrieval**: Prefer implementation paths over tests and documentation for code-focused `codebase_context` searches, without applying a hard source-only filter or changing documentation and test queries.
- **Scoped definition lookup**: Allow explicit definition searches constrained to a file type or directory to return matching declarations in fixtures and test paths without weakening source-first ranking for ordinary searches.

## [0.23.0] - 2026-08-11

### Added

- **Low-descriptor native file watching**: On platforms that support it, file watching now uses one native recursive watcher and deterministic snapshot reconciliation for `add`, `change`, and `unlink` events, with automatic Chokidar fallback when native watching is unavailable.
- **Mixed-intent cross-repo benchmark pilot**: Expanded the frozen five-repository cohort from 25 exact-definition queries to 35 reviewed queries by adding keyword-heavy production retrieval coverage across JavaScript, Python, Go, and Rust. The report keeps CodeGraph and codebase-memory-mcp comparison scoped to their shared 25-query exact-definition interface.
- **Mixed-intent benchmark coverage and CI gate**: Expanded the frozen cohort to 45 queries with implementation-intent and conceptual coverage, and added a no-model cross-repo benchmark contract check to pull-request CI.

### Changed

- **Serialized watcher replacement**: On OpenCode plugin reloads, the next project watcher is only created after the previous one has fully stopped, so concurrent reloads cannot leak or double-start watchers.

### Fixed

- **Large-project watcher startup**: Avoid a redundant native snapshot at startup and retain low-descriptor native project watching when a worktree configuration is inherited from outside the project, using Chokidar only for the external configuration target.
- **Watcher reconciliation correctness**: Reconcile native watcher path hints selectively, respect `indexing.maxDepth`, and retain prior entries below temporarily unreadable paths rather than emitting false `unlink` events.
- **Frozen cross-repo definition benchmark**: Reject contradictory exact-symbol targets in reviewed fixed datasets, and replace the ambiguous duplicate Express `error` query with an unambiguous `GithubView` lookup.
- **Source-intent keyword retrieval**: Recognize Go, Rust, and Python test filenames and retain a wider candidate pool for identifier-rich source queries, so related test assertions do not displace production evidence before reranking.
- **MCP server clean shutdown**: `opencode-codebase-index-mcp` now terminates its file watcher, auto-index coordination, and stdio transport on stdin EOF, protocol close, or `SIGHUP`/`SIGINT`/`SIGTERM`, exiting 0 instead of leaving persistent watcher processes and file descriptors behind after the host disappears.

## [0.22.5] - 2026-08-09

### Added

- **codebase-memory-mcp comparator**: Added an opt-in, fixed-version fair comparator to the cross-repository benchmark runner. It uses repeat-local source copies and cache state, retains raw artifacts, and disqualifies malformed or unsafe results rather than scoring them as misses.
- **Expanded cross-repo benchmark pilot**: Added a frozen 25-query definition cohort across JavaScript, Python, Go, and Rust, plus reproducible three-way results for the plugin, CodeGraph, and codebase-memory-mcp.

### Fixed

- **Frozen benchmark inputs**: `cross-repo-benchmark --dataset-dir` now requires a validated dataset for every requested repository instead of silently mixing reviewed inputs with generated candidates.
- **Exact definition ranking**: Prefer same-module results for duplicate exact definition names while preserving explicit file hints and exact-match safety.
- **Cross-repository comparator isolation**: Exclude existing `.opencode` data from comparator source copies and tolerate codebase-memory-mcp file-level results that omit source lines without accepting unusable paths.

## [0.22.4] - 2026-08-07

### Added

- **Context diagnostics**: `codebase_context` now supports an optional `diagnostic` flag across MCP, OpenCode, and Pi. It exposes bounded routing, retrieval, and evidence-pack traces for troubleshooting without changing normal text output.
- **Pre-edit context**: Added the portable `codebase_edit_context` tool for gathering bounded, edit-oriented repository evidence across MCP, OpenCode, and Pi.
- **Pre-edit evaluation gate**: `codebase_edit_context` now has a documented CI evaluation gate. The budget gate supports a `minGraphNeighborRecall` threshold, and `npm run eval:pre-edit:ci` runs the deterministic mock-embedding baseline (Hit@5 1.0, MRR@10 1.0, graph-neighbor recall 1.0) with thresholds in `benchmarks/budgets/pre-edit.json`. The golden dataset covers a resolvable caller lookup, a target-only lookup, and an unresolved-symbol fallback that must route to the conceptual search pack.
- **Fair CodeGraph comparator**: Added a documented cross-repository benchmark harness and public comparison matrix for normalized CodeGraph retrieval measurements.

### Fixed

- **GitHub Actions runtime**: Updated the CI path-semantics job to Node 24-compatible `actions/checkout` and `actions/setup-node` releases, removing the deprecated Node 20 action-runtime warning.

- **Community detection performance**: Avoid cloning adjacency sets on every label-propagation pass, keeping the 10k-node community and coupling workload within its CI performance budget.

- **Package metadata staging**: Exclude local indexes, benchmark results, and other generated workspace artifacts from staged package copies, preventing release-validation timeouts and accidental inclusion of local data.

- **Dependency vulnerabilities**: Bumped transitive dependency pins to patched releases so `npm audit` reports 0 vulnerabilities: `hono` 4.12.34 (CORS ReDoS), `ip-address` 10.4.0 (SSRF and trust-boundary bypasses), `fast-uri` 3.1.5 (host confusion), `postcss` 8.5.26 (source-map disclosure), `undici` 8.9.0 via `@earendil-works/pi-coding-agent` 0.84.0 (CRLF injection, cache parsing, cookie and retry issues), `brace-expansion` 5.0.9 (DoS), and `@eslint/config-array` 0.23.5 (minimatch-based DoS path).

- **JS-YAML vulnerability**: Pinned transitive `js-yaml` to 4.3.1 to remediate CVE-2026-59870 quadratic CPU consumption in `!!omap` resolution.

- **Pre-edit fallback quality gates**: Added optional `minRouteAccuracy` and `minOutcomeAccuracy` evaluation budget thresholds and applied them in `benchmarks/budgets/pre-edit.json` so unresolved `expectedRoute`/`expectedOutcome` assertions now gate CI.

- **Cross-repo comparison latency**: Omit non-comparable CodeGraph CLI startup time from fair quality tables while retaining raw timing artifacts for diagnostics.
- **Cross-repo comparison eligibility**: Exclude documentation-only symbols from the CodeGraph exact-definition cohort, keeping the comparator aligned to source-intent definition retrieval.
- **Exact definition context**: Preserve exact definition lookup ordering when assembling `codebase_context` evidence, so diversification cannot displace the requested definition.

## [0.22.3] - 2026-08-02

### Changed

- **Canonical identity cleanup**: Standardized remaining user-facing defaults and development example copy to prefer `open-codebase-index` in docs and build artifacts, including architecture, contributor and troubleshooting guidance, native crate description, benchmark defaults, and host-neutral bundle banners. Legacy package, binary, manifest, storage, and dual-publication compatibility remains unchanged.

### Fixed

- **CI timing reliability**: Added explicit Git watcher readiness, replaced watcher startup sleeps with readiness synchronization, stopped forcing polling in config-refresh integration tests, retried file writes only when an event was not observed, and changed the 10k-node community performance gate to enforce a sub-second warm median plus a two-second cold/outlier ceiling.

## [0.22.2] - 2026-08-02

### Changed

- **Repository rename preparation**: Added validated repository URL overrides for staged package and host metadata, including package, Claude, and Codex repository fields, and made release metadata follow `GITHUB_REPOSITORY` before and after the planned GitHub rename.
- **Canonical repository identity**: Renamed the GitHub repository to `Helweg/open-codebase-index` and updated package metadata, host manifests, badges, installation commands, security links, troubleshooting links, and changelog comparisons while preserving legacy package, binary, storage, and tool compatibility.

## [0.22.1] - 2026-08-01

### Added

- **Two-tier retrieval quality gates**: Added a daily focused Ollama smoke evaluation and a weekly full-repository representative evaluation spanning TypeScript, Rust, Swift, and PHP, with manual tier selection, separate artifacts, and dataset-specific absolute budgets.

### Changed

- **Faster real-provider evaluation**: Scoped the four-query scheduled Ollama smoke gate to the relevant indexer, OpenCode adapter, and configuration source areas, retaining real semantic competition and all expected files while avoiding full-repository embedding on CPU-only GitHub runners.

### Fixed

- **Evaluation quality gate**: Replaced the retired GitHub Models fallback with a pinned local Ollama provider, refreshed stale smoke-dataset paths after the adapter and ranking refactors, explicitly scoped scheduled runs to the smoke dataset, and fail fast when CI reindexing produces no searchable vectors instead of reporting a misleading zero-quality score.

## [0.22.0] - 2026-08-01

### Added

- **Direct index CLI subcommand for MCP binary**: Added an `index` command to the shared MCP CLI entrypoint with `--project`, `--host`, `--config`, `--force`, `--estimate-only`, and `--verbose` options. The command shares indexing execution and lock handling with existing flows, writes diagnostics to `stderr`, fails on usage and runtime errors, and keeps MCP/eval/visualize modes intact.
- **Portable `code_communities` tool**: Added a graph-analysis tool across OpenCode, MCP, and Pi to expose call-graph communities and hub symbols. It performs label-propagation clustering, reports deterministic member summaries, and identifies hubs using distinct cross-community neighbors. It supports `branch`, `minSize`, `limit`, and `hubThreshold` and recomputes on demand from branch-local data.
- **Community coupling options for `code_communities`**: Added parity support for `minCoupling` and `couplingLimit` across OpenCode, MCP, and Pi, including representative coupling rendering and expanded host-parity test coverage.
- **Community-aware retrieval ranking**: Added deterministic, opt-in ranking that boosts exact symbol matches within the same in-scope call-graph community. The feature is branch-aware, disabled by default, and falls back to existing ranking when graph context is unavailable.

### Changed

- **Bounded file-level indexing batches** (#224): Changed-file scans now store only path, hash, and byte size before parsing and chunking. Embedding, call-graph extraction, and storage are processed in bounded batches with queue backpressure. Failed embeddings are persisted as versioned JSONL and retried from a bounded stream while preserving legacy JSON-array reads, branch catalogs, Git blame, duplicate-embedding reuse, and index visibility after interrupted runs.

## [0.21.0] - 2026-07-30

### Added

- **Host-neutral package identity**: Published `open-codebase-index` as the preferred package with both `open-codebase-index-mcp` and `opencode-codebase-index-mcp` binaries. The existing `opencode-codebase-index` package remains fully supported and is published from the same implementation.
- **Safe rename roadmap**: Documented the staged package, repository, compatibility, deprecation, storage, native-artifact, validation, and rollback plan for the transition to `open-codebase-index`.

### Changed

- **Host-neutral adapter architecture**: Isolated OpenCode, MCP, and Pi registration behind dedicated adapters, moved MCP CLI runtime behind its adapter, centralized portable tool-name contracts, and require explicit host context wherever runtime paths or behavior differ. Tool names, schemas, outputs, and host-specific aliases remain unchanged.
- **Portable project indexes across Git worktrees**: Project-owned paths are now persisted relative to the project root. Worktrees that inherit project configuration share the main checkout's index and reuse unchanged chunks and embeddings, while an explicit worktree-local project config keeps its index isolated. Existing project indexes with absolute stored paths require a one-time force rebuild.
- **Compatibility-aware release pipeline**: Package metadata and host manifests are staged per package identity, native artifacts remain stable, new installation examples prefer `open-codebase-index`, and release retries skip package versions already published.

## [0.20.1] - 2026-07-29

### Changed

- **Maintainable internal boundaries**: Split the TypeScript native facade, search and definition ranking, embedding batches, tool adapters and runtime, context packing and recovery, Git branch resolution, native Database bindings, and SQLite call-graph persistence into focused modules while preserving existing public APIs and behavior.
- **Focused documentation**: Reorganized the README into a concise entry point with dedicated installation, configuration, and tool-reference guides, and refreshed architecture, contribution, troubleshooting, and language-support documentation to match the current source tree.

### Fixed

- **Stable filesystem path identities** (#178): Canonicalize physical, symlinked, missing-descendant, case-insensitive, and Unicode-equivalent paths before comparing project ownership and index state, preventing duplicate identities and incomplete cleanup across equivalent checkout paths. Added cross-platform path-semantics CI coverage and bundled the pinned Unicode case-folding dependency with its license notice.
- **Watcher file-descriptor exhaustion** (#179): Fall back once from native file watching to polling after `EMFILE`, while preserving readiness, pending changes, restart behavior, asynchronous shutdown, and the native-watcher default.

## [0.20.0] - 2026-07-28

### Added

- **Battery-aware background indexing**: Added the opt-in `indexing.pauseBackgroundIndexingOnBattery` setting. On macOS, automatic startup and watcher-triggered indexing now waits for AC power, coalesces pending work into one update, and keeps manual `index_codebase` requests available. Power detection uses a five-second `pmset` timeout and fails open if the source cannot be determined.
- **Actionable effectiveness diagnostics**: Privacy-safe runtime metrics now include bounded per-route outcome, result-count, latency, and returned-token histograms. Scheduled quality evaluations retain public synthetic summary and per-query artifacts for 14 days, including failed runs.
- **Representative retrieval evaluation**: Added a versioned hand-labeled benchmark spanning TypeScript, Rust, Swift, and PHP with difficulty and intent axes, scoped filters, recovery expectations, strict negative cases, symbol-aware graded evidence, and per-query route, outcome, and recovery diagnostics.

### Changed

- **Maintained GitHub Actions runtime**: Updated JavaScript-based workflow actions to immutable Node.js 24 releases, including Release Drafter, checkout, artifact, setup, and script actions.
- **Broader agent routing hints** (#158): Common repository tasks such as fixing bugs, adding support, investigating failures, refactoring, and reviewing code now receive lightweight `codebase_context`-first guidance. Each matching user message emits the hint at most once, preventing repeated token overhead during tool-call loops. Exact identifier, direct-path, external, and unrelated operational requests remain unnudged.
- **Stronger retrieval quality gate**: The GitHub Models scheduled evaluation now requires at least 75% Hit@5 and 0.65 MRR@10, so the gate catches material retrieval regressions that the previous permissive floor allowed.
- **Source-aware context packs**: Conceptual agent context now prioritizes implementation files over documentation, tests, and fixtures unless the query explicitly asks for those paths, while preserving the underlying retrieval order within each evidence class.

### Fixed

- **Development dependency advisories**: Updated the pinned PostCSS and brace-expansion transitive dependencies to patched releases.
- **Exact definitions in large files**: Definition and implementation searches now rescue branch-scoped symbols from the uncapped symbol catalog when per-file embedding limits omit their semantic chunks, restoring exact lookup without increasing embedding volume.
- **Nested method definitions**: Symbol catalogs now recursively extract nested declarations independently of capped semantic chunks, migrate unchanged indexes without re-embedding content, and restore exact method lookup in large classes.
- **Evaluation artifact uploads**: Scheduled quality diagnostics now use a visible output directory so GitHub Actions uploads the generated summaries and per-query evidence on both successful and failed runs.
- **Silent branch switching by default** (#189): Branch changes no longer print directly to stdout. Opt-in branch diagnostics are recorded through the configured debug logger and remain available through `index_logs` when both `debug.enabled` and `debug.logBranch` are enabled.

## [0.19.1] - 2026-07-27

### Added

- **Plugin startup smoke coverage**: Added a bounded subprocess harness for empty, runtime-state-only, and package-marked non-git projects. It runs within the existing CI test job without additional native builds.

### Changed

- **Safer project marker detection**: Runtime-generated `.opencode` and `.codebase-index` directories no longer qualify as project markers, so they cannot enable background watching or indexing in otherwise empty directories.

### Fixed

- **OpenCode startup root handling** (#184): When selecting the OpenCode plugin root, prefer `worktree` only if it is a real Git repository. Non-git worktree values now correctly fall back to `directory` to avoid accidental indexing and watching from filesystem roots.

## [0.19.0] - 2026-07-27

### Added

- **Reliable opt-in MCP auto-indexing**: Added a process-scoped coordinator shared by Jcode, Codex, Claude, OpenCode, Pi, manual indexing, and file watchers. It tracks sanitized lifecycle/progress timestamps, skips healthy current indexes, coalesces concurrent work, bounds exponential lock retries and first-retrieval waits, refreshes stale indexes with the latest Indexer, and cancels retry work during shutdown while preserving multiprocess locks and home/project-marker safety. `autoIndex` remains `false` by default so retrieval never triggers paid embedding work without explicit opt-in.
- **Privacy-safe effectiveness metrics**: Added independent top-level opt-in, process-lifetime memory-only, schema-versioned fixed counters and histograms for repository tool routes, hosts, outcomes, recovery, result counts, latency, token budgets, returned-token estimates, exact-search handoffs, and scope relaxation across OpenCode, MCP, and Pi. The process-wide collector survives Indexer and config-watcher refreshes without repository or user identity dimensions, supports explicit reset, and has adversarial privacy, saturation, disabled-overhead, final-response, and error-path coverage.
- **Offline effectiveness evaluation**: Added deterministic synthetic fixtures and a no-network formatting report with equal `maxResults` and final-response token budgets across routes. Evidence is credited only when visible in returned text, and the oracle exact-search baseline emits only matching lines without arbitrary complete reads. The report states that fixed rankings and markers do not measure retrieval quality, latency, end-to-end agent success, causal impact, or production performance.
- **Intent-aware ranking evaluation**: Added a transparent fixed-candidate baseline comparison for evidence recall@3 and MRR across exact and Unicode-normalized definitions, test/docs/config/call-flow queries, duplicate evidence, file diversity, and a conceptual-search guardrail.

### Changed

- **Exact-search handoffs**: Metadata-only semantic discovery and conceptual context packs now return bounded, result-derived symbol suggestions for exact usage or exhaustive-match searches, with handoffs included in context token-budget accounting across OpenCode, MCP, and Pi.
- **Automatic branch and PR index preparation**: `pr_impact` now safely materializes and indexes missing branch or pull-request commits in isolated hook-disabled worktrees, verifies commit-aware fork-specific catalogs, and reuses or replaces indexes without changing the caller's worktree.
- **Global knowledge-base reuse**: Global indexes now reuse identical knowledge-base chunks across projects instead of re-embedding them for each project catalog, while keeping project-owned source chunks isolated.
- **Name-based call graph routing**: Callers, callees, and dependency paths now resolve unique symbol names automatically across native OpenCode, MCP, Pi, and `codebase_context`. Duplicate names return bounded candidate locations with optional file-path disambiguators, while `symbolId` remains an optional compatibility escape hatch.
- **Self-recovering context lookup**: `codebase_context` now retries empty scoped searches without file filters, retries inferred symbol text after definition-style misses, reports bounded recovery metadata, and keeps all fallback responses within the requested token budget across MCP, native OpenCode, Pi, and evaluation.
- **Intent-aware local ranking**: Semantic and hybrid search now strongly promote exact NFKC/case-normalized authoritative definitions, interpret definition/implementation/test/docs/config/call-flow wording, demote imports, wrappers, fixtures, generated/vendor copies unless requested, remove nested duplicate chunks, diversify useful files, preserve conceptual retrieval strength, and keep stable ties.
- **Scoped external reranking**: Directory, file-type, chunk-type, and blame filters now run before external reranking. Only already-scoped candidates and their exact indexed line ranges can be sent, while intent classification and evidence-class ordering remain deterministic and local.

## [0.18.1] - 2026-07-26

### Fixed

- **CommonJS package import**: Bundle the ESM-only OpenCode plugin dependency into CommonJS artifacts so the advertised `require("opencode-codebase-index")` entry point works in clean installations, and regression-test both published module formats during every TypeScript build.

## [0.18.0] - 2026-07-26

### Added

- **Ollama model discovery**: Added support for arbitrary local embedding models by reading their capabilities, dimensions, and context length from the Ollama API at runtime.
- **Swift language support**: Added Tree-sitter semantic parsing, nested symbols, source ranges, and case-sensitive call graph extraction for Swift.
- **PHP 8.x coverage**: Expanded semantic chunking and call graph regression coverage for PHP 8.0 through supported PHP 8.5 syntax, and updated `tree-sitter-php` to 0.24.2.
- **C and C++ call graphs**: Added Tree-sitter extraction for direct, member, and qualified calls, constructors, includes, and namespace imports.
- **Metal Shading Language**: Added default `.metal` discovery, semantic chunks for Metal declarations, and direct, template, member, and qualified call extraction.

### Fixed

- **Language-aware call graph lookup**: Preserve case-sensitive caller and path queries for Swift, C, C++, Metal, and other case-sensitive languages while retaining case-insensitive matching for PHP and Apex.
- **Ollama upgrade safety**: Keep built-in `:latest` model names compatible with existing indexes, bound embedding requests with a timeout, and reject malformed or dimensionally invalid vectors.
- **PHP call graph resolution**: Resolve same-file PHP function and constructor calls case-insensitively, disambiguate function and class name collisions by call type, and refresh cached PHP call edges after resolution upgrades.
- **Git worktree index isolation**: Keep project indexes local to each worktree while continuing to inherit project configuration from the main checkout, preventing cross-worktree index mutations and stale absolute paths.

## [0.17.1] - 2026-07-25

### Fixed

- **Published MCP CLI startup**: Keep `tiktoken` external to the ESM bundle so the installed `opencode-codebase-index-mcp` executable no longer crashes with `__dirname is not defined`; every TypeScript build now smoke-tests the built ESM CLI.

## [0.17.0] - 2026-07-25

### Added

- **Agent-facing retrieval evaluation**: Added a versioned `codebase_context` golden dataset, `npm run eval:agent`, and per-query route metadata for measuring definition routing and conceptual discovery.
- **Token-budgeted context packs**: Added deterministic overlapping-result deduplication and cross-file evidence selection with configurable 128-4000 token response budgets across native OpenCode, MCP, and Pi clients.
- **Context efficiency gates**: Added returned-token, duplicate-candidate, file-diversity, and quality-per-1,000-token evaluation metrics with configurable CI thresholds.

### Changed

- **Automatic definition routing**: `codebase_context` now conservatively infers unambiguous symbol names from definition-style questions before falling back to conceptual search, using shared routing across native OpenCode, MCP, Pi, and evaluation.
- **Large-file retrieval coverage**: Files exceeding `maxChunksPerFile` now retain representative chunks from across the file instead of silently indexing only the beginning.
- **Location-first context details**: Definition and conceptual routes now return compact locations rather than full source bodies, deduplicate overlapping evidence, diversify results across files, and report why candidates were omitted.
- **Hard token caps**: Context budgets are enforced with the `cl100k_base` tokenizer, including Unicode-safe compaction, so agent harnesses can bound retrieval responses before requesting exact source.

### Fixed

- **Concurrent lock recovery**: Hardened crashed-owner index lock reclamation so concurrent recovery attempts publish a single valid lock without losing the winning candidate.
- **Packed-context edge cases**: Preserve valid Unicode and report zero selected results when even one evidence item cannot fit the requested token budget.

## [0.16.0] - 2026-07-24

### Added

- **Unified agent context gateway**: Added the `codebase_context` MCP and Pi tool as the preferred first step for repository questions, routing conceptual discovery, authoritative symbol definitions, and call-graph paths through one low-friction interface.
- **Cross-client tool adoption**: Added native Codex session guidance, skill/default-prompt updates, and Pi pre-agent routing guidance so Jcode, OpenCode, Codex, and Pi agents select codebase tools before broad shell search or file reads.

### Changed

- **Self-routing MCP guidance**: Reworked server instructions and tool descriptions around a staged, client-neutral workflow: check readiness, retrieve lightweight context, locate definitions or graph paths, then use full-content search or exact grep only when needed.
- **Client plugin metadata**: Aligned Codex and Claude Code marketplace manifests with the package release version so clients can discover and refresh the updated integration guidance.

### Fixed

- **Jcode MCP argument compatibility**: Treat explicit JSON `null` values for optional MCP arguments as omitted values across search, definition, graph, PR-impact, and index tools.
- **Embedding-provider outages**: Keep `codebase_search` and `codebase_peek` operational through BM25 keyword fallback when query embedding generation is temporarily unavailable, with full keyword weighting and actionable diagnostics.

## [0.15.0] - 2026-07-24

### Added

- **First-class Jcode integration**: Added the `jcode` MCP host mode, neutral `.codebase-index/` storage, legacy OpenCode state fallback, automated host-path coverage, and global multi-repository setup guidance for Jcode v0.56.0 and newer.

### Changed

- **Node.js runtime requirement**: Raised the supported Node.js version from 18 to 20 to use patched runtime dependencies.

### Fixed

- **Multiprocess index safety**: Serialized index mutations across processes with canonical-path leases, kept cold readers non-mutating, hardened atomic vector and BM25 publication, and added recovery for incomplete or crashed publications.
- **Parser-backed source discovery**: Added `.mts`, `.cts`, `.cxx`, `.hxx`, and `.cs` to the default include patterns.

### Security

- **Dependency vulnerabilities**: Updated vulnerable runtime and development dependency chains, including Hono, `@hono/node-server`, `body-parser`, `fast-uri`, `brace-expansion`, `js-yaml`, and Pi's shrinkwrapped dependencies. `npm audit` now reports zero vulnerabilities.

## [0.14.0] - 2026-07-08

### Added

- **Bash call graph support**: Added tree-sitter call extraction for Bash scripts so shell functions and invocations participate in call graph indexing.
- **Git blame metadata**: Added git blame details to indexed chunks so search results can include authorship and recency context.

### Fixed

- **Pi call graph output**: Aligned Pi call graph formatting with the host adapters.
- **Bash parser linting**: Resolved Rust clippy warnings in the Bash parser merge guard.

## [0.13.2] - 2026-07-04

### Fixed

- **Local plugin development**: Added `npm run dev:link-mcp` so this repository checkout can provide the local `opencode-codebase-index-mcp` bin expected by the standard `npx --package opencode-codebase-index ...` MCP command, without changing the published Codex/Claude manifests.
- **MCP install docs**: Updated MCP examples to use the published-package `npx -y --package opencode-codebase-index opencode-codebase-index-mcp ...` form and clarified that MCP runtime dependencies ship with the package.

## [0.13.1] - 2026-07-03

### Fixed

- **Codex and Claude MCP startup**: Recognize npm `.bin` symlink launches as the CLI entrypoint so `npx --package opencode-codebase-index opencode-codebase-index-mcp --host ...` starts the MCP server instead of exiting before handshake.

## [0.13.0] - 2026-07-01

### Added

- **Temporal call graph visualization**: Added the `index_visualize` tool, `/visualize` slash command, and `npm run visualize` CLI shortcut for generating a self-contained browser HTML view of recent change lenses, module topology, symbol exploration, hotspots, and cycles (#120).
- **First-class Codex integration**: Added Codex plugin marketplace metadata, skill guidance, session hook guidance, and an MCP manifest so Codex can install and run the package as a plugin (#121).
- **First-class Claude Code integration**: Added Claude Code plugin metadata, inline MCP server configuration, and host-specific installation documentation so Claude Code sessions can use the same MCP tools and skill guidance (#139).
- **First-class Pi integration**: Added a Pi extension and package metadata exposing semantic search, indexing, call graph, PR impact, and knowledge-base tools through Pi's native tool interface (#139).
- **Host-native storage paths**: Added Codex/Pi neutral `.codebase-index/` paths and Claude Code `.claude/` paths, with fallback to legacy OpenCode state when host-native state is absent.

### Fixed

- **Codex marketplace install**: Run the Codex MCP server through the published npm CLI via `npx` so git marketplace installs no longer depend on gitignored local `dist/` artifacts (#140).
- **Claude marketplace install**: Run the Claude Code MCP server through the published npm CLI via `npx` so git plugin installs no longer depend on gitignored local `dist/` artifacts.
- **Watcher reindexing**: Run file-watch reindexing in the background while keeping reindex jobs serialized, avoiding blocking watcher callbacks without allowing unsafe concurrent rebuilds.
- **Codex legacy rebuilds**: Preserve legacy local force rebuild behavior for Codex host mode.

## [0.12.0] - 2026-06-22

### Added
- **PR impact analysis**: Added the `pr_impact` tool, `/pr-impact` slash command, and native call-graph reachability/community analysis so PRs can be ranked by affected symbols, hub nodes, and optional concurrent-PR conflicts (#128).
- **Opt-in OMO CodeGraph routing hints**: Added `search.routingGraphHandoffHints` plus command routing updates so conceptual discovery can hand off to graph/path tools after semantic lookup identifies the right symbols (#130).

### Fixed
- **Exported TS/JS symbol indexing**: Restored call-graph symbol persistence for exported declarations so `call_graph`, `call_graph_path`, and `pr_impact` work correctly on fresh indexes (#132).

### Security
- **Dependency hardening**: Bumped `js-yaml` to 4.2.0 and the transitive `hono` override to 4.12.25 to close shipped dependency vulnerabilities (#127, #131).

## [0.11.0] - 2026-06-16

### Added
- Shortest-path queries between symbols in call graph (`e5f9046`).
- Extract inheritance and implements relationships in call graph (#118, `b12ff6b`).
- Confidence metadata on call graph edges (`af29b8a`).

### Changed
- Apply rustfmt formatting fixes in `db.rs` (`26e0d2b`).

### Fixed
- Reject ambiguous source/target names in path queries (`a30a09c`).
- Prevent fabricated paths through ambiguous intermediate edges (`1102072`).
- Avoid ambiguous target resolution in BFS path queries (`12f1d19`).
- Resolve clippy lints in BFS path reconstruction and Rust code (`ab2e325`, `933ddf1`).
- Restore `@opencode-ai/plugin` version pin (`ca0fdee`).

### Security
- Bump `vite` 8.0.16 / `esbuild` 0.28.1 overrides (`20a10c4`).

## [0.10.0] - 2026-06-05

### Added
- **Developer role for routing hints**: Support `developer` role for routing hint messages via `search.routingHintRole` config option (#102).

### Fixed
- **Multi-project index collision**: Resolved index collisions when multiple projects are open by using per-directory Indexer map keyed by worktree root (#108).
- **Watcher EPERM flood**: Prevent watcher from recursing into OS-restricted directories that cause permission error storms (#109).
- **CodeQL security findings**: Fully break taint chains from `apiKey` to error logs and resolve 6 GitHub CodeQL security findings (#105).

## [0.9.0] - 2026-05-31

### Added
- **GDScript language support**: Added tree-sitter semantic parsing, file discovery (`.gd`), and call-graph extraction for GDScript (#94).
- **MATLAB indexing support**: Added tree-sitter semantic parsing and file discovery for MATLAB (`.m`). MATLAB is opt-in via `additionalInclude` because `.m` conflicts with Objective-C on Apple codebases (#91).
- **MATLAB call graph support**: Added query-based call extraction for MATLAB direct function calls and dotted method/package calls, enabled `.m` files in the `call_graph` indexing path, and documented the MATLAB indexing/function-call ambiguity in tests (#91).

### Changed
- **Subsystem module splits**: Split large config, embeddings, eval, MCP, watcher, git, tools, routing, and utility modules into smaller focused files while preserving public entrypoints (#92).
- **AI slop removal**: Trimmed redundant comments and small wrapper noise across config, eval, runtime, indexer, tools, and utils with behavior-neutral refactors (#93).
- **Remove SiliconFlow default**: The custom reranker no longer falls back to a Chinese endpoint (`api.siliconflow.cn`). A `baseUrl` is now required for the `custom` reranker provider. README examples updated to use Cohere and generic env-var placeholders.

### Fixed
- **SSRF protection for custom embedding provider**: Custom provider URLs are now validated against cloud metadata endpoints (169.254.x.x, metadata.google.internal) and non-HTTP protocols to prevent server-side request forgery via malicious config files.
- **Knowledge base path restrictions**: `add_knowledge_base` now blocks sensitive system directories (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `/var/run`, `/var/log`) and home dotdirs (`.ssh`, `.gnupg`, `.aws`, `.config/gcloud`, `.docker`, `.kube`). Symlinks are resolved before checking.
- **Google API key moved to header**: The Google embedding provider now sends the API key via the `x-goog-api-key` header instead of a URL query parameter, preventing credential exposure in logs and proxies.
- **Error response truncation**: All embedding providers now truncate error response bodies to 500 characters, preventing reflection of potentially sensitive data from misconfigured or malicious endpoints.
- **Config and eval loading hardening**: File-specific parse/shape errors, knowledge-base/include path rebasing fixes, and malformed eval summary coverage (#92).
- **Command and indexer diagnostics**: Surface command file read failures and warn-level cache recovery details for corrupted persisted state (#92).
- **`additionalInclude` dedup filter removal**: User-supplied globs that matched default include patterns were silently stripped; the filter is now removed so `additionalInclude` correctly extends defaults (#91).
- **npm audit vulnerabilities**: Remediated vulnerable transitive dependencies (#99).

## [0.8.1] - 2026-05-22

### Changed
- **Release metadata alignment**: Reconciled the post-`v0.8.0` shipped delta so the changelog and release metadata match the fixes that landed after the `v0.8.0` tag.

### Fixed
- **Atomic file-hash cache writes**: `Indexer.atomicWriteSync()` now recreates missing parent directories before writing `file-hashes.json.tmp`, preventing `ENOENT` crashes after the index directory has been removed.

## [0.8.0] - 2026-05-14

### Added
- **Git worktree fallback and reuse**: Fresh git worktrees now inherit the main repository's project-scoped `.opencode` config and index when no local worktree state exists, including matching eval-path and knowledge-base handling.
- **Apex semantic parsing**: Added tree-sitter-based semantic chunking for Salesforce Apex source files (`.cls` and `.trigger`) via the [`tree-sitter-sfapex`](https://github.com/aheber/tree-sitter-sfapex) grammar. Recognizes class, interface, enum, method, constructor, and trigger declarations with leading JavaDoc-style block comments attached to their target chunks. Anonymous Apex (`.apex`), SOQL, and SOSL standalone files are out of scope.
- **Apex call graph extraction**: Method invocations, constructor calls (`new MyClass(...)`), and instance/static method calls are extracted for the `call_graph` tool. Apex is case-insensitive at the language level, so callee names are normalized to lowercase during extraction (matching the existing PHP behavior). Apex has no imports — namespaces are referenced via fully qualified names — so no `Import` edges are produced.
- **Zig language support**: Added tree-sitter semantic parsing, file discovery, and call-graph extraction for `.zig` files.
- **New slash commands**: Added `/peek` for lightweight location-first discovery and `/reindex` as a full rebuild shortcut.

### Changed
- **Ollama oversized-input handling**: Built-in Ollama embeddings now use pooled multi-part requests, broader context-length detection, and progressive retry/backoff behavior for oversized inputs.
- **Release documentation and support guidance**: Aligned maintainer guidance, support policy, and release workflow docs with the protected-branch release process used for `v0.8.0`.

### Fixed
- **Index reset and cleanup hardening**: Fixed shared/global rebuild flows, SQLite corruption recovery, stale chunk ownership cleanup, and related rebuild-state edge cases across project and worktree setups.
- **Windows build and test reliability**: Fixed Windows-native build/test failures with explicit database/indexer cleanup, portable path handling, and cross-platform native pretest scripting.
- **Database close lifecycle**: Hardened `Database.close()` so use-after-close fails fast instead of silently swapping to an in-memory SQLite connection.
- **Semantic search and rebuild cleanup**: Restored identifier fallback in semantic search and rebuilt cleanup paths from SQLite-backed state without relying on unsafe native remove flows.

## [0.7.0] - 2026-04-14

### Added
- **Knowledge base support**: Added `add_knowledge_base`, `list_knowledge_bases`, and `remove_knowledge_base` tools to manage external document folders indexed alongside the project
- **Reranking with SiliconFlow**: Added `BAAI/bge-reranker-v2-m3` reranking support via SiliconFlow API for improved search result quality
- **Routing hints for local discovery**: Added dynamic routing hints so local search can steer retrieval toward more relevant code paths before semantic reranking
- **TXT/HTML file support**: Added `*.txt`, `*.html`, `*.htm` to default include patterns for document indexing
- **Config merging**: Global and project configs are now merged, allowing shared provider settings at global level and knowledge base paths at project level
- **Hidden file exclusion**: Files and folders starting with `.` are now excluded from indexing and file watching
- **Build folder exclusion**: Folders containing "build" in their name (e.g., `build`, `mingwBuildDebug`) are now excluded from indexing and file watching
- **additionalInclude config**: Added new config option to extend default file patterns without replacing them
- **Eval diversity quality gates**: Added raw and distinct top-k diversity metrics, budgets, and regression coverage for eval runs and reranker benchmarking

### Changed
- **Default verbose=false**: Changed `/index` command default to `verbose=false` to reduce token consumption
- **Dependency hardening**: Added targeted npm overrides and refreshed lockfile resolution to keep vulnerable transitive packages patched in release builds

### Fixed
- **Knowledge base refresh behavior**: Adding or removing knowledge bases now rebuilds the shared in-memory indexer immediately instead of requiring a restart
- **Watcher-triggered reindexing**: Restored automatic reindexing on file changes so watched projects and attached knowledge bases stay current during a live session
- **Parser and call-graph stability**: Fixed recursion-limit and segmentation-fault regressions, removed unsupported parent traversal paths, and improved PHP method-call extraction reliability
- **Plugin/runtime packaging**: Kept `@opencode-ai/plugin` available at runtime by shipping it as a dependency instead of relying on dev-only installation
- **Eval workflow rate limiting**: Throttled GitHub Models quality runs to avoid rate-limit failures in the release verification pipeline

## [0.6.1] - 2026-03-29

### Added
- **Custom provider batch caps**: Added `customProvider.maxBatchSize` / `max_batch_size` support so OpenAI-compatible embedding servers can cap inputs per `/embeddings` request
- **Environment placeholders in config**: Added `{env:VAR_NAME}` placeholder support for string config values so secrets and endpoints can be supplied from the environment instead of committed files

### Changed
- **Release documentation alignment**: Updated release metadata to publish the post-`v0.6.0` config improvements as `v0.6.1`

## [0.6.0] - 2026-03-28

### Added
- **Evaluation harness**: First-class eval CLI, golden datasets, budgets, compare mode, run artifacts, and smoke/quality workflows for measuring retrieval quality over time
- **Implementation lookup workflow**: Added a dedicated definition/implementation retrieval path across the CLI, plugin tools, MCP server, indexer, and tests for faster code lookup by intent
- **Cross-repo benchmarking**: Added a benchmark runner with ripgrep and ast-grep baselines plus reproducible benchmarking documentation and golden datasets for external repos
- **Release automation guardrails**: Added Release Drafter automation and CI enforcement for release-category and semver labels on pull requests
- **Contributor language-support guide**: Added an agent-ready guide for extending semantic parsing and call-graph support to new languages
- **PHP language support**: Added semantic parsing, chunking, and call-graph extraction for PHP, including fixtures and tests for constructors, imports, method calls, and simple calls

### Changed
- **Evaluation CI strategy**: Split the default GitHub Models quality gate from explicit external-provider budget checks and documented the active CI budget paths
- **Documentation refresh**: Reorganized contributor and maintenance docs, expanded evaluation and benchmarking guidance, and updated README benchmark snapshots and workflow references

### Fixed
- **Release Drafter permissions**: Restored draft-release updates so release automation can keep draft notes current
- **Eval/CI correctness**: Closed CI gating gaps, normalized baseline paths, and pinned the Rust toolchain action input used by CI
- **Benchmark auditability**: Fixed scoped ast-grep metric accounting and dataset/result mutability issues in the benchmark runner and reporting flow
- **Supply-chain hardening**: Tightened dependency and repository security posture, including stronger git/worktree handling coverage in tests
- **Native test reliability**: `test:run` and `test:coverage` now rebuild the native module first so newly added parser/call-graph language support is exercised against a current binary during release verification

## [0.5.2] - 2026-03-21

### Added
- **Call graph extraction and query**: Tree-sitter query-based extraction of function calls, method calls, constructors, and imports across 5 languages (TypeScript/JavaScript, Python, Go, Rust)
- **`call_graph` tool**: Query callers or callees of any function/method with branch-aware filtering
- **DB schema v2**: `symbols`, `call_edges`, and `branch_symbols` tables with full CRUD, GC, and batch operations
- **Same-file call resolution**: Automatically resolves call edges to symbols defined in the same file during indexing
- **`/call-graph` slash command**: Added command support for call graph workflows

### Changed
- **Documentation updates**: Expanded README, CHANGELOG, and skill guide to document call graph usage and behavior

### Fixed
- **Missing `call_graph` export**: The `call_graph` tool was not exported from the plugin entry point — now available to OpenCode users
- **JavaScript call extraction routing**: JavaScript now uses a dedicated query file instead of TypeScript query routing
- **Caller output context**: Caller results now include caller symbol/file context for clearer navigation
- **Call graph consistency/integrity**: Improved branch filtering and database integrity handling for call graph data

## [0.5.1] - 2026-03-01

### Added
- **Custom embedding provider**: Support for any OpenAI-compatible embedding endpoint (`custom` provider with `baseUrl`, `model`, `dimensions` config). Works with llama.cpp, vLLM, text-embeddings-inference, LiteLLM, etc.

### Fixed
- **Critical: infinite recursion on stale lock file**: When a stale `indexing.lock` existed from a crashed session, `initialize()` entered infinite recursion via `recoverFromInterruptedIndexing()` → `healthCheck()` → `ensureInitialized()` → `initialize()`, causing 70GB+ memory usage and OOM. Recovery now runs after store/database initialization.
- **Relative path storage**: Index now stores relative paths for project portability. Detects and warns about legacy absolute-path indexes.
- **MCP status prompt**: Removed empty args schema from status prompt that caused validation errors

### Changed
- **Changelog and README**: Fixed bullet formatting, added platform support table

## [0.5.0] - 2026-02-23

### Added
- **MCP server**: Standalone MCP server (`opencode-codebase-index-mcp` CLI) exposing all 8 tools and 4 prompts over stdio transport, enabling integration with Cursor, Claude Code, and Windsurf
- **Crash-safe indexing**: Lock file and atomic writes prevent index corruption from interrupted indexing sessions, with automatic recovery on next run
- **Git worktree support**: Branch detection now works correctly in git worktrees by resolving `.git` file pointers to the actual git directory
- **Index metadata contract**: Stores embedding provider, model, and dimensions in the database; blocks searches against incompatible indexes with clear error messages and `force=true` rebuild instructions
- **Google `gemini-embedding-001` model**: Support for Google's latest embedding model with Matryoshka truncation (3072D → 1536D) and task-specific embeddings (`CODE_RETRIEVAL_QUERY` / `RETRIEVAL_DOCUMENT`)
- **Google batch embedding**: Batch requests up to 20 texts per API call via `batchEmbedContents` endpoint
- **Compatibility warnings**: Provider mismatch (same model + dimensions) now logs a warning instead of forcing a rebuild
- **Windows support**: Native binaries now build on Windows MSVC across all 5 platform targets (macOS x86/ARM, Linux x86/ARM, Windows x86)

### Changed
- **Embedding API split**: `embed()` replaced by `embedQuery()` and `embedDocument()` to support task-specific embeddings (Google)
- **Type-safe embedding models**: `EMBEDDING_MODELS` constant as single source of truth; `EmbeddingProvider`, `EmbeddingModelName`, and related types derived at compile time
- **Google default model**: Updated from deprecated `text-embedding-004` to `text-embedding-005`
- **Tool formatting**: Extracted all formatting functions from `src/tools/index.ts` to `src/tools/utils.ts`
- **Exhaustive provider check**: `createEmbeddingProvider` uses `never` exhaustive check instead of default branch
- **ESM compatibility**: Build config adds `createRequire` shim for ESM entry points

### Fixed
- **SQLite bind parameter limit**: `get_missing_embeddings` and `get_embeddings_batch` now batch `IN (...)` queries to stay under `SQLITE_MAX_VARIABLE_NUMBER` (999) — fixes crash on large codebases (thanks @zb1749)
- **Google embedding API endpoints**: Corrected single and batch request URLs
- **Index compatibility on force rebuild**: `clearIndex()` now deletes stale index metadata so provider changes take effect
- **Search/findSimilar initialization**: Both now call `ensureInitialized()` before compatibility check
- **Windows MSVC build**: Disabled usearch `simsimd` feature on Windows — MSVC lacks `_mm512_reduce_add_ph` intrinsic. Pinned usearch to 2.23.0 to avoid 2.24.0 `MAP_FAILED` regression. Committed `Cargo.lock` for reproducible CI builds.

## [0.4.1] - 2025-01-19

### Added
- **`requireProjectMarker` config option**: Prevents plugin from hanging when opened in non-project directories like home. When `true` (default), requires a project marker (`.git`, `package.json`, `Cargo.toml`, etc.) to enable file watching and auto-indexing.

### Fixed
- Plugin no longer hangs when OpenCode is opened in home directory or other large non-project directories

## [0.4.0] - 2025-01-18

### Added
- **`find_similar` tool**: Find code similar to a given snippet for duplicate detection, pattern discovery, and refactoring prep. Paste code and find semantically similar implementations elsewhere in the codebase.
- **`codebase_peek` tool**: Token-efficient semantic search returning metadata only (file, line, name, type) without code content. Saves ~90% tokens compared to `codebase_search` for discovery workflows.

## [0.3.2] - 2025-01-18

### Fixed
- Rust code formatting (cargo fmt)
- CI publish workflow: use Node 24 + npm OIDC trusted publishing (no token required)

## [0.3.1] - 2025-01-18

### Added
- **Query embedding cache**: LRU cache (100 entries, 5min TTL) avoids redundant API calls for repeated searches
- **Query similarity matching**: Reuses cached embeddings for similar queries (Jaccard similarity ≥0.85)
- **Batch metadata lookup**: `VectorStore.getMetadata()` and `getMetadataBatch()` for efficient chunk retrieval
- **Parse timing metrics**: Tracks `parseMs` for tree-sitter parsing duration
- **Query cache stats**: Separate tracking for exact hits, similar hits, and misses

### Changed
- BM25 keyword search now uses `getMetadataBatch()` - O(n) instead of O(total) for result metadata lookup

### Fixed
- Remove console output from Logger (was leaking to stdout)
- Record embedding API metrics for search queries (previously only tracked during indexing)
- Record embedding API metrics during batch retries

## [0.3.0] - 2025-01-16

### Added
- **Language support**: Java, C#, Ruby, Bash, C, and C++ parsing via tree-sitter
- **CI improvements**: Rust caching, `cargo fmt --check`, `cargo clippy`, and `cargo test` in workflows
- **/status command**: Check index health and provider info
- **Batch operations**: High-performance bulk inserts for embeddings and chunks (~10-18x speedup)
- **Auto garbage collection**: Configurable automatic cleanup of orphaned embeddings/chunks
- **Documentation**: ARCHITECTURE.md, TROUBLESHOOTING.md, comprehensive AGENTS.md

### Changed
- Upgraded tree-sitter from 0.20 to 0.24 (new LANGUAGE constant API)
- Optimized `embedBatch` for Google and Ollama providers with Promise.all
- Enhanced skill documentation with filter examples

### Fixed
- Node version consistency in publish workflow (Node 24 → Node 22)
- Clippy warnings in Rust code

## [0.2.1] - 2025-01-10

### Fixed
- Rate limit handling and error messages
- TypeScript errors in delta.ts

## [0.2.0] - 2025-01-09

### Added
- **Branch-aware indexing**: Embeddings stored by content hash, branch catalog tracks membership
- **SQLite storage**: Persistent storage for embeddings, chunks, and branch catalog
- **Slash commands**: `/search`, `/find`, `/index`, `/status` registered via config hook
- **Global config support**: `~/.config/opencode/codebase-index.json`
- **Provider-specific rate limiting**: Ollama has no limits, GitHub Copilot has strict limits

### Changed
- Migrated from JSON file storage to SQLite database
- Improved rate limit handling for GitHub Models API (15 req/min)

## [0.1.11] - 2025-01-07

### Added
- Community standards: LICENSE, Code of Conduct, Contributing guide, Security policy, Issue templates

### Fixed
- Clippy warnings and TypeScript type errors

## [0.1.10] - 2025-01-06

### Added
- **F16 quantization**: 50% memory reduction for vector storage
- **Dead-letter queue**: Failed embedding batches are tracked for retry
- **JSDoc/docstring extraction**: Comments included with semantic nodes
- **Overlapping chunks**: Improved context continuity across chunk boundaries
- **maxChunksPerFile config**: Control token costs for large files
- **semanticOnly config**: Only index functions/classes, skip generic blocks

### Changed
- Moved inverted index from TypeScript to Rust native module (performance improvement)

### Fixed
- GitHub Models API for embeddings instead of Copilot API

## [0.1.9] - 2025-01-05

### Fixed
- Use GitHub Models API for embeddings instead of Copilot API

## [0.1.8] - 2025-01-04

### Fixed
- Only export default plugin to prevent OpenCode loader crash
- Downgrade to zod v3 to match OpenCode SDK version

## [0.1.3] - 2025-01-02

### Changed
- Use Node.js 24 for npm 11+ trusted publishing support
- Externalize @opencode-ai/plugin to prevent runtime conflicts

### Fixed
- ESM output as main entry for Bun/OpenCode compatibility
- Native binding loading in CJS context

## [0.1.1] - 2025-01-01

### Added
- CI/CD workflows for testing and publishing
- Comprehensive README with badges, diagrams, and examples

### Fixed
- NAPI configuration for OIDC trusted publishing

## [0.1.0] - 2024-12-30

### Added
- **Initial release**
- Semantic codebase indexing with tree-sitter parsing
- Vector similarity search with usearch (HNSW algorithm)
- Hybrid search combining semantic + BM25 keyword matching
- Support for TypeScript, JavaScript, Python, Rust, Go, JSON
- Multiple embedding providers: GitHub Copilot, OpenAI, Google, Ollama
- Incremental indexing with file hash caching
- File watcher for automatic re-indexing
- OpenCode tools: `codebase_search`, `index_codebase`, `index_status`, `index_health_check`

[Unreleased]: https://github.com/Helweg/open-codebase-index/compare/v0.38.2...HEAD
[0.38.2]: https://github.com/Helweg/open-codebase-index/compare/v0.38.1...v0.38.2
[0.38.1]: https://github.com/Helweg/open-codebase-index/compare/v0.38.0...v0.38.1
[0.38.0]: https://github.com/Helweg/open-codebase-index/compare/v0.37.2...v0.38.0
[0.37.2]: https://github.com/Helweg/open-codebase-index/compare/v0.37.1...v0.37.2
[0.37.1]: https://github.com/Helweg/open-codebase-index/compare/v0.37.0...v0.37.1
[0.37.0]: https://github.com/Helweg/open-codebase-index/compare/v0.36.3...v0.37.0
[0.36.3]: https://github.com/Helweg/open-codebase-index/compare/v0.36.2...v0.36.3
[0.36.2]: https://github.com/Helweg/open-codebase-index/compare/v0.36.1...v0.36.2
[0.36.1]: https://github.com/Helweg/open-codebase-index/compare/v0.36.0...v0.36.1
[0.36.0]: https://github.com/Helweg/open-codebase-index/compare/v0.35.3...v0.36.0
[0.35.3]: https://github.com/Helweg/open-codebase-index/compare/v0.35.2...v0.35.3
[0.35.2]: https://github.com/Helweg/open-codebase-index/compare/v0.35.1...v0.35.2
[0.35.1]: https://github.com/Helweg/open-codebase-index/compare/v0.35.0...v0.35.1
[0.35.0]: https://github.com/Helweg/open-codebase-index/compare/v0.34.0...v0.35.0
[0.31.0]: https://github.com/Helweg/open-codebase-index/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/Helweg/open-codebase-index/compare/v0.29.1...v0.30.0
[0.29.1]: https://github.com/Helweg/open-codebase-index/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/Helweg/open-codebase-index/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/Helweg/open-codebase-index/compare/v0.27.0...v0.28.0
[0.22.2]: https://github.com/Helweg/open-codebase-index/compare/v0.22.1...v0.22.2
[0.22.1]: https://github.com/Helweg/open-codebase-index/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/Helweg/open-codebase-index/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/Helweg/open-codebase-index/compare/v0.20.1...v0.21.0
[0.20.1]: https://github.com/Helweg/open-codebase-index/compare/v0.20.0...v0.20.1
[0.20.0]: https://github.com/Helweg/open-codebase-index/compare/v0.19.1...v0.20.0
[0.19.1]: https://github.com/Helweg/open-codebase-index/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/Helweg/open-codebase-index/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/Helweg/open-codebase-index/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/Helweg/open-codebase-index/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/Helweg/open-codebase-index/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/Helweg/open-codebase-index/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/Helweg/open-codebase-index/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/Helweg/open-codebase-index/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/Helweg/open-codebase-index/compare/v0.13.2...v0.14.0
[0.13.2]: https://github.com/Helweg/open-codebase-index/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/Helweg/open-codebase-index/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/Helweg/open-codebase-index/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/Helweg/open-codebase-index/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/Helweg/open-codebase-index/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/Helweg/open-codebase-index/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/Helweg/open-codebase-index/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/Helweg/open-codebase-index/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/Helweg/open-codebase-index/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/Helweg/open-codebase-index/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/Helweg/open-codebase-index/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Helweg/open-codebase-index/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/Helweg/open-codebase-index/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/Helweg/open-codebase-index/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Helweg/open-codebase-index/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Helweg/open-codebase-index/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Helweg/open-codebase-index/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/Helweg/open-codebase-index/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/Helweg/open-codebase-index/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Helweg/open-codebase-index/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/Helweg/open-codebase-index/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Helweg/open-codebase-index/compare/v0.1.11...v0.2.0
[0.1.11]: https://github.com/Helweg/open-codebase-index/compare/v0.1.10...v0.1.11
[0.1.10]: https://github.com/Helweg/open-codebase-index/compare/v0.1.9...v0.1.10
[0.1.9]: https://github.com/Helweg/open-codebase-index/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/Helweg/open-codebase-index/compare/v0.1.3...v0.1.8
[0.1.3]: https://github.com/Helweg/open-codebase-index/compare/v0.1.1...v0.1.3
[0.1.1]: https://github.com/Helweg/open-codebase-index/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Helweg/open-codebase-index/releases/tag/v0.1.0
