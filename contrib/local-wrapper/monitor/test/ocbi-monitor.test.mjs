// Run with `node --test contrib/local-wrapper/monitor/test/ocbi-monitor.test.mjs`.
// Each test uses a temporary store and notifier. Most supply synthetic process listings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { FOOTPRINT_HELPER, isPackageProcess, measureMemory, nodeScript, parseClock, parseFootprint, parseHookLines, parsePs, safeText } from "../ocbi-monitor.mjs";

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
  test("the system process listing recognizes the test process as a live writer", {
    skip: !["darwin", "linux"].includes(process.platform) && "requires /bin/ps",
  }, () => {
    writeConfig({ memoryMetric: "rss" });
    writeLock(process.pid, Date.now());
    const live = JSON.parse(execFileSync(process.execPath, [MONITOR, "--config", configPath, "--dry-run"], {
      encoding: "utf-8",
      env: { ...process.env, TZ: "Pacific/Honolulu", OCBI_HOME: path.join(dir, "ocbi-home") },
    }));
    assert.ok(!live.notes.some((note) => note.includes("process that is gone")));
    const absent = JSON.parse(runMonitor(Date.now(), [], ["--dry-run"]));
    assert.ok(absent.notes.some((note) => note.includes("process that is gone")));
    assert.deepEqual(notifications(), []);
  });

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

