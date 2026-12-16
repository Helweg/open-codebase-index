// Synthetic tests for ocbi-monitor.mjs: run with `node --test contrib/local-wrapper/monitor/test/`.
// Every test builds a fake store, hook log directory, ps listing and notifier in a temporary
// directory and drives the monitor through its CLI with --now and --ps-file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseClock, parseHookLines, parsePs, safeText } from "../ocbi-monitor.mjs";

const MONITOR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "ocbi-monitor.mjs");
const T0 = Date.parse("2026-12-16T10:00:00Z");
const MIN = 60_000;
const OCBI = "/opt/node /home/u/.local/share/ocbi/pkg/node_modules/open-codebase-index/dist/cli.js --host claude";

let dir;
let index;
let hooks;
let state;
let notified;
let configPath;

function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function writeConfig(extra = {}) {
  const config = {
    notifyScript: path.join(dir, "notify.sh"),
    stores: [{ name: "app", indexPath: index, hookLogDir: hooks }],
    ...extra,
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
}

/** ps rows: [pid, startMs, cpuSeconds, rssKiB, command]. */
function psText(nowMs, rows) {
  const clock = (seconds) => {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return `${h > 0 ? `${h}:` : ""}${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  };
  return rows.map(([pid, startMs, cpu, rss, command]) => {
    const cpuText = `${Math.floor(cpu / 60)}:${(cpu % 60).toFixed(2).padStart(5, "0")}`;
    return `${String(pid).padStart(6)} ${clock((nowMs - startMs) / 1000).padStart(11)} ${cpuText.padStart(9)} ${String(rss).padStart(7)} ${command}`;
  }).join("\n") + "\n";
}

function runMonitor(nowMs, rows = [], args = []) {
  const psFile = path.join(dir, "ps.txt");
  fs.writeFileSync(psFile, psText(nowMs, rows));
  return execFileSync(process.execPath, [MONITOR, "--config", configPath, "--now", new Date(nowMs).toISOString(), "--ps-file", psFile, ...args], {
    encoding: "utf-8",
    env: { ...process.env, OCBI_HOME: path.join(dir, "ocbi-home") },
  });
}

function notifications() {
  return fs.existsSync(notified) ? fs.readFileSync(notified, "utf-8").trim().split("\n").filter(Boolean) : [];
}

function incidents() {
  const file = path.join(state, "incidents.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
}

function appendHook(name, lines, mtimeMs) {
  const file = path.join(hooks, `${name}.log`);
  fs.appendFileSync(file, lines.map((l) => `${l}\n`).join(""));
  if (mtimeMs !== undefined) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

function writeLock(pid, startedAtMs, token = "11111111-2222-4333-8444-555555555555") {
  fs.mkdirSync(path.join(index, "indexing.lock"), { recursive: true });
  fs.writeFileSync(path.join(index, "indexing.lock", "owner.json"), JSON.stringify({ pid, hostname: "h", startedAt: new Date(startedAtMs).toISOString(), operation: "index", token }));
}

function publishGeneration(generation) {
  fs.mkdirSync(path.join(index, "vectors.generations", generation), { recursive: true });
  fs.writeFileSync(path.join(index, "vectors.generations", generation, "vectors"), "v");
  fs.writeFileSync(path.join(index, "vectors.pointer.json"), JSON.stringify({ format: "ocbi-vector-publication", version: 1, generation }));
}

/** Runs once a minute from `fromMs` for `count` runs with the same process rows (or a row function). */
function runEveryMinute(fromMs, count, rows = []) {
  let now = fromMs;
  for (let i = 0; i < count; i += 1) {
    now = fromMs + i * MIN;
    runMonitor(now, typeof rows === "function" ? rows(now, i) : rows);
  }
  return now;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-monitor-"));
  index = path.join(dir, "index");
  hooks = path.join(dir, "hooks");
  state = path.join(dir, "ocbi-home", "monitor");
  notified = path.join(dir, "notified.txt");
  configPath = path.join(dir, "monitor.json");
  fs.mkdirSync(index);
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(index, "codebase.db"), "");
  fs.writeFileSync(path.join(dir, "notify.sh"), `#!/bin/sh\nprintf '%s|%s|%s\\n' "$#" "$1" "$2" >> '${notified}'\n`, { mode: 0o700 });
  writeConfig();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("parsing", () => {
  test("ps clocks", () => {
    assert.equal(parseClock("02:05"), 125);
    assert.equal(parseClock("1:02:03"), 3723);
    assert.equal(parseClock("2-01:00:00"), 176400);
    assert.equal(parseClock("2:02.22"), 122.22);
    assert.equal(parseClock("bogus"), null);
  });

  test("ps rows keep commands with spaces", () => {
    const [row] = parsePs("  4907       11:29   2:02.22  52816 /opt/node /a b/cli.js --host claude\n", T0);
    assert.equal(row.pid, 4907);
    assert.equal(row.cpuSeconds, 122.22);
    assert.equal(row.startMs, T0 - 689_000);
    assert.equal(row.command, "/opt/node /a b/cli.js --host claude");
  });

  test("hook lines: busy, failures and an integrity failure dated by its exit line", () => {
    const { events, pending } = parseHookLines([
      `== busy: another index operation holds the store; skipped ${iso(T0)}`,
      "Vector fingerprint mismatch: vectors and vectors.meta.json do not belong to the same publication",
      `== exit 1 ${iso(T0 + MIN)}`,
      `== exit 0 ${iso(T0 + 2 * MIN)}`,
      "Vector fingerprint mismatch: pending at the end of a read",
    ], { integrity: false }, 0);
    assert.deepEqual(events.map((e) => [e.kind, e.ms]), [["busy", T0], ["error", T0 + MIN], ["integrity", T0 + MIN]]);
    assert.equal(pending.integrity, true);
  });

  test("notification text can never carry a Run: action", () => {
    assert.equal(safeText("a Run: rm -rf ~"), "a run - rm -rf ~");
    assert.equal(safeText("x\ny"), "x y");
  });

  test("daily integrity failures use the preceding exit timestamp on a first scan", () => {
    const { events } = parseHookLines([`== exit 0 ${iso(T0)}`, "== integrity check: broken"], {}, null);
    assert.deepEqual(events, [{ kind: "integrity", ms: T0 }]);
  });
});

describe("idle and old state", () => {
  test("an idle store with old failures in its logs raises nothing", () => {
    const old = T0 - 3 * 24 * 60 * MIN;
    appendHook("old", Array.from({ length: 30 }, () => `== exit 1 ${iso(old)}`), old);
    publishGeneration("gen1");
    runEveryMinute(T0, 5, [[100, T0 - 60 * MIN, 10, 50_000, OCBI]]);
    assert.deepEqual(notifications(), []);
    assert.equal(incidents(), "");
  });

  test("old timestamped lines in a recently touched log do not count on the first run", () => {
    appendHook("recent", Array.from({ length: 30 }, () => `== busy: another index operation holds the store; skipped ${iso(T0 - 5 * 60 * MIN)}`), T0 - MIN);
    runMonitor(T0);
    assert.deepEqual(notifications(), []);
  });

  test("a dead writer pid and a reused pid are not a long writer", () => {
    writeLock(4242, T0 - 120 * MIN);
    runEveryMinute(T0, 3, []);
    // pid 4242 now exists again, but started after the lock was taken.
    runEveryMinute(T0 + 3 * MIN, 3, [[4242, T0 - 10 * MIN, 1, 1000, "/bin/other"]]);
    assert.deepEqual(notifications(), []);
  });
});

describe("writer", () => {
  test("a live writer past the follower limit notifies once, after two runs", () => {
    writeLock(500, T0 - 7 * MIN);
    const rows = (now) => [[500, T0 - 8 * MIN, 30 + (now - T0) / 1000, 100_000, OCBI]];
    runMonitor(T0, rows(T0));
    assert.deepEqual(notifications(), [], "one sighting is not enough");
    runEveryMinute(T0 + MIN, 5, rows);
    const sent = notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^2\|OCBI: index writer over 6 min \(app\)\|One index operation has held the app store for 8 minutes/);
  });

  test("a writer under the limit is normal work", () => {
    writeLock(500, T0 - 2 * MIN);
    runEveryMinute(T0, 3, (now) => [[500, T0 - 3 * MIN, (now - T0) / 1000, 100_000, OCBI]]);
    assert.deepEqual(notifications(), []);
  });

  test("a quiet writer outside processMatch is still detected as stalled", () => {
    writeLock(500, T0 - 10 * MIN);
    runEveryMinute(T0, 8, [[500, T0 - 11 * MIN, 12, 100_000, "/opt/custom-writer"]]);
    const sent = notifications();
    assert.equal(sent.filter((l) => l.includes("looks stalled")).length, 1);
    assert.equal(sent.filter((l) => l.includes("over 6 min")).length, 1);
  });

  test("a busy writer is long but not stalled", () => {
    writeLock(500, T0 - 10 * MIN);
    runEveryMinute(T0, 8, (now) => [[500, T0 - 11 * MIN, (now - T0) / 1000, 100_000, OCBI]]);
    assert.equal(notifications().filter((l) => l.includes("looks stalled")).length, 0);
  });

  test("a sleep gap restarts the confirmation", () => {
    writeLock(500, T0 - 7 * MIN);
    const rows = [[500, T0 - 8 * MIN, 1, 100_000, OCBI]];
    runMonitor(T0, rows);
    runMonitor(T0 + 60 * MIN, rows); // woke from sleep: a single sighting again
    assert.deepEqual(notifications(), []);
  });
});

describe("background worker lease", () => {
  function writeLease(pid, heartbeatMs) {
    const token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const lease = path.join(index, "background-worker.0123456789abcdef0123456789abcdef.lease");
    fs.mkdirSync(lease, { recursive: true });
    fs.writeFileSync(path.join(lease, "owner.json"), JSON.stringify({ version: 1, pid, startedAt: new Date(T0 - 60 * MIN).toISOString(), token }));
    fs.writeFileSync(path.join(lease, `heartbeat.${token}.json`), JSON.stringify({ version: 1, token, heartbeatAt: new Date(heartbeatMs).toISOString() }));
  }

  test("a live worker without heartbeat notifies; a dead one does not", () => {
    writeLease(700, T0 - 20 * MIN);
    runEveryMinute(T0, 2, []);
    assert.deepEqual(notifications(), []);
    runEveryMinute(T0 + 2 * MIN, 2, [[700, T0 - 61 * MIN, 5, 50_000, OCBI]]);
    assert.equal(notifications().filter((l) => l.includes("background worker not responding")).length, 1);
  });

  test("a fresh heartbeat is normal", () => {
    writeLease(700, T0);
    runEveryMinute(T0, 3, [[700, T0 - 61 * MIN, 5, 50_000, OCBI]]);
    assert.deepEqual(notifications(), []);
  });
});

describe("hook logs", () => {
  test("repeated busy refreshes notify once, resolve after the window and re-arm", () => {
    runMonitor(T0);
    for (let i = 0; i < 10; i += 1) appendHook(`wt${i}`, [`== busy: another index operation holds the store; skipped ${iso(T0 + 30_000)}`]);
    runMonitor(T0 + MIN);
    runEveryMinute(T0 + 2 * MIN, 5);
    assert.equal(notifications().length, 1);
    assert.match(notifications()[0], /store busy \(app\)\|Background refreshes found the app store busy 10 times in the last 30 minutes/);
    // The window passes and the incident resolves after clearAfterRuns quiet runs.
    const later = runEveryMinute(T0 + 32 * MIN, 4);
    assert.match(incidents(), /RESOLVED app:hook-busy/);
    // Inside the cooldown, a recurrence is logged but not notified.
    for (let i = 0; i < 10; i += 1) appendHook(`wt${i}`, [`== busy: another index operation holds the store; skipped ${iso(later + 30_000)}`]);
    runMonitor(later + MIN);
    assert.equal(notifications().length, 1);
    assert.match(incidents(), /REOPENED app:hook-busy .*not notified: reopened within cooldown/);
  });

  test("failures with a fingerprint mismatch raise refresh failures and an integrity failure", () => {
    runMonitor(T0);
    appendHook("wt", [
      "Vector fingerprint mismatch: vectors and vectors.meta.json do not belong to the same publication",
      `== exit 1 ${iso(T0 + 10_000)}`,
      "Vector fingerprint mismatch: vectors and vectors.meta.json do not belong to the same publication",
      `== exit 1 ${iso(T0 + 20_000)}`,
      "Preferred provider 'ollama' is not configured or authenticated",
      `== exit 1 ${iso(T0 + 30_000)}`,
    ]);
    runMonitor(T0 + MIN);
    runMonitor(T0 + 2 * MIN);
    const sent = notifications();
    assert.equal(sent.length, 2);
    assert.ok(sent.some((l) => l.includes("refresh failures (app)") && l.includes("failed 3 times")));
    assert.ok(sent.some((l) => l.includes("vector index integrity failure (app)")));
  });

  test("a line split across runs is read once, after it is complete", () => {
    runMonitor(T0);
    const file = path.join(hooks, "wt.log");
    for (let i = 0; i < 3; i += 1) {
      fs.appendFileSync(file, `== exit 1 ${iso(T0 + i * 1000)}`);
      runMonitor(T0 + (2 * i + 1) * 10_000);
      fs.appendFileSync(file, "\n");
      runMonitor(T0 + (2 * i + 2) * 10_000);
    }
    assert.equal(notifications().filter((l) => l.includes("failed 3 times")).length, 1);
  });

  test("a rotated log is read from its start", () => {
    runMonitor(T0);
    appendHook("wt", [`== exit 1 ${iso(T0 + 1000)}`]);
    runMonitor(T0 + MIN);
    fs.renameSync(path.join(hooks, "wt.log"), path.join(hooks, "wt.log.1"));
    appendHook("wt", [`== exit 1 ${iso(T0 + MIN + 1000)}`, `== exit 1 ${iso(T0 + MIN + 2000)}`]);
    runMonitor(T0 + 2 * MIN);
    assert.equal(notifications().filter((l) => l.includes("failed 3 times")).length, 1);
  });
});

describe("integrity record", () => {
  test("a record of the current generation notifies; a record of an older one does not", () => {
    publishGeneration("gen2");
    fs.writeFileSync(path.join(index, "vectors.integrity.json"), JSON.stringify({ version: 1, identity: "generation:gen1:abc:x:y", artifact: "vectors", reason: "fingerprint-mismatch", path: "p", detail: "d", detectedAt: iso(T0) }));
    runEveryMinute(T0, 2);
    assert.deepEqual(notifications(), []);
    fs.writeFileSync(path.join(index, "vectors.integrity.json"), JSON.stringify({ version: 1, identity: "generation:gen2:abc:x:y", artifact: "vectors", reason: "fingerprint-mismatch", path: "p", detail: "d", detectedAt: iso(T0) }));
    runEveryMinute(T0 + 2 * MIN, 3);
    assert.equal(notifications().length, 1);
    assert.match(notifications()[0], /vector index integrity failure \(app\)\|The app store recorded a broken vector publication/);
    // A repair publishes another generation: the incident resolves.
    publishGeneration("gen3");
    runEveryMinute(T0 + 5 * MIN, 3);
    assert.match(incidents(), /RESOLVED app:integrity/);
  });

  test("a published generation missing on disk for two runs notifies", () => {
    publishGeneration("gen1");
    fs.rmSync(path.join(index, "vectors.generations", "gen1"), { recursive: true });
    runMonitor(T0);
    assert.deepEqual(notifications(), []);
    runMonitor(T0 + MIN);
    assert.equal(notifications().filter((l) => l.includes("vector index files missing (app)")).length, 1);
  });
});

describe("resources", () => {
  test("sustained CPU across package processes notifies; other processes do not count", () => {
    const rows = (now) => [
      [800, T0 - 60 * MIN, (now - T0) / 1000, 200_000, OCBI],
      [801, T0 - 60 * MIN, (now - T0) / 1000, 200_000, "/opt/node /x/node_modules/open-codebase-index/dist/mcp-worker.js"],
      [900, T0 - 60 * MIN, (4 * (now - T0)) / 1000, 200_000, "/usr/bin/ollama runner"],
    ];
    runEveryMinute(T0, 15, rows);
    assert.deepEqual(notifications(), [], "under 15 sustained minutes");
    runEveryMinute(T0 + 15 * MIN, 2, rows);
    const sent = notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /OCBI: high CPU\|Codebase index processes have averaged about 200% CPU for 15 minutes/);
  });

  test("a CPU burst shorter than the sustain time is normal indexing", () => {
    runEveryMinute(T0, 20, (now, i) => [[800, T0 - 60 * MIN, i < 5 ? (now - T0) / 500 : 5 * 120, 200_000, OCBI]]);
    assert.deepEqual(notifications(), []);
  });

  test("sustained memory notifies", () => {
    runEveryMinute(T0, 7, [[800, T0 - 60 * MIN, 1, 9 * 1024 * 1024, OCBI]]);
    assert.equal(notifications().filter((l) => l.includes("high memory") && l.includes("9.0 GiB")).length, 1);
  });
});

describe("notifier and controls", () => {
  test("renotifies a long incident after renotifySeconds", () => {
    writeConfig({ thresholds: { renotifySeconds: 600, hookBusyCount: 1, hookWindowSeconds: 7200 } });
    runMonitor(T0);
    appendHook("wt", [`== busy: another index operation holds the store; skipped ${iso(T0 + 1000)}`]);
    runEveryMinute(T0 + MIN, 12);
    assert.equal(notifications().length, 2);
    assert.match(incidents(), /RENOTIFY app:hook-busy/);
  });

  test("rate limit caps notifications per hour", () => {
    writeConfig({ thresholds: { maxNotificationsPerHour: 1, hookBusyCount: 1, hookErrorCount: 1 } });
    runMonitor(T0);
    appendHook("wt", [`== busy: another index operation holds the store; skipped ${iso(T0 + 1000)}`, `== exit 1 ${iso(T0 + 2000)}`]);
    runMonitor(T0 + MIN);
    assert.equal(notifications().length, 1);
    assert.match(incidents(), /not notified: rate limit/);
  });

  test("a notifier others can write is never run", () => {
    fs.chmodSync(path.join(dir, "notify.sh"), 0o777);
    writeLock(500, T0 - 30 * MIN);
    runEveryMinute(T0, 3, [[500, T0 - 31 * MIN, 1, 1000, OCBI]]);
    assert.deepEqual(notifications(), []);
    assert.match(incidents(), /NOTIFIER-UNAVAILABLE .*writable by group or others/);
    assert.match(incidents(), /OPEN app:writer-long/);
  });

  test("dry run writes nothing and reports conditions", () => {
    writeLock(500, T0 - 30 * MIN);
    runMonitor(T0, [[500, T0 - 31 * MIN, 1, 1000, OCBI]]);
    const out = JSON.parse(runMonitor(T0 + MIN, [[500, T0 - 31 * MIN, 1, 1000, OCBI]], ["--dry-run"]));
    assert.ok(out.conditions.some((c) => c.key === "app:writer-long"));
    assert.ok(out.actions.some((a) => a.type === "open" && a.notify));
    assert.deepEqual(notifications(), []);
    assert.equal(incidents(), "");
    assert.equal(JSON.parse(fs.readFileSync(path.join(state, "state.json"), "utf-8")).lastRunMs, T0);
  });

  test("check-config resolves a repository config and rejects unsafe names", () => {
    const repoConfig = path.join(dir, "repo", "codebase-index", "config.json");
    fs.mkdirSync(path.dirname(repoConfig), { recursive: true });
    fs.writeFileSync(repoConfig, JSON.stringify({ storage: { indexPath: index } }));
    writeConfig({ stores: [{ name: "app", repositoryConfig: repoConfig }] });
    const out = JSON.parse(execFileSync(process.execPath, [MONITOR, "--config", configPath, "--check-config"], { encoding: "utf-8" }));
    assert.equal(out.stores[0].indexPath, index);
    assert.equal(out.stores[0].hookLogDir, path.join(dir, "repo", "codebase-index", "logs", "post-checkout"));
    writeConfig({ stores: [{ name: "a; rm -rf /", indexPath: index }] });
    assert.throws(() => execFileSync(process.execPath, [MONITOR, "--config", configPath, "--check-config"], { stdio: "pipe" }), /name must be/);
  });

  test("a missing store path notifies after two runs", () => {
    fs.rmSync(index, { recursive: true });
    runEveryMinute(T0, 2);
    assert.equal(notifications().filter((l) => l.includes("store not found (app)")).length, 1);
  });

  test("state stays bounded with many log files", () => {
    for (let i = 0; i < 300; i += 1) appendHook(`wt${i}`, [`== exit 0 ${iso(T0 - 90 * MIN)}`], T0 - 90 * MIN);
    runEveryMinute(T0, 3);
    const size = fs.statSync(path.join(state, "state.json")).size;
    assert.ok(size < 64 * 1024, `state is ${size} bytes`);
    fs.rmSync(path.join(hooks, "wt0.log"));
    runMonitor(T0 + 3 * MIN);
    assert.equal(JSON.parse(fs.readFileSync(path.join(state, "state.json"), "utf-8")).stores.app.files["wt0.log"], undefined);
  });
});

test("missing repository config does not silence another store", () => {
  writeConfig({ stores: [{ name: "gone", repositoryConfig: path.join(dir, "gone.json") }, { name: "app", indexPath: index }] });
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0, 2);
  assert.match(incidents(), /gone:config/);
  assert.match(incidents(), /app:store-missing/);
});

