# Health monitor

`ocbi-monitor.mjs` watches local open-codebase-index stores and notifies when something goes
wrong, as it happens. It is meant to run every minute from launchd (or a systemd timer, or cron),
and it is read-only: it never repairs, prunes or indexes. It also never runs `ocbi status`, an
index or any other package command. Each run reads a few small files per store, takes one
`ps` listing and, on macOS, reads the memory footprint of the package processes (see
[Memory](#memory)). The process listing can take up to 30 seconds under load before the monitor
reports a timeout. State usually stays at a few tens of KB.

Requirements: Node.js 18 or newer (the package's own Node.js works), and optionally the `notify`
piece's `ocbi-notify.sh`. On macOS the memory footprint uses `/usr/bin/perl`, which macOS ships.

## What it flags

| Incident | When | Avoids false positives by |
|---|---|---|
| `writer-long` | The shared writer (`<index>/indexing.lock`) has been held past `writerLimitSeconds` (360, the default wait of a follower such as a post-checkout refresh or an MCP server's auto-index). | Counting only an owner whose process is alive and started before the lock was taken (a reused pid is another process). It needs two consecutive sightings, and a sleep or missed run restarts the count. A lock left by a process that is gone is not flagged: the next writer reclaims it. |
| `writer-stalled` | That writer has also used under `writerStallCpuPercent` CPU, and none of the store's files changed, for `writerStallSeconds`. | Requiring both signals, so a writer waiting on its embedding provider while it still writes batches is not stalled. |
| `worker-stalled` | A `background-worker.*.lease` whose process is alive has not updated its heartbeat (normally every 5 s) for `workerHeartbeatStaleSeconds`. | Skipping leases of processes that are gone, and requiring two consecutive sightings. |
| `hook-busy` | Post-checkout refreshes logged `== busy:` at least `hookBusyCount` times within `hookWindowSeconds`. | Counting only events inside the window. A few busy skips are normal while one checkout indexes. |
| `hook-errors` | Refreshes ended with a non-zero exit, or failed to start, at least `hookErrorCount` times within the window. | Same window. |
| `partial-index` | At least `partialIndexFileCount` files (default 100) went unindexed and the summary shows a read error such as `ENOENT`. The total includes files that yielded no chunks. Those files alone never trigger an alert. Set the threshold to `0` to disable the check. | The CLI shows only the first ten examples. Read errors outside that sample can go undetected. The next dated exit in the same pass confirms the summary, even on exit 0. A failed retry cannot clear it. A later successful pass below the threshold clears that checkout’s warning. Each store has one incident until all its warnings clear or expire. |
| `integrity` | `<index>/vectors.integrity.json` names the generation the pointer publishes now, or a refresh reported a broken vector index (`Vector fingerprint mismatch`, `integrity check: broken`, a pass skipped for a broken index) within the window. | Ignoring a record of an older generation, which means the store was repaired or replaced since. |
| `integrity-generation` | The generation `vectors.pointer.json` names has no `vectors` file, two runs in a row. | Two sightings of the same generation, so a publication in progress is not flagged. |
| `cpu` | All package processes together (Node.js running a script whose path contains a `processMatch` substring) averaged `cpuPercent` or more for `cpuSustainSeconds`. | Using cumulative CPU time between runs rather than `ps`'s decaying %CPU. A sleep gap restarts it, so an ordinary few-minute indexing burst does not count. |
| `memory` | Their memory together stayed at `rssTotalMiB` or more for `rssSustainSeconds`: the physical footprint on macOS, resident memory elsewhere. | Sustain time, kept per metric. Leaving out a pid that exited or now names another process. |
| `store-missing` | A configured index path is missing, two runs in a row. | Two sightings. |

Hook logs are read incrementally: each run reads only what was appended since the previous run
(at most 256 KB per file), follows rotation and truncation, and keeps a line until it is complete.
On the first run, a log is read only if it changed within the hook window, and only its tail. An
event older than the window never counts, so months of old failures in the logs raise nothing.

## Memory

On macOS, resident memory (`ps` RSS) understates what the package uses once the system compresses
or swaps its pages: an index can hold 3.5 GiB while 50 MiB stay resident, so a resident-memory
limit never fires. The monitor therefore measures the physical footprint (`ri_phys_footprint`
from `proc_pid_rusage`, the Memory column of Activity Monitor and `top`). It counts compressed
and swapped pages once and leaves out shared file-backed pages such as mapped index files. It is
read for the listed package pids only, through `/usr/bin/perl` calling the `proc_info` system
call: no build step, download or privileges, and about 50 ms per run however many processes
there are. The monitor compares process start times with the absolute UTC timestamps from
`ps`. This lets it ignore a reused process ID even when a busy machine delays the listing.

The threshold keys keep their names: `rssTotalMiB` and `rssSustainSeconds` apply to the measured
metric. A footprint is usually close to resident memory for a process that is not compressed,
so the 8 GiB default needs no change. Set `"memoryMetric": "rss"` to measure resident memory
everywhere.

Elsewhere, or when the footprint cannot be read (no `/usr/bin/perl`, the helper fails, or no
listed process can be read), the monitor measures resident memory. On macOS that fallback is
logged once to `incidents.log` as `MEMORY-METRIC rss (physical footprint unavailable: ...)`, and
`MEMORY-METRIC footprint` is logged once when it recovers. A process whose footprint alone
cannot be read (another user's) counts with its resident memory, and the alert says so. The
alert text names the metric, a change of metric restarts the sustain time, and `--dry-run` shows
the metric, both totals and the process counts under `metrics.memory`.

## Notifications and the incident log

An incident notifies once when it opens. A run where its condition no longer holds counts as a
miss, and after `clearAfterRuns` (3) misses in a row the incident resolves and re-arms. A
recurrence within `reopenCooldownSeconds` (30 minutes) of resolving is only logged, so a flapping
condition does not keep notifying. An incident that is still open after `renotifySeconds`
(6 hours) notifies again. If the notifier times out or exits unsuccessfully, the monitor logs
`NOTIFY-FAILED` and retries on the next check that still sees the problem. A timeout can
produce a duplicate if the desktop accepted the first attempt just before it timed out.
At most `maxNotificationsPerHour` (6) attempts per state directory go out in an hour, including
retries and failed checks. An alert held back by the limit stays pending while its condition
persists. When a slot opens, untried alerts go first, then the least recently attempted ones.
The monitor logs the wait once. A disabled or unsafe notifier pauses retries without using slots.

Notifications go through `notifyScript` (default `$OCBI_HOME/ocbi-notify.sh`), which is run
directly, without a shell, with exactly two arguments: a fixed title and a fixed body. Neither
carries an action command. Store names are validated (letters, digits, `.`, `_`, `-`), and a body
can never contain the ` Run: ` that `ocbi-notify.sh` would turn into an action. Paths, process
command lines and log content never reach a notification. The script is run only when it is a
regular executable file owned by the user that no group or other user can write.

Every open, re-notify, reopen, resolution, suppressed notification and notifier failure is
appended to `<stateDir>/incidents.log`, which is rotated to `incidents.log.1` at 1 MB.

## Configure

The config file defaults to `${XDG_CONFIG_HOME:-~/.config}/ocbi/monitor.json` (or
`$OCBI_MONITOR_CONFIG`). Start from `monitor-config.example.json`. Each store needs a `name` and
either `repositoryConfig`, the repository config at `<git common dir>/codebase-index/config.json`
(its `storage.indexPath` becomes the index path, and `logs/post-checkout` next to it the hook log
directory), or an explicit `indexPath` and optional `hookLogDir`. Other top-level keys:
`stateDir` (default `$OCBI_HOME/monitor`), `notifyScript` (`null` to only log), `intervalSeconds`
(60, used to recognize a gap such as sleep), `memoryMetric` (`auto` or `rss`) and `processMatch`.
A process counts as a package process when its command is a Node.js executable running, by
absolute path, a script whose path contains a `processMatch` substring. The defaults cover every
installed engine (`dist/cli.js`, `dist/cbi.js`, `dist/mcp-worker.js` and the history workers) of
both package names. A `grep`, `tail` or editor naming those files, or another script given one as
an argument, does not count, and neither does an engine started by an executable not named
`node` or `nodejs` (such as an editor's bundled runtime). Every threshold in the table can
be set under `thresholds`, and zero disables the CPU or memory check when used for its threshold or sustain duration. A zero hourly notification limit silences alerts. A missing repository config raises an incident after two checks while other stores remain monitored. `OCBI_HOME`
defaults to `${XDG_DATA_HOME:-~/.local/share}/ocbi`.

## Check before installing

```bash
node contrib/local-wrapper/monitor/ocbi-monitor.mjs --config ~/.config/ocbi/monitor.json --check-config
node contrib/local-wrapper/monitor/ocbi-monitor.mjs --config ~/.config/ocbi/monitor.json --dry-run
```

`--check-config` prints the resolved stores, whether their paths exist, which memory metric is
available, and whether the notifier passes its checks. `--dry-run` evaluates once against the saved state (or none) and prints the
metrics, the conditions that hold and what would be notified. It writes no state, log or
notification.

## Install on macOS

```bash
OCBI_HOME="$HOME/.local/share/ocbi"
LABEL=local.ocbi.monitor
NODE="$(command -v node)"
mkdir -p "$OCBI_HOME/monitor" "$HOME/.config/ocbi"
install -m 0755 contrib/local-wrapper/monitor/ocbi-monitor.mjs "$OCBI_HOME/ocbi-monitor.mjs"
cp contrib/local-wrapper/monitor/monitor-config.example.json "$HOME/.config/ocbi/monitor.json"   # then edit it
sed -e "s|@LABEL@|$LABEL|g" -e "s|@NODE@|$NODE|g" -e "s|@MONITOR@|$OCBI_HOME/ocbi-monitor.mjs|g" \
  -e "s|@CONFIG@|$HOME/.config/ocbi/monitor.json|g" -e "s|@STATE_DIR@|$OCBI_HOME/monitor|g" \
  -e "s|@PATH@|/usr/bin:/bin:/usr/sbin:/sbin|g" \
  contrib/local-wrapper/monitor/monitor.plist.template > "$HOME/Library/LaunchAgents/$LABEL.plist"
plutil -lint "$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl print "gui/$(id -u)/$LABEL" | grep -E 'state|last exit'
```

Pick a `NODE` path that survives upgrades (a Homebrew `bin/node` rather than a version-manager
shell path). The job's `PATH` only has to reach `osascript` and `open` for `ocbi-notify.sh`.

Remove it with `launchctl bootout "gui/$(id -u)/$LABEL"`, then delete the plist,
`$OCBI_HOME/ocbi-monitor.mjs` and `$OCBI_HOME/monitor`.

## Test

```bash
node --test contrib/local-wrapper/monitor/test/ocbi-monitor.test.mjs
```

Synthetic stores, hook logs, `ps` listings, footprint readings and a stub notifier in temporary
directories. No index, embedding provider or network is needed. On macOS one more test starts a
disposable Node.js process holding 384 MiB and checks the monitor's footprint against `top` and
`footprint(1)`.

If a scheduled check fails, the monitor records `RUN-FAILED` in `incidents.log` and sends a
fixed alert once per distinct consecutive failure. A successful check re-arms it. If the
configuration cannot load, logs go to `$OCBI_HOME/monitor` and the default notifier is used
unless the configuration still specifies a notifier or explicitly disables it. Check
`launchd.log` for startup errors. Dry runs and configuration checks never send notifications.
