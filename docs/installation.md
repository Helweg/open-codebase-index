# Installation and host setup

Install `open-codebase-index` and use `open-codebase-index-mcp` for MCP. Node.js 22.22 or newer is required; Node.js 24 LTS is recommended. If you use `opencode-codebase-index`, see [migration instructions](#migrate-from-the-legacy-npm-package).

The published package bundles the MCP server code it uses and includes native binaries for supported platforms. It does not install an external MCP SDK, OpenCode SDK runtime, or `cross-spawn`. A co-installed OpenCode host manages its own dependencies; this package does not replace or patch them.

The Linux GNU x64 native addon is tested on Ubuntu 22.04 LTS (Jammy) and Ubuntu 24.04 LTS (Noble) with the distributions' runtime libraries and Node.js 22.22.0. Ubuntu 22.04 is the tested floor for this binary; this check does not cover musl or other architectures.

The package exposes a root plugin object (`id`, `setup`, and the v1 `server` callback). Root declarations are generated from the implementation: ESM imports resolve `dist/index.d.ts`, while CommonJS consumers resolve `dist/index.d.cts` and access the object's `default` export. Packed consumer checks use TypeScript 5.9.3 with strict NodeNext resolution and `skipLibCheck: false`; this is the tested compiler version, not a claimed minimum TypeScript version.

The v1 `server` declaration retains the exact SDK used by `@opencode-ai/plugin@1.19.6` through the package-local, declaration-only `@opencode-ai/sdk-v1` npm alias (`@opencode-ai/sdk@1.19.6`). This preserves upstream client-class identity without shipping SDK JavaScript. Release validation requires real host `Plugin` assignment in both SDK layouts: the consumer root matches the host plugin's SDK pin for deduplication, or pins SDK 1.19.5 to force the plugin's SDK 1.19.6 to be nested. Standalone installs require neither the build-only OpenCode plugin, its Effect dependency, nor its legacy Zod runtime. The consumer Node.js minimum remains 22.22.0; source-install requirements are documented under [Development](../README.md#development).

## OpenCode

Install the package:

```bash
npm install open-codebase-index
```

Add it to `opencode.json`:

For OpenCode 2.x:

```json
{
  "plugins": ["open-codebase-index"]
}
```

For OpenCode 1.x (1.3.4 or newer):

```json
{
  "plugin": ["open-codebase-index"]
}
```

Open the repository, run `/status`, and then run `/index`.

OpenCode uses:

- project config: `.opencode/codebase-index.json`
- project index: `.opencode/index/`
- global config: `~/.config/opencode/codebase-index.json`
- global index: `~/.opencode/global-index/`

### Tool availability in OpenCode v2

OpenCode v2 exposes this plugin's tools through Code Mode. Agents call them inside the `execute` tool, as `tools.<name>({ ... })`.

OpenCode denies these tools to restricted subagents by default. The built-in `explore` agent is one such subagent. Its Code Mode catalog stays empty until the tools are allowed.

To let the `explore` agent use the plugin, add the following `allow` rules to `~/.config/opencode/opencode.json`. OpenCode will append these rules to its built-in deny rules, and since the last matching rule wins, the `allows` will override the deny.

```json
{
  "agents": {
    "explore": {
      "permissions": [
        { "action": "execute", "resource": "*", "effect": "allow" },
        { "action": "codebase_peek", "resource": "*", "effect": "allow" },
        { "action": "codebase_search", "resource": "*", "effect": "allow" },
        { "action": "index_status", "resource": "*", "effect": "allow" }
      ]
    }
  }
}
```

The `full_codemode` flag is off by default in release builds. When it is enabled, OpenCode allows `execute` automatically. The manual `execute` rule is therefore only needed on release defaults.

You can add more tool names to the list in the same way. Correct as of OpenCode 2.6.6.

## Migrate from the legacy npm package

Version 0.41.1 was the last release to ship as `opencode-codebase-index`. Later releases, including fixes, ship only as `open-codebase-index`.

The switch from `opencode-codebase-index` to `open-codebase-index` is manual. Already published legacy versions will not be unpublished and remain installable by exact version. npm will not automatically redirect or upgrade installs across names, and there is no forwarding package.

1. **OpenCode plugin:** In `opencode.json`, replace the `opencode-codebase-index` entry with `open-codebase-index` in `plugins` (OpenCode v2) or `plugin` (OpenCode v1). Do not add a second entry or change the config key. Keep your existing embedding provider, configuration, and index directories; the package rename does not require rebuilding the index.
2. **Direct npm installs and integrations:** Replace the old package with `open-codebase-index`. Where applicable, update dependency declarations and `import` or `require()` references, then rerun your package manager's install to regenerate the lockfile.
3. **Explicit MCP launches:** Use `open-codebase-index` as the npm package and `open-codebase-index-mcp` as the binary. Keep your existing `--host` value, other arguments, and environment settings. For example, an OpenCode launch with an explicit project path becomes:

   ```bash
   npx -y --package open-codebase-index open-codebase-index-mcp --host opencode --project /path/to/repo
   ```

OpenCode v1 and v2 remain supported. The canonical package keeps `opencode-codebase-index-mcp` as an executable alias; you do not need the legacy npm package to use that binary name.

## Jcode

Jcode starts non-shared MCP servers in each session's working directory. Configure the server once in `~/.jcode/mcp.json`:

```json
{
  "servers": {
    "codebase-index": {
      "command": "npx",
      "args": [
        "-y",
        "--package",
        "open-codebase-index@latest",
        "open-codebase-index-mcp",
        "--host",
        "jcode"
      ],
      "env": {},
      "shared": false
    }
  }
}
```

Do not add a fixed `--project` argument. Jcode supplies the active session directory as the process working directory. `shared: false` prevents indexer state from being shared across repositories.

Restart Jcode after changing the MCP configuration. Jcode uses `.codebase-index/` project storage and can fall back to existing OpenCode state when appropriate.

## Pi

Install the Pi package:

```bash
pi install npm:open-codebase-index
```

For local development:

```bash
pi install ./path/to/open-codebase-index
```

The package provides native tools and the `codebase-search` skill. Pi uses `.codebase-index/` project storage.

On Pi hosts with mutable prompt sections, workflow guidance is contributed through
`systemPromptOptions.sections.codebase_index_guidance`, so sibling section and append
instructions reach the rendered prompt regardless of extension order. An intentional
full-prompt override takes precedence in either order; this extension does not clear or
repair it. Older Pi hosts retain the string-return fallback.

## omp (oh-my-pi)

Install the extension package:

```bash
omp plugin install npm:open-codebase-index
```

Or add the bundled marketplace and install from it:

```bash
omp plugin marketplace add Helweg/open-codebase-index
omp plugin install codebase-index@helweg-plugins
```

For local development from this checkout:

```bash
npm run build:ts
omp plugin link /path/to/open-codebase-index
```

The package declares `omp.extensions` and `omp.skills`, so omp loads `dist/omp-extension.js` and the bundled `codebase-search` skill. The extension registers the same native tool surface as the Pi package and reuses `.codebase-index/` project storage, preferring the host's TypeBox-compatible schema builder when omp exposes one. omp still accepts the `pi` manifest as a fallback and takes `omp` first when both are declared.

The human and MCP CLIs accept `--host omp` as an alias for canonical `pi`. Both spellings use the same existing `.codebase-index/config.json` and `.codebase-index/index/` paths (and `.codebase-index/history/` for history), not a separate omp storage tree. This CLI alias does not add a programmatic `HostMode` value.

The omp extension preserves existing system-prompt blocks and appends its repository guidance as a separate block; Pi retains its string-based prompt format.

Use either the native extension or the MCP server, not both. If a repository's portable `.mcp.json` also declares `codebase-index`, merge `"disabledServers": ["codebase-index"]` into your omp user configuration at `~/.omp/agent/mcp.json` to suppress that MCP copy while retaining the native extension. Preserve any existing server definitions and disabled entries. Run `/mcp reload` or start a new session after changing MCP configuration; this omp-only exclusion does not affect other hosts.

Native Pi and omp tools pass host cancellation to supported shared operations. `index_codebase` publishes partial updates with indexing phase, file/chunk counts, and percentage. Cancellation is cooperative: it stops eligible asynchronous work at operation boundaries, but cannot preempt a synchronous native computation already executing.

To use the MCP server instead of the native extension, register it in `.omp/mcp.json` (project) or `~/.omp/agent/mcp.json` (user):

```json
{
  "mcpServers": {
    "codebase-index": {
      "command": "npx",
      "args": ["-y", "--package", "open-codebase-index", "open-codebase-index-mcp", "--host", "omp"]
    }
  }
}
```

## Codex

Add the marketplace and install the plugin:

```text
codex plugin marketplace add Helweg/open-codebase-index
codex plugin add codebase-index@helweg-plugins
```

Restart or open a new thread in the target workspace. The plugin bundles MCP configuration, session guidance, and the `codebase-search` skill.

If Codex reports `Transport closed`, inspect `index_status` from a new thread or client session. Server-side cancellation and durable diagnostics cannot make a client reuse a stdio transport that it has already closed.

For local plugin development from this checkout:

```bash
npm run build:ts
npm run dev:link-mcp
codex plugin marketplace add Helweg/open-codebase-index
codex plugin add codebase-index@helweg-plugins
```

Codex uses `.codebase-index/` project storage.

## Claude Code

From Claude Code, add the marketplace and install the plugin:

```text
/plugin marketplace add Helweg/open-codebase-index
/plugin install codebase-index@helweg-plugins
```

Restart or open a new session in the target workspace. The plugin includes MCP configuration and the `codebase-search` skill.

Claude uses:

- project config: `.claude/codebase-index.json`
- project index: `.claude/index/`
- global config: `~/.claude/codebase-index.json`
- global index: `~/.claude/global-index/`

## Human CLI

The concise `ocbi` command is for terminal use. `cbi` remains available as a compatibility alias. It shares `open-codebase-index` index and retrieval operations, while `open-codebase-index-mcp` remains the MCP-server binary.

```bash
# Inspect readiness, then create or refresh the index
ocbi status --project /path/to/repo --host jcode
# Optional read-only source/HEAD freshness check with machine-readable status
ocbi status --check-freshness --json --project /path/to/repo --host jcode
ocbi index --project /path/to/repo --host jcode

# Search and inspect code from the terminal
ocbi search "retry recovery" --project /path/to/repo --limit 5
ocbi definition Indexer --project /path/to/repo
ocbi graph callers Indexer --project /path/to/repo

# Refresh edited source, then inspect the current indexed dirty tree without committing
ocbi index --project /path/to/repo --host omp
ocbi impact --working-tree --json --project /path/to/repo --host omp
```

Use `ocbi index --dry-run` for a parse-only embedding-token total, `--estimate-only` for an estimate, and `ocbi --help` for command usage.

Ordinary status reports stored catalog facts with freshness explicitly not checked. `--check-freshness` compares current selected source/configuration and HEAD with the index; it does not refresh the index or request embeddings. A successfully inspected missing/stale index still exits successfully; operational failures exit nonzero. The `--check-freshness` and status `--json` flags apply only to status (workspace status retains its separate JSON contract).

Without `--project`, the CLI discovers the nearest containing Git checkout and reuses its project configuration and branch catalog, even from a nested package directory. MCP startup uses the same rule. Nested repositories, submodules, and linked worktrees retain their own checkout roots. Non-Git directories keep the current directory as their scope. An explicit `--project` is never widened, so use `--project .` to deliberately index only a child directory.

`ocbi impact` requires `--working-tree` and accepts optional `--json` plus project/host/config selection. It reports the union of staged, unstaged, and untracked changes against the current indexed files, not staged source or deleted historical declarations. Refresh stale source with ordinary `ocbi index` first; impact inspection itself does not index or contact GitHub. Missing graph coverage or the 200-path cap produces UNKNOWN risk. See [Impact evidence](tools.md#pr_impact) for provenance and consistency limits.

### Private history on GitHub.com and Enterprise

Enable sources in the **project-local** host configuration using `repositoryHistory.repositories` (see [Configuration](configuration.md#private-github-history)). Selectors accept `[HOST/]OWNER/REPO`: bare `owner/repo` defaults to GitHub.com, and explicit `github.com/OWNER/REPO` normalizes to that same lowercase identity. Enterprise selectors normalize to lowercase `hostname/owner/repo`. Use a DNS hostname only, with no URL scheme, credentials, port, or traversal components.

For Enterprise, authenticate separately with normal `gh auth login --hostname github.example.com`. History uses existing authentication without changing it or copying credentials; sync depends on `gh` REST and GraphQL access on the selected server.

```sh
ocbi history sync --project /path/to/repo --host omp --repository github.example.com/team/service
```

Here `--host omp` chooses Pi-compatible local config/storage; the `--repository` hostname chooses the GitHub server. That hostname binds source/cache/staging/citation/permission identity, so matching owner/repo names on different servers remain isolated. Citations and `#number` references use the selected server; explicit URL references are validated, not cross-host rewritten or fetched. History remains manually synchronized, read-only, and local lexical/BM25 retrieval with no cloud embeddings. Offline reads cannot establish current permissions; see [Tools and commands](tools.md#private-github-repository-history) for freshness and selected-source access-loss cleanup limitations.

## Generic MCP clients

Run the published MCP server with `npx`:

```bash
npx -y --package open-codebase-index open-codebase-index-mcp --project /path/to/repo
```

If your MCP launch uses the legacy npm package, see [migration instructions](#migrate-from-the-legacy-npm-package).

Example MCP configuration:

```json
{
  "mcpServers": {
    "codebase-index": {
      "command": "npx",
      "args": [
        "-y",
        "--package",
        "open-codebase-index",
        "open-codebase-index-mcp",
        "--project",
        "/path/to/repo"
      ]
    }
  }
}
```

### CLI options

```text
--project <path>  Repository to index. Defaults to the containing Git checkout, or cwd outside Git.
--config <path>   Explicit configuration file.
--host <mode>     opencode, codex, claude, pi, omp (alias for pi), or jcode.
--mcp-idle-timeout <seconds>  Idle engine timeout; 0 disables (default: 900 for codex, 0 otherwise).
--help, -h        Print root usage to stdout and exit without starting the MCP server.
```

Examples:

```bash
open-codebase-index-mcp --project /path/to/repo
open-codebase-index-mcp --config /path/to/config.json
open-codebase-index-mcp --host jcode
```

Use `--host` when you want the corresponding host's configuration and storage paths. `--host omp` and `--host pi` select the same canonical Pi mode and existing `.codebase-index` config/storage. Without it, the CLI uses OpenCode-compatible behavior.

Both `open-codebase-index-mcp --help` and `opencode-codebase-index-mcp -h` show the MCP options and available `index`, `eval`, and `visualize` commands without loading project configuration or starting indexing, providers, or watchers. With no command or help flag, the binary starts the stdio MCP server. Use `index --help` or `eval --help` for their existing command-specific usage.

The same binary also accepts a dedicated indexing mode:

```bash
open-codebase-index-mcp index --project /path/to/repo --estimate-only
open-codebase-index-mcp index --project /path/to/repo --force
open-codebase-index-mcp index --project /path/to/repo --config /path/to/config.json --host jcode
opencode-codebase-index-mcp index --project /path/to/repo --estimate-only
```

When using `index`:

- `--estimate-only` prints the estimate directly and exits.
- `--dry-run` parses the file set and reports the exact embedding token total (files, source chunks, tokens) without indexing; read-only, no embedding requests.
- `--force` bypasses stale-index checks.
- `--verbose` includes detailed final index statistics.
- `--config` loads and parses that file, then initializes the runtime from it before indexing.

Progress and diagnostics for `index` are written to `stderr`; the final formatted result is written to `stdout`.

## Local source checkout

Development requires Node.js `^22.22.2 || ^24.15.0 || >=26.0.0` to satisfy build-only OpenCode plugin and other development dependencies. Node.js 24.15+ LTS is recommended. Published consumers require Node.js 22.22.0 or newer.

```bash
npm ci
npm run build
npm run dev:link-mcp
```

If native code changed, run:

```bash
npm run build:native
```

## First use

For every host:

1. Open the repository you want to index.
2. Run `index_status` or `/status`.
3. Run `index_codebase` or `/index` if the index is missing or stale.
4. Choose the task-specific tool: compact `codebase_context` for unfamiliar orientation, `implementation_lookup` for known definitions, or graph tools for identified relationships.

Provider setup and storage configuration are covered in [Configuration](configuration.md). Tool selection is covered in [Tools and commands](tools.md).