test("null notifier logs without calling the default script", () => {
  fs.mkdirSync(path.dirname(state));
  fs.copyFileSync(path.join(dir, "notify.sh"), path.join(dir, "ocbi-home", "ocbi-notify.sh"));
  writeConfig({ notifyScript: null });
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0, 2);
  assert.match(incidents(), /app:store-missing/);
  assert.deepEqual(notifications(), []);
});

test("first scan ignores old or undated integrity notices in a recently touched log", () => {
  appendHook("old", ["== integrity check: broken", "== start " + iso(T0 - 86400000), "== integrity check: broken", "== exit 0 " + iso(T0)], T0);
  runEveryMinute(T0, 2);
  assert.doesNotMatch(incidents(), /app:integrity/);
});

test("relative and default paths use the Git common directory", () => {
  const file = path.join(dir, "codebase-index", "config.json");
  fs.mkdirSync(path.dirname(file));
  writeConfig({ stores: [{ name: "app", repositoryConfig: file }] });
  for (const [storage, expected] of [[{}, "codebase-index/index"], [{ indexPath: "custom" }, "custom"]]) {
    fs.writeFileSync(file, JSON.stringify({ storage }));
    const result = JSON.parse(runMonitor(T0, [], ["--check-config"]));
    assert.equal(result.stores[0].indexPath, path.join(dir, expected));
  }
});

