# FileWatcher smoke pilot (#555): local evidence

Branch `ocbi-555-watcher-pilot`, base `7f2241b62521bd54b4a75530414c3d52db26671c`, plus the uncommitted smoke test and this report. Before editing, the checkout was clean, the base matched live `Helweg/open-codebase-index` main, and issue #555 was open with only `ready-for-agent`; decoded body SHA-256 `4f4fa5696f96a8fd922384f7606db74a7922a1368eae174066167366f87436ec`. The existing benchmark, CI jobs, production watcher and support matrix are unchanged.

## Local smoke results

macOS 27.2.1 (26B131), Darwin 27.2.0, arm64, Vitest 5.1.2, Chokidar 6.0.0, tsx 4.23.15. This checkout had no `codebase-index-native.darwin-arm64.node` (the indexing add-on); imports printed its `MODULE_NOT_FOUND` diagnostic and used the repository's built-in stub. The filesystem mutations and Node watcher were real; these runs provide no Rust add-on or end-to-end indexing evidence.

The check uses the existing real-filesystem Vitest seam: a canonical temp root, an existing `src` directory, and one included target, `src/observed.ts`. It awaits public readiness, then creates, appends to, and removes the target, with no retries or intervening filesystem mutations until the first callback for that exact path has the expected type. Readiness, each event, and stop have separate 5 s deadlines; the temp tree is removed in cleanup. It does not force backend selection. It clears and restores `CHOKIDAR_USEPOLLING` and `CHOKIDAR_INTERVAL`; both were already absent in the measurement shell. All ten positive runs used the unmodified callback batches. Backend: recursive native via auto selection, inferred from the production route and absence of its Chokidar fallback warning; no polling-retry warning. The test does not query private backend state.

From the repo root, set `NODE` to the desired executable. Run five fresh processes per runtime, serially:

```sh
unset CHOKIDAR_USEPOLLING CHOKIDAR_INTERVAL
for run in 1 2 3 4 5; do
  /usr/bin/time -p "$NODE" node_modules/vitest/vitest.mjs run tests/watcher-smoke.test.ts --reporter=verbose --no-color
done
```

| Local Node (arm64) | Passes | Vitest test duration, run order (s) | Process wall time, run order (s) |
| --- | ---: | --- | --- |
| v26.12.1 | 5/5 | 3.576, 3.385, 3.374, 3.394, 3.380 | 4.91, 4.06, 3.99, 4.01, 4.01 |
| v22.21.1 | 5/5 | 3.441, 3.387, 3.436, 3.439, 3.398 | 4.10, 3.82, 3.88, 3.86, 3.87 |

No local positive flake observed in five runs per version. Wall spread: 0.92 s for Node 26 and 0.28 s for Node 22. Node 26 is outside the current CI matrix; the locally installed Node 22 is below the project's 22.22.0 minimum. No local Node 24 was available. Neither result closes a supported CI cell.

## Callback negative controls

One fresh fixture and process per fault, on v26.12.1. Each run exited 1, logged the real event intercepted at the callback boundary, failed at the same exact absolute target path, and removed its temp root. No readiness or stop failure was reported. Later stages could only be reached after earlier stages passed unchanged.

| Stage | Injection | Observed smoke failure | Wall (s) |
| --- | --- | --- | ---: |
| add | suppress | 5 s timeout for `add` at target | 5.77 |
| add | substitute `change` | expected `add`, observed `change` at target | 1.81 |
| change | suppress | 5 s timeout for `change` at target | 6.79 |
| change | substitute `unlink` | expected `change`, observed `unlink` at target | 2.92 |
| unlink | suppress | 5 s timeout for `unlink` at target | 7.91 |
| unlink | substitute `change` | expected `unlink`, observed `change` at target | 4.03 |

To reproduce, create a disposable `.watcher-control-555-local` directory at the repo root. Put the following in its `vitest.config.ts`:

```ts
import { mergeConfig } from "vitest/config";
import base from "../vitest.config.js";

export default mergeConfig(base, { test: { setupFiles: ["./.watcher-control-555-local/inject.ts"] } });
```

Put this in `inject.ts` in the same directory. The wrapper delegates to the original `start` and only filters or relabels a matching real event on delivery; readiness, mutation, and stop still run normally.