describe("memory metric", () => {
  const GiB = 1024 * 1024 * 1024;
  const CBI = "/opt/homebrew/Cellar/node/26.1.0/bin/node /home/u/.local/share/ocbi/pkg/node_modules/open-codebase-index/dist/cbi.js index --project /p";
  const WORKER = "/opt/homebrew/bin/node --max-old-space-size=4096 /home/u/.local/share/ocbi/pkg/node_modules/open-codebase-index/dist/mcp-worker.js --host codex";

  /** Footprint helper output: [pid, bytes, startMs] rows or [pid, "err", errno]. */
  function footprintText(rows) {
    return rows.map(([pid, a, b]) => (a === "err" ? `${pid} err ${b}` : `${pid} ok ${Math.round(a)} ${Math.floor(b / 1000)} ${(b % 1000) * 1000}`)).join("\n") + "\n";
  }

  /** One run with a ps listing and footprint helper output (`null` makes the helper fail). */
  function runWithFootprint(nowMs, rows, footprints, args = []) {
    const file = path.join(dir, "footprint.txt");
    if (footprints === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, footprintText(footprints));
    return runMonitor(nowMs, rows, ["--footprint-file", file, ...args]);
  }

  const START = T0 - 60 * MIN;
  // The verified sample: an index at 3.5 GiB footprint while compression left 49 MiB resident.
  const compressed = [
    [801, START, 1, 49 * 1024, CBI],
    [802, START, 1, 60 * 1024, OCBI],
    [803, START, 1, 70 * 1024, WORKER],
  ];
  const compressedFootprints = [[801, 3602 * 1024 * 1024, START], [802, 3 * GiB, START], [803, 2.5 * GiB, START]];

  test("the installed engines match; commands that only mention them do not", () => {
    const match = ["/node_modules/open-codebase-index/dist/", "/node_modules/opencode-codebase-index/dist/"];
    const is = (command) => isPackageProcess({ command }, match);
    assert.ok(is(OCBI));
    assert.ok(is(CBI));
    assert.ok(is(WORKER));
    assert.ok(is("/usr/local/bin/node --require /x/hook.cjs /Users/a b/node_modules/opencode-codebase-index/dist/cli.js --host codex"));
    assert.equal(nodeScript("/usr/bin/node /a b/dist/cli.js --host x"), "/a b/dist/cli.js");
    assert.equal(nodeScript("/Applications/My Tools/bin/node /a/dist/cbi.js index"), "/a/dist/cbi.js");
    for (const command of [
      "/usr/bin/grep -r foo /h/node_modules/open-codebase-index/dist/cli.js",
      "tail -f /h/node_modules/open-codebase-index/dist/cbi.js",
      "/usr/bin/vim /h/node_modules/open-codebase-index/dist/mcp-worker.js",
      "/bin/sh -c /opt/node /h/node_modules/open-codebase-index/dist/cli.js",
      "/opt/node /other/tool.js /h/node_modules/open-codebase-index/dist/cli.js",
      "/opt/node -e require('/h/node_modules/open-codebase-index/dist/cli.js')",
      "/opt/node /h/node_modules/open-codebase-index/dist-old/cli.js",
      "/opt/node relative/node_modules/open-codebase-index/dist/cli.js",
    ]) assert.equal(is(command), false, command);
  });

  test("Node options with separate values do not hide package workers", () => {
    const script = "/opt/node_modules/open-codebase-index/dist/mcp-worker.js";
    for (const flags of [
      "--env-file /tmp/profile", "--env-file-if-exists .env", "--input-type module", "--inspect-port 9131",
      "--env-file=.env --require /opt/preload.cjs", "--disable-warning ExperimentalWarning",
      "--unhandled-rejections strict", "--report-dir /tmp/reports", "--watch-path /tmp/source",
    ]) {
      assert.equal(nodeScript(`node ${flags} ${script}`), script);
      assert.equal(nodeScript(`node ${flags} /tmp/other.js ${script}`), "/tmp/other.js");
    }
  });

  test("a delayed ps listing still identifies live processes and rejects reused pids", () => {
    // The sample is 20 seconds late. The kernel reports start times with subsecond precision.
    const listing = [
      ` 801 Wed Dec 16 09:00:00 2026  3:12.45 50176 ${CBI}`,
      ` 802 Wed Dec  2 09:00:00 2026  1-06:10:33 2048 ${OCBI}`,
    ].join("\n");
    const rows = parsePs(listing, T0 - 20_000);
    assert.deepEqual(rows.map((row) => row.startMs), [START, START - 14 * 86400_000]);
    assert.deepEqual(rows, parsePs(listing, T0));
    const byPid = new Map([
      [801, { startMs: START + 900, footprintBytes: 9 * GiB }],
      [802, { startMs: T0, footprintBytes: 2 * GiB }],
    ]);
    const memory = measureMemory(rows, { byPid });
    assert.equal(memory.footprintProcesses, 1);
    assert.equal(memory.goneProcesses, 1);
    assert.equal(memory.totalMiB, 9 * 1024);
  });

  test("helper output parses; a gone or reused pid is left out and an unreadable one falls back", () => {
    const byPid = parseFootprint("10 ok 2147483648 1797400000 250000\n11 err 3\n12 err 1\n13 ok 1048576 1797400000 0\nnoise\n");
    assert.deepEqual(byPid.get(10), { footprintBytes: 2 * GiB, startMs: 1797400000250 });
    const start = 1797400000000;
    const rows = [10, 11, 12, 13, 14].map((pid) => ({ pid, startMs: pid === 13 ? start - 3600_000 : start, rssKiB: 1024 }));
    const memory = measureMemory(rows, { byPid });
    assert.equal(memory.metric, "footprint");
    assert.equal(memory.footprintProcesses, 1);
    assert.equal(memory.goneProcesses, 2, "pid 11 exited and pid 13 is another process now");
    assert.equal(memory.rssProcesses, 2, "pid 12 is not readable and pid 14 got no reply");
    assert.equal(memory.totalMiB, 2048 + 2);
    const denied = measureMemory([{ pid: 12, startMs: start, rssKiB: 2048 }], { byPid });
    assert.equal(denied.metric, "rss");
    assert.match(denied.reason, /footprint unreadable \(1\)/);
  });

  test("a sustained high footprint notifies while resident memory stays low", () => {
    for (let i = 0; i < 5; i += 1) runWithFootprint(T0 + i * MIN, compressed, compressedFootprints);
    assert.deepEqual(notifications(), [], "under the 5 sustained minutes");
    const out = JSON.parse(runWithFootprint(T0 + 5 * MIN, compressed, compressedFootprints, ["--dry-run"]));
    assert.equal(out.metrics.memory.metric, "footprint");
    assert.equal(out.metrics.memory.rssMiB, 179);
    assert.equal(out.metrics.memory.totalMiB, 3602 + 3072 + 2560);
    runWithFootprint(T0 + 5 * MIN, compressed, compressedFootprints);
    runWithFootprint(T0 + 6 * MIN, compressed, compressedFootprints);
    const sent = notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^2\|OCBI: high memory\|Codebase index processes have used about 9\.0 GiB of memory \(physical footprint, compressed memory included\) for 5 minutes\.$/);
    assert.match(incidents(), /OPEN memory OCBI: high memory/);
    assert.doesNotMatch(incidents(), /MEMORY-METRIC/);
  });

  test("a high memory reading starts the timer at that observation", () => {
    runWithFootprint(T0, compressed, compressedFootprints.map(([pid, , start]) => [pid, GiB, start]));
    for (let i = 1; i <= 5; i += 1) runWithFootprint(T0 + i * MIN, compressed, compressedFootprints);
    assert.deepEqual(notifications(), [], "only four minutes since the first high reading");
    runWithFootprint(T0 + 6 * MIN, compressed, compressedFootprints);
    assert.equal(notifications().length, 1);
  });

  test("the same processes measured by resident memory alone never alert", () => {
    writeConfig({ memoryMetric: "rss" });
    for (let i = 0; i < 10; i += 1) runWithFootprint(T0 + i * MIN, compressed, compressedFootprints);
    assert.deepEqual(notifications(), []);
    assert.equal(incidents(), "", "resident memory by configuration is not a degradation");
  });

  test("normal memory pressure stays quiet, including high resident memory of shared pages", () => {
    const rows = [[801, START, 1, 6 * 1024 * 1024, CBI], [802, START, 1, 3 * 1024 * 1024, OCBI]];
    for (let i = 0; i < 12; i += 1) runWithFootprint(T0 + i * MIN, rows, [[801, 2 * GiB, START], [802, 1 * GiB, START]]);
    assert.deepEqual(notifications(), []);
    assert.equal(incidents(), "");
  });

  test("a failing helper falls back to resident memory, logs once and logs recovery once", () => {
    const rows = [[801, START, 1, 9 * 1024 * 1024, CBI]];
    for (let i = 0; i < 7; i += 1) runWithFootprint(T0 + i * MIN, rows, null);
    const sent = notifications();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /used about 9\.0 GiB of resident memory for 5 minutes/);
    assert.equal(incidents().match(/MEMORY-METRIC rss \(physical footprint unavailable: footprint helper failed: ENOENT\)/g).length, 1);
    for (let i = 7; i < 10; i += 1) runWithFootprint(T0 + i * MIN, rows, [[801, 1 * GiB, START]]);
    assert.equal(incidents().match(/MEMORY-METRIC footprint$/gm).length, 1);
    assert.equal(incidents().match(/MEMORY-METRIC/g).length, 2);
    assert.match(incidents(), /RESOLVED memory/);
  });

  test("a switch of metric restarts the sustain time instead of mixing metrics", () => {
    const rows = [[801, START, 1, 9 * 1024 * 1024, CBI]];
    for (let i = 0; i < 4; i += 1) runWithFootprint(T0 + i * MIN, rows, [[801, 9 * GiB, START]]);
    for (let i = 4; i < 9; i += 1) runWithFootprint(T0 + i * MIN, rows, null);
    assert.deepEqual(notifications(), [], "neither metric held for 5 minutes");
    runWithFootprint(T0 + 9 * MIN, rows, null);
    assert.equal(notifications().length, 1);
  });

  test("a process without a readable footprint is counted by resident memory and named in the alert", () => {
    const rows = [...compressed, [804, START, 1, 2 * 1024 * 1024, OCBI]];
    const footprints = [...compressedFootprints, [804, "err", 1]];
    for (let i = 0; i < 7; i += 1) runWithFootprint(T0 + i * MIN, rows, footprints);
    assert.match(notifications()[0], /about 11\.0 GiB of memory \(physical footprint, compressed memory included; resident memory for 1 process\)/);
  });

  test("a reused pid does not lend its footprint to the listed process", () => {
    const rows = [[801, START, 1, 100 * 1024, CBI]];
    for (let i = 0; i < 8; i += 1) runWithFootprint(T0 + i * MIN, rows, [[801, 20 * GiB, T0 + i * MIN]]);
    assert.deepEqual(notifications(), []);
  });

  test("memoryMetric is validated and check-config reports the metric", () => {
    writeConfig({ memoryMetric: "footprint" });
    assert.throws(() => runMonitor(T0, [], ["--check-config"]), /memoryMetric must be one of auto, rss/);
    writeConfig({ memoryMetric: "rss" });
    assert.deepEqual(JSON.parse(runMonitor(T0, [], ["--check-config"])).memory, { configured: "rss", metric: "rss", reason: "memoryMetric is rss" });
  });
});