test("zero sustain durations disable resource alerts", () => {
  writeConfig({ thresholds: { rssSustainSeconds: 0, cpuSustainSeconds: 0 } });
  runEveryMinute(T0, 3, (now, i) => [[42, T0 - MIN, i * 120, 10000000, OCBI]]);
  assert.deepEqual(notifications(), []);
});

test("failed runs notify once until a successful check re-arms the alert", () => {
  const fail = () => {
    writeConfig({ thresholds: { writerLimitSecond: 60 } });
    for (let i = 0; i < 3; i++) assert.throws(() => runMonitor(T0 + i * MIN));
  };
  fail();
  assert.equal(incidents().match(/RUN-FAILED/g).length, 1);
  assert.equal(notifications().length, 1);
  writeConfig();
  runMonitor(T0 + 4 * MIN);
  fail();
  assert.equal(notifications().length, 2);
});

test("missing config uses the fallback notifier and invalid log-only config stays quiet", () => {
  fs.mkdirSync(path.dirname(state));
  fs.copyFileSync(path.join(dir, "notify.sh"), path.join(dir, "ocbi-home", "ocbi-notify.sh"));
  writeConfig({ notifyScript: null, thresholds: { unknown: 1 } });
  assert.throws(() => runMonitor(T0));
  assert.deepEqual(notifications(), []);
  fs.unlinkSync(configPath);
  assert.throws(() => runMonitor(T0 + MIN));
  assert.equal(notifications().length, 1);
});