```ts
import * as path from "node:path";
import { vi } from "vitest";
import { FileWatcher, type ChangeHandler, type FileChangeType } from "../src/watcher/file-watcher.js";

const start = FileWatcher.prototype.start;
const expected = process.env.SMOKE_EVENT;
const mode = process.env.SMOKE_FAULT;
const wrongType: FileChangeType = expected === "change" ? "unlink" : "change";

vi.spyOn(FileWatcher.prototype, "start").mockImplementation(function (this: FileWatcher, handler: ChangeHandler) {
  return start.call(this, (batch) => handler(batch.flatMap((event) => {
    if (event.type !== expected || !event.path.endsWith(path.join("src", "observed.ts"))) return [event];
    console.log(`[watcher-control] ${mode} ${expected} ${event.path}`);
    return mode === "missing" ? [] : [{ ...event, type: wrongType }];
  })));
});
```

For each combination of `EVENT=add|change|unlink` and `MODE=missing|wrong`, run:

```sh
SMOKE_EVENT="$EVENT" SMOKE_FAULT="$MODE" /usr/bin/time -p "$NODE" node_modules/vitest/vitest.mjs run tests/watcher-smoke.test.ts --config .watcher-control-555-local/vitest.config.ts --reporter=verbose --no-color
```

Check exit status 1, the injection marker and matching failure diagnostic (including the full path), and that the temp root in the marker no longer exists. Delete the disposable directory after the controls. Neither the setup file nor injection is present in ordinary runs.

## Independent fallback and large-tree cases

**Fallback.** On each Node version the following passed 19/19 tests once (Vitest duration 6.53 s on v26.12.1, 6.46 s on v22.21.1):

```sh
"$NODE" node_modules/vitest/vitest.mjs run tests/watcher-emfile.test.ts tests/watcher-native-startup-race.test.ts --reporter=verbose --no-color
```

The EMFILE suite injects the error at the Chokidar boundary. It checks polling selection (even when the environment disables it), readiness before and after the first ready signal, failure cleanup, restart ownership and stale-event isolation. Its test-driven ready/error/add signals do not demonstrate host descriptor exhaustion or real polling delivery for all three mutations. The native startup/race suite substitutes the native adapter; the last two cases verify actual Chokidar replacement coverage with a real source write after injected startup reconciliation or runtime failure. The separate real-filesystem watcher-to-indexer EMFILE delivery cases were not run here: they need the indexing add-on. With the add-on built, target them with `npx vitest run tests/include-excluded-paths-indexing.test.ts -t 'indexes an isolated.*during post-ready EMFILE'`. No natural host EMFILE or large-tree fallback was measured.

**Large tree.** The unchanged `benchmark:watcher` entry point was run directly with the corresponding Node, once per version, with the polling overrides unset:

```sh
/usr/bin/time -p "$NODE" node_modules/tsx/dist/cli.mjs benchmarks/watcher.ts
```

Both exited 0 at the default 2,000 files / 253 directories, requiring the right path and correct add, change, and unlink. Same default source route, no fallback warning, no forced backend. Event latencies are the benchmark's measurements; the smoke runner uses separate instrumentation and the commands are not comparable CI trials.

| Node | Startup wall / CPU (ms) | FD delta at ready / after stop | Add / change / unlink (ms) | Process wall (s) |
| --- | ---: | ---: | ---: | ---: |
| v26.12.1 | 1529.2 / 3913.7 | +2 / +2 | 2180.5 / 1154.8 / 2195.3 | 8.29 |
| v22.21.1 | 1632.8 / 4273.5 | 0 / 0 | 2285.3 / 1151.3 / 2317.2 | 8.39 |

The benchmark includes preexisting-tree startup, descriptor sampling, and creation of a new target directory after readiness. The smoke test does not cover these. One benchmark run per runtime gives no large-tree variability or leak conclusion. The raw recursive capability probe is diagnostic only and was not used as correctness evidence.

## Remaining CI evidence

All official cells are unmeasured: `ubuntu-latest` × Node 22/24, `macos-latest` × Node 22/24, and `windows-latest` × Node 22/24. No CI was dispatched. A separately authorized trial should run alongside the existing benchmark, record exact runner image/OS/arch, Node patch, source route, polling settings, and repeated outcomes per cell; it must not skip failed or missing cells or replace required jobs.

For comparable timing, use repeated matched baseline and isolated pilot runs with the same revision, runner images, matrix, install/cache conditions, and other job steps. Report per-cell benchmark and smoke step durations; report CI elapsed as workflow start to final job completion (queue time separately), and total runner time as the sum of job start-to-completion intervals over the same job set. Parallel job durations do not add up to elapsed CI time. Neither CI metric was measured locally; no CI speedup or coverage-equivalence claim follows.