describe("memory metric on this machine", { skip: process.platform !== "darwin" && "macOS only" }, () => {
  test("the helper reads a disposable process's footprint, and an independent sample agrees", async () => {
    const script = path.join(dir, "ocbi-fixture", "hold.js");
    fs.mkdirSync(path.dirname(script));
    fs.writeFileSync(script, "const kept = []; for (let i = 0; i < 6; i += 1) kept.push(Buffer.alloc(64 * 1024 * 1024, 1)); process.stdout.write('ready\\n'); setInterval(() => kept.length, 1000);\n");
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise((resolve, reject) => {
        child.stdout.once("data", resolve);
        child.once("exit", () => reject(new Error("fixture exited")));
      });
      writeConfig({ processMatch: [path.join(dir, "ocbi-fixture") + "/"], notifyScript: null });
      // Simulate the LaunchAgent being delayed between taking the run time and sampling ps.
      const args = [MONITOR, "--config", configPath, "--dry-run", "--now", iso(Date.now() - 20_000)];
      const out = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf-8", env: { ...process.env, OCBI_HOME: path.join(dir, "ocbi-home") } }));
      assert.equal(out.metrics.processes, 1);
      assert.equal(out.metrics.memory.metric, "footprint");
      assert.equal(out.metrics.memory.footprintProcesses, 1);
      const helperMiB = out.metrics.memory.totalMiB;
      assert.ok(helperMiB >= 384 && helperMiB < 1024, `footprint ${helperMiB} MiB`);
      // Independent read-only samples: top's MEM column and footprint(1), both Apple tools.
      const top = execFileSync("/usr/bin/top", ["-l", "1", "-s", "0", "-stats", "pid,mem", "-pid", String(child.pid)], { encoding: "utf-8" });
      const topLine = new RegExp(`^\\s*${child.pid}\\s+(\\d+(?:\\.\\d+)?)([KMG])`, "m").exec(top);
      assert.ok(topLine, top);
      const topMiB = Number(topLine[1]) * { K: 1 / 1024, M: 1, G: 1024 }[topLine[2]];
      assert.ok(Math.abs(topMiB - helperMiB) <= 8, `top ${topMiB} MiB, helper ${helperMiB} MiB`);
      const direct = parseFootprint(execFileSync("/usr/bin/perl", ["-e", FOOTPRINT_HELPER, String(child.pid)], { encoding: "utf-8" })).get(child.pid);
      assert.ok(Math.abs(direct.startMs - (Date.now() - 60_000)) < 120_000);
      if (fs.existsSync("/usr/bin/footprint")) {
        const sample = /Footprint: (\d+(?:\.\d+)?) ([KMG])B/.exec(execFileSync("/usr/bin/footprint", ["-p", String(child.pid)], { encoding: "utf-8" }));
        const sampleMiB = Number(sample[1]) * { K: 1 / 1024, M: 1, G: 1024 }[sample[2]];
        assert.ok(Math.abs(sampleMiB - helperMiB) <= 8, `footprint(1) ${sampleMiB} MiB, helper ${helperMiB} MiB`);
      }
      // Asking for a pid that is gone, or one of root, never fails the run.
      const other = parseFootprint(execFileSync("/usr/bin/perl", ["-e", FOOTPRINT_HELPER, "1", "99999999"], { encoding: "utf-8" }));
      assert.ok(other.get(1).errno > 0);
      assert.equal(other.get(99999999).errno, 3);
    } finally {
      child.kill();
    }
  });
});