function failFirstNotification() {
  const file = path.join(dir, "notify.sh");
  const original = fs.readFileSync(file, "utf8");
  const flag = path.join(dir, "failed-once");
  fs.writeFileSync(file, `#!/bin/sh\nif [ ! -e '${flag}' ]; then touch '${flag}'; exit 1; fi\n${original}`);
}

test("a failed monitor alert keeps the original error and retries only until delivery", () => {
  failFirstNotification();
  writeConfig({ thresholds: { writerLimitSecond: 60 } });
  assert.throws(() => runMonitor(T0), /unknown threshold writerLimitSecond/);
  assert.match(incidents(), /NOTIFY-FAILED monitor/);
  assert.deepEqual(notifications(), []);
  for (let i = 1; i <= 3; i++) assert.throws(() => runMonitor(T0 + i * MIN));
  assert.equal(incidents().match(/RUN-FAILED/g).length, 1);
  assert.equal(notifications().length, 1);
  assert.doesNotMatch(notifications()[0], /writerLimitSecond/);
});

test("a process listing error uses the configured state directory and honors a zero limit", () => {
  const custom = path.join(dir, "custom");
  writeConfig({ stateDir: custom, thresholds: { maxNotificationsPerHour: 0 } });
  const missing = ["--ps-file", path.join(dir, "missing")];
  assert.throws(() => runMonitor(T0, [], missing));
  assert.match(fs.readFileSync(path.join(custom, "incidents.log"), "utf8"), /RUN-FAILED/);
  assert.deepEqual(notifications(), []);
  runMonitor(T0 + MIN);
  assert.equal(fs.existsSync(path.join(custom, "run-failed.json")), false);
  assert.equal(incidents(), "");
});

