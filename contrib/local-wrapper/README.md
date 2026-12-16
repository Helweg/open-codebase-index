# Local wrapper

Scripts around a machine-local install of open-codebase-index. They live outside the package:
nothing in `src/` or `native/` depends on them. Sharing one index across the worktrees of a
repository is the package's job now, through a
[repository config](../../docs/configuration.md#repository-config-and-shared-store); these pieces
add a detached full rebuild and notifications, and an `ocbi-mcp` for the Claude Code and Codex
plugins. Background indexing after checkouts ships in the package (`ocbi hooks install`), and the
plugin comes from the repository's own marketplace
([installation](../../docs/installation.md#claude-code)). For why each piece exists, the settings it relies on and the migration from the
`projects.conf` launcher of earlier versions, read [docs/local-wrapper.md](../../docs/local-wrapper.md).

Each piece is self-contained. Install the monitor separately using its guide. Install other pieces with `install.sh --pieces`, and delete a piece's
directory once the package does its job natively.

| Piece | Files | Installs to | What it does | Platforms |
|---|---|---|---|---|
| `mcp` | `mcp/ocbi-mcp` | bin dir | `ocbi-mcp` running `$OCBI_HOME/pkg` with the chosen Node.js; the Claude Code and Codex plugins start the first `ocbi-mcp` on `PATH`, so this serves them without `npx`. Placed only in front of a package that reports plugin version skew (gd.9 or later). | macOS, Linux |
| `rebuild` | `rebuild/ocbi-rebuild.sh`, `rebuild/ocbi-check.sh`, `rebuild/ocbi-rebuild`, `rebuild/ocbi-schedule`, `rebuild/*.plist.template`, `rebuild/systemd/` | `$OCBI_HOME`, bin dir, `~/Library/LaunchAgents` (macOS) or `~/.config/systemd/user` (Linux) | `ocbi-rebuild [checkout]`: full rebuild of a repository's shared store from its primary checkout, in the background, through an on-demand launchd job or systemd user unit. `ocbi-check.sh`: an optional daily timer that notifies when a full rebuild (provider or model change) or a prune is worth doing, and never runs either by itself; the post-checkout hook installed with `--stale-notify` runs the same checks after checkouts, so the timer is mainly for machines that rarely check out a branch. `ocbi-schedule install [checkout...]`, `uninstall`, `status`: loads, removes and reports the jobs. | macOS, Linux |
| `notify` | `notify/ocbi-notify.sh`, `notify/notifier/` (Swift source) | `$OCBI_HOME` | Desktop notifications for the checks and the rebuild, with an action button: on macOS when the notifier app is built, on Linux when the notification server supports actions and `notify-send` has `--action` (libnotify 0.7.10 or later); otherwise the command ends the text. Without a desktop the notification and its command are printed and logged. | macOS, Linux |
| `monitor` | `monitor/ocbi-monitor.mjs`, `monitor/monitor.plist.template` | installed by hand, see [monitor/README.md](monitor/README.md) | A read-only health monitor run every minute: flags a shared writer held past the follower limit or stalled, repeated busy or failed post-checkout refreshes, vector integrity failures and sustained CPU or memory of the package's processes, once per incident, through `ocbi-notify.sh`. `install.sh` does not install it. | macOS (launchd); elsewhere from cron |
| `pkg` | none | `$OCBI_HOME/pkg` | `npm install` of the package spec you pass with `--package`. | macOS, Linux |

`repository-config.example.json` is a starting point for `<git common dir>/codebase-index/config.json`;
nothing installs it.

On Linux, `notify` uses `notify-send` (package `libnotify-bin` on Debian and Ubuntu) and the
session D-Bus; the scheduled jobs need a systemd user instance. Elsewhere, run `ocbi-check.sh` from
cron and `ocbi-rebuild` by hand; it then runs detached with `nohup`.

## Requirements

bash 3.2 or newer, git 2.31 or newer, perl, Node.js 22 or newer, and an embedding provider for the
index (the example config uses Ollama). The Xcode command line tools are needed only to build the
macOS notifier (`bash notify/notifier/build.sh`, which writes and ad-hoc signs
`~/Applications/Codebase Index.app`). On Linux, `notify-send` and systemd are optional: without
them notifications are printed and the rebuild runs detached.

## Install

```bash
contrib/local-wrapper/install.sh --dry-run                       # see what would change
contrib/local-wrapper/install.sh --package <release tarball URL>  # all pieces plus the package
contrib/local-wrapper/install.sh --pieces mcp,rebuild            # a subset
```

`OCBI_HOME` defaults to `${XDG_DATA_HOME:-$HOME/.local/share}/ocbi`; `--home`, `--bin-dir`,
`--launch-agents-dir`, `--label` and `--node` override the destinations and the Node.js the
pieces run. The package is installed first, and the mcp and rebuild pieces are
placed only next to a package with the repository config (gd.7) and `--allow-shared-rebuild`
(gd.6). Reruns are idempotent. The installer never writes a repository config,
and never registers anything with Claude Code, Codex, git or launchd: it prints those commands for
you to run. Files of earlier versions in `$OCBI_HOME` and their local plugin marketplace stay until you remove them as the migration describes. `install.sh --help` lists
every option.

`ocbi-rebuild.sh` finds `OCBI_HOME` from their own location, so it needs no
environment variables. Setting `OCBI_HOME` overrides that, and `OCBI_NODE` overrides the Node.js
chosen at install time.

## Release idle worktree engines

Each active MCP engine can hold a separate copy of a large index in memory.
If you keep temporary linked worktrees under a dedicated folder, you can have
the launcher pass [an idle timeout](../../docs/configuration.md#mcp-engine-idle-timeout)
for those sessions. The connection stays open and the next request wakes the
engine. File watching pauses while the engine sleeps, so keep checkouts that
need continuous watching outside these folders.

Create `$OCBI_HOME/mcp-idle-worktrees.conf` with one line per folder. For example,
to release an engine after two idle minutes in any linked worktree directly
under `/home/me/topic branches`, use

```text
120 /home/me/topic branches
```

Use a positive number of seconds (1–999999), a space and the absolute physical
parent path without a trailing slash. The first valid matching line wins.
Paths are literal. The launcher checks the file at startup only for
`ocbi-mcp --host claude` and `ocbi-mcp --host codex` from a linked worktree
root. Explicit project or timeout arguments pass through unchanged. Remove the
line to restore the default for new sessions.

## Configure a repository

For a repository at `~/src/myproject` (a normal clone, git common dir `~/src/myproject/.git`):

```bash
mkdir -p ~/src/myproject/.git/codebase-index
cp contrib/local-wrapper/repository-config.example.json ~/src/myproject/.git/codebase-index/config.json   # edit exclude
node ~/.local/share/ocbi/pkg/node_modules/open-codebase-index/dist/cbi.js hooks install \
  --repo ~/src/myproject --host claude --stale-notify ~/.local/share/ocbi/ocbi-notify.sh   # optional
```

The hook refreshes a checkout's index in the background after each branch checkout and, once a
day, checks whether the store needs a full rebuild (only when `ocbi status` reports it
incompatible: another embedding provider or model, or a store format a release changed) or a
prune, and whether its vector index still loads. With `--stale-notify` it notifies with a
Rebuild, Repair or Prune action; it never runs any of them itself. See
[Git post-checkout hook](../../docs/configuration.md#git-post-checkout-hook).

A bare clone also needs `checkouts.primary.path` in that file.

## Test

```bash
bash contrib/local-wrapper/test/run-tests.sh
```

It installs into a temporary `HOME`, stubs the package CLI, and needs no index, embedding provider
or network. Shellcheck runs when it is on `PATH`; `OCBI_WRAPPER_REQUIRE_SHELLCHECK=1` makes its
absence a failure.

## Remove a piece

Delete the installed files listed in the table, then the piece's directory here, its
`install_<piece>` function and `--pieces` entry in `install.sh`, and its section in
`test/run-tests.sh`. No piece calls another except through `ocbi-notify.sh`, which the rebuild skips
when it is not installed.