describe("partial indexing", () => {
  // The summary formatIndexStats prints, for files a checkout lost while a refresh read it.
  const vanished = (count, at = T0) => `Files not indexed (${count}): ${Array.from({ length: 10 }, (_, i) => `packages/foo/src/x${i}.ts: ENOENT: no such file or directory, open '/tmp/wt-${at}/packages/foo/src/x${i}.ts'`).join(", ")}...`;
  const noChunks = (count) => `Files not indexed (${count}): ${Array.from({ length: 10 }, (_, i) => `assets/empty${i}.json`).join(", ")}...`;
  const header = (ms) => `== ${iso(ms)} /tmp/wt-${ms} feature/x abc1234`;
  const partialAlerts = () => notifications().filter((l) => l.includes("refresh left files unindexed"));

  test("an appended exit still needs a timestamp for a partial refresh", () => {
    const { passes } = parseHookLines([vanished(250), "== exit 0"], { integrity: false }, T0);
    assert.deepEqual(passes, [{ ms: null, partial: 250, success: true }]);
  });

  test("a skip or failed start separates a pending summary from a later exit", () => {
    for (const boundary of [
      `== skipped ${iso(T0)}: the store's vector index is broken`,
      `== ${iso(T0)} failed to start a refresh`,
    ]) {
      const { passes } = parseHookLines(
        [boundary, `== exit 0 ${iso(T0 + MIN)}`],
        { integrity: false, partial: 250 },
        null,
      );
      assert.deepEqual(passes, [{ ms: T0 + MIN, partial: null, success: true }]);
    }
  });

  test("a summary with read failures is dated by its own exit line and nothing after it", () => {
    const { passes, pending } = parseHookLines([
      header(T0),
      vanished(3114),
      `== exit 0 ${iso(T0 + MIN)}`,
      header(T0 + 2 * MIN),
      noChunks(500),
      `== exit 0 ${iso(T0 + 3 * MIN)}`,
      header(T0 + 4 * MIN),
      vanished(200),
      header(T0 + 5 * MIN),
      `== exit 0 ${iso(T0 + 6 * MIN)}`,
      header(T0 + 7 * MIN),
      vanished(150),
      `== busy: another index operation holds the store; skipped ${iso(T0 + 8 * MIN)}`,
      header(T0 + 9 * MIN),
      vanished(120),
    ], { integrity: false }, null);
    assert.deepEqual(passes, [
      { ms: T0 + MIN, partial: 3114, success: true },
      { ms: T0 + 3 * MIN, partial: null, success: true },
      { ms: T0 + 6 * MIN, partial: null, success: true },
    ]);
    assert.equal(pending.partial, 120);
  });

  test("a refresh that exits 0 after a checkout vanished notifies once without file names", () => {
    runMonitor(T0);
    appendHook("wt", [header(T0 + 10_000), vanished(3114), `== exit 0 ${iso(T0 + 50_000)}`]);
    runEveryMinute(T0 + MIN, 5);
    const sent = partialAlerts();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^2\|OCBI: refresh left files unindexed \(app\)\|A background refresh of the app store finished without 3114 files/);
    assert.doesNotMatch(sent[0], /ENOENT|\/tmp|packages|\.ts|Run/);
    assert.match(incidents(), /OPEN app:partial-index/);
    assert.deepEqual(notifications(), sent);
  });

  test("files without extractable chunks, small counts and an unrelated pass raise nothing", () => {
    runMonitor(T0);
    appendHook("chunks", [header(T0 + 1000), noChunks(3114), `== exit 0 ${iso(T0 + 2000)}`]);
    appendHook("small", [header(T0 + 1000), vanished(99), `== exit 0 ${iso(T0 + 2000)}`]);
    appendHook("other", [header(T0 + 1000), vanished(3114), header(T0 + 3000), `== exit 0 ${iso(T0 + 4000)}`]);
    appendHook("busy", [header(T0 + 1000), vanished(3114), `== busy: another index operation holds the store; skipped ${iso(T0 + 4000)}`]);
    runEveryMinute(T0 + MIN, 3);
    assert.deepEqual(notifications(), []);
    assert.doesNotMatch(incidents(), /partial-index/);
  });

  for (const code of ["1", "signal"]) {
    test(`a queued exit ${code} cannot hide a partial pass in the same read`, () => {
      runMonitor(T0);
      appendHook("wt", [
        header(T0 + 1000), vanished(3114), `== exit 0 ${iso(T0 + 2000)}`,
        header(T0 + 3000), `== exit ${code} ${iso(T0 + 4000)}`,
      ]);
      runMonitor(T0 + MIN);
      assert.equal(partialAlerts().length, 1);
    });

    test(`a later exit ${code} cannot resolve an open partial incident`, () => {
      runMonitor(T0);
      appendHook("wt", [header(T0 + 1000), vanished(3114), `== exit 0 ${iso(T0 + 2000)}`]);
      runMonitor(T0 + MIN);
      appendHook("wt", [header(T0 + MIN + 1000), `== exit ${code} ${iso(T0 + MIN + 2000)}`]);
      runEveryMinute(T0 + 2 * MIN, 4);
      assert.equal(partialAlerts().length, 1);
      assert.doesNotMatch(incidents(), /RESOLVED app:partial-index/);
      appendHook("wt", [header(T0 + 6 * MIN), `== exit 0 ${iso(T0 + 6 * MIN + 1000)}`]);
      runEveryMinute(T0 + 7 * MIN, 3);
      assert.match(incidents(), /RESOLVED app:partial-index/);
    });
  }

  test("a failed refresh can report many missing files, including a mix of read errors and empty files", () => {
    runMonitor(T0);
    const mixed = noChunks(150).replace("assets/empty0.json", "lib/a.ts: ENOENT: no such file or directory");
    appendHook("wt", [header(T0 + 1000), mixed, `== exit 1 ${iso(T0 + 2000)}`]);
    runMonitor(T0 + MIN);
    assert.match(partialAlerts()[0], /150 files, some because they could not be read/);
    appendHook("wt", [header(T0 + MIN + 1000), vanished(1), `== exit 1 ${iso(T0 + MIN + 2000)}`]);
    runEveryMinute(T0 + 2 * MIN, 4);
    assert.doesNotMatch(incidents(), /RESOLVED app:partial-index/);
  });

  test("a summary whose exit line arrives in a later run is still associated with it", () => {
    runMonitor(T0);
    appendHook("wt", [header(T0 + 1000), vanished(3114)]);
    runMonitor(T0 + MIN);
    assert.deepEqual(partialAlerts(), []);
    appendHook("wt", [`== exit 0 ${iso(T0 + MIN + 30_000)}`]);
    runMonitor(T0 + 2 * MIN);
    assert.equal(partialAlerts().length, 1);
  });

  test("old partial passes and undated exits on a first read raise nothing", () => {
    const old = T0 - 120 * MIN;
    appendHook("old", [header(old), vanished(3114, old), `== exit 0 ${iso(old + 1000)}`], T0 - MIN);
    appendHook("undated", [vanished(3114), "== exit 0"], T0 - MIN);
    appendHook("ancient", [header(old), vanished(3114, old), `== exit 0 ${iso(old + 1000)}`], old);
    runEveryMinute(T0, 3);
    assert.deepEqual(notifications(), []);
  });

  test("repeated partial passes stay one incident; a later clean pass of that checkout clears it", () => {
    runMonitor(T0);
    appendHook("wt", [header(T0 + 1000), vanished(3114), `== exit 0 ${iso(T0 + 2000)}`]);
    appendHook("wt2", [header(T0 + 1000), vanished(500), `== exit 0 ${iso(T0 + 2000)}`]);
    runMonitor(T0 + MIN);
    appendHook("wt", [header(T0 + MIN + 1000), vanished(3000), `== exit 0 ${iso(T0 + MIN + 2000)}`]);
    runMonitor(T0 + 2 * MIN);
    assert.equal(partialAlerts().length, 1);
    appendHook("wt", [header(T0 + 2 * MIN + 1000), `== exit 0 ${iso(T0 + 2 * MIN + 2000)}`]);
    appendHook("wt2", [header(T0 + 2 * MIN + 1000), `== exit 0 ${iso(T0 + 2 * MIN + 2000)}`]);
    runEveryMinute(T0 + 3 * MIN, 4);
    assert.match(incidents(), /RESOLVED app:partial-index/);
    assert.equal(partialAlerts().length, 1);
  });

  test("an incident that nothing renews resolves once the window passes", () => {
    writeConfig({ thresholds: { hookWindowSeconds: 600 } });
    runMonitor(T0);
    appendHook("wt", [header(T0 + 1000), vanished(3114), `== exit 0 ${iso(T0 + 2000)}`]);
    runEveryMinute(T0 + MIN, 14);
    assert.equal(partialAlerts().length, 1);
    assert.match(incidents(), /RESOLVED app:partial-index/);
  });

  test("the count is configurable and zero disables the check", () => {
    writeConfig({ thresholds: { partialIndexFileCount: 10 } });
    runMonitor(T0);
    appendHook("wt", [header(T0 + 1000), vanished(12), `== exit 0 ${iso(T0 + 2000)}`]);
    runMonitor(T0 + MIN);
    assert.equal(partialAlerts().length, 1);
    fs.rmSync(state, { recursive: true, force: true });
    fs.rmSync(notified, { force: true });
    writeConfig({ thresholds: { partialIndexFileCount: 0 } });
    runMonitor(T0 + 2 * MIN);
    appendHook("wt", [header(T0 + 2 * MIN + 1000), vanished(3114), `== exit 0 ${iso(T0 + 2 * MIN + 2000)}`]);
    runEveryMinute(T0 + 3 * MIN, 2);
    assert.deepEqual(notifications(), []);
  });

  test("a rotated log keeps its partial pass and drops a summary still waiting for its exit", () => {
    runMonitor(T0);
    appendHook("wt", [header(T0 + 1000), vanished(3114), `== exit 0 ${iso(T0 + 2000)}`, header(T0 + 3000), vanished(3114)]);
    runMonitor(T0 + MIN);
    assert.equal(partialAlerts().length, 1);
    fs.renameSync(path.join(hooks, "wt.log"), path.join(hooks, "wt.log.1"));
    appendHook("wt", [`== exit 0 ${iso(T0 + MIN + 1000)}`]);
    runMonitor(T0 + 2 * MIN);
    // The exit closes nothing it can see, so it is a clean pass and the incident starts to clear.
    runEveryMinute(T0 + 3 * MIN, 3);
    assert.match(incidents(), /RESOLVED app:partial-index/);
    assert.equal(partialAlerts().length, 1);
  });

  test("dry run reports the condition and sends nothing", () => {
    runMonitor(T0);
    appendHook("wt", [header(T0 + 1000), vanished(3114), `== exit 0 ${iso(T0 + 2000)}`]);
    const out = JSON.parse(runMonitor(T0 + MIN, [], ["--dry-run"]));
    assert.ok(out.conditions.some((c) => c.key === "app:partial-index"));
    assert.deepEqual(notifications(), []);
  });
});