test("an incident retries a failed notification only while the condition persists", () => {
  failFirstNotification();
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0, 2);
  assert.match(incidents(), /NOTIFY-FAILED app:store-missing/);
  assert.deepEqual(notifications(), []);
  runEveryMinute(T0 + 2 * MIN, 3);
  assert.equal(notifications().length, 1);
  assert.match(incidents(), /RETRY app:store-missing/);
  assert.equal(incidents().match(/OPEN app:store-missing/g).length, 1);
});

test("a missed alert clears without a late notification and can recur during cooldown", () => {
  failFirstNotification();
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0, 2);
  fs.mkdirSync(index);
  runEveryMinute(T0 + 2 * MIN, 3);
  assert.match(incidents(), /RESOLVED app:store-missing/);
  assert.deepEqual(notifications(), []);

  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0 + 5 * MIN, 3);
  assert.equal(notifications().length, 1);
  assert.match(notifications()[0], /store not found \(app\)/);
});

test("failed checks and incident retries share the hourly notification limit", () => {
  const thresholds = { maxNotificationsPerHour: 1 };
  writeConfig({ thresholds });
  failFirstNotification();
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0, 3);
  assert.match(incidents(), /RETRY app:store-missing .*rate limit/);
  writeConfig({ thresholds: { ...thresholds, unknown: 1 } });
  assert.throws(() => runMonitor(T0 + 5 * MIN));
  assert.deepEqual(notifications(), []);
  assert.throws(() => runMonitor(T0 + 62 * MIN));
  assert.equal(notifications().length, 1);
  writeConfig({ thresholds });
  runEveryMinute(T0 + 63 * MIN, 3);
  assert.equal(notifications().length, 1);
  runEveryMinute(T0 + 123 * MIN, 3);
  assert.equal(notifications().length, 2);
});

test("a new incident held back by failed checks uses the first free slot", () => {
  const thresholds = { maxNotificationsPerHour: 1, renotifySeconds: 0 };
  failFirstNotification();
  writeConfig({ thresholds: { ...thresholds, unknown: 1 } });
  assert.throws(() => runMonitor(T0));
  writeConfig({ thresholds });
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0 + MIN, 4);
  assert.match(incidents(), /OPEN app:store-missing .*rate limit/);
  assert.deepEqual(notifications(), []);
  runEveryMinute(T0 + 59 * MIN, 3);
  assert.equal(notifications().length, 1);
  assert.match(notifications()[0], /store not found/);
  assert.equal(incidents().match(/rate limit/g).length, 1);
});

test("a pending retry gives an untried incident a turn and logs a wait only once", () => {
  const second = path.join(dir, "second");
  fs.mkdirSync(second);
  writeConfig({
    stores: [{ name: "a", indexPath: index }, { name: "b", indexPath: second }],
    thresholds: { maxNotificationsPerHour: 1 },
  });
  failFirstNotification();
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0, 2);
  fs.rmdirSync(second);
  runEveryMinute(T0 + 2 * MIN, 5);
  assert.equal(incidents().match(/RETRY a:store-missing .*rate limit/g).length, 1);
  runEveryMinute(T0 + 60 * MIN, 3);
  assert.equal(notifications().length, 1);
  assert.match(notifications()[0], /store not found \(b\)/);
  runEveryMinute(T0 + 120 * MIN, 3);
  assert.equal(notifications().length, 2);
  assert.match(notifications()[1], /store not found \(a\)/);
});

test("disabled or unsafe notifiers pause retries without consuming attempts", () => {
  failFirstNotification();
  fs.rmSync(index, { recursive: true });
  runEveryMinute(T0, 2);
  writeConfig({ notifyScript: null });
  runEveryMinute(T0 + 2 * MIN, 3);
  writeConfig();
  fs.chmodSync(path.join(dir, "notify.sh"), 0o777);
  runEveryMinute(T0 + 5 * MIN, 2);
  assert.doesNotMatch(incidents(), /RETRY/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, "state.json"))).notifications, [T0 + MIN]);
  fs.chmodSync(path.join(dir, "notify.sh"), 0o700);
  runEveryMinute(T0 + 7 * MIN, 2);
  assert.equal(notifications().length, 1);
});

test("only the first occurrence of a failed check writes to stderr in log-only mode", () => {
  writeConfig({ notifyScript: null, thresholds: { unknown: 1 } });
  assert.throws(() => runMonitor(T0), /unknown threshold/);
  assert.throws(() => runMonitor(T0 + MIN), (error) => error.status === 1 && error.stderr === "");
  assert.equal(incidents().match(/RUN-FAILED/g).length, 1);
});
