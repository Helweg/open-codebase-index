#!/usr/bin/env node
// Usage: ocbi-monitor.mjs [--config PATH] [--state-dir PATH] [--dry-run] [--check-config]
//
// A read-only health monitor for local open-codebase-index stores, meant to run every minute from
// launchd (or a systemd timer, or cron). Each run reads a few small files per configured store,
// one `ps` listing and, on macOS, the footprint of the package processes, compares them with what
// the previous run saw, and flags:
//   writer-long       the shared writer (`<index>/indexing.lock`) is held past the follower limit
//   writer-stalled    ... and its process neither uses CPU nor writes to the store
//   worker-stalled    a background worker lease whose live process stopped its heartbeat
//   hook-busy         the post-checkout refresh found the store busy many times in a window
//   hook-errors       the post-checkout refresh failed repeatedly in a window
//   partial-index     a refresh finished, even with exit 0, leaving many files unindexed, and its
//                     summary shows files it could not read (a checkout that changed under it)
//   integrity         a live `vectors.integrity.json`, a published generation that is gone, or a
//                     refresh that reported a broken vector index
//   cpu, memory       sustained CPU or memory across all package processes (memory is the
//                     macOS physical footprint when it can be read, resident memory otherwise)
//   store-missing     a configured index path is not there
// It never repairs, never runs `ocbi status` or an index, and never writes outside its state dir.
// Each incident notifies once through ocbi-notify.sh with a fixed title and body (no action
// command), is logged to <state>/incidents.log, and re-arms after it has cleared.
//
// --dry-run       evaluate and print the verdict as JSON; no state, log or notification is written
// --check-config  print the resolved configuration and exit
// Test seams: --now ISO, --ps-file PATH (ps output to read instead of running ps) and
// --footprint-file PATH (footprint helper output to read instead of running it; without it, a
// --ps-file run measures resident memory).

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const STATE_VERSION = 1;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_LOG_READ_BYTES = 256 * 1024;
const MAX_FILES_PER_STORE = 5000;
const MAX_EVENTS = 500;
const INCIDENT_LOG_ROTATE_BYTES = 1024 * 1024;
const STORE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const ISO_TS = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/;
const STORE_ACTIVITY_FILES = ["codebase.db", "codebase.db-wal", "inverted-index.json", "vectors.pointer.json", "vectors.meta.json", "vectors.generations"];

export const DEFAULT_THRESHOLDS = Object.freeze({
  writerLimitSeconds: 360,
  writerStallSeconds: 300,
  writerStallCpuPercent: 2,
  workerHeartbeatStaleSeconds: 600,
  hookWindowSeconds: 1800,
  hookBusyCount: 10,
  hookErrorCount: 3,
  partialIndexFileCount: 100,
  cpuPercent: 150,
  cpuSustainSeconds: 900,
  rssTotalMiB: 8192,
  rssSustainSeconds: 300,
  clearAfterRuns: 3,
  renotifySeconds: 21600,
  reopenCooldownSeconds: 1800,
  maxNotificationsPerHour: 6,
});

const DEFAULT_PROCESS_MATCH = ["/node_modules/open-codebase-index/dist/", "/node_modules/opencode-codebase-index/dist/"];
const MEMORY_METRICS = ["auto", "rss"];
const MAX_FOOTPRINT_PIDS = 512;
const PERL = "/usr/bin/perl";

// ---------------------------------------------------------------------------------------------
// Configuration

function expandHome(p) {
  if (typeof p !== "string") return p;
  if (p === "~") return os.homedir();
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function ocbiHome(env) {
  return env.OCBI_HOME || path.join(env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "ocbi");
}

export function defaultConfigPath(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "ocbi", "monitor.json");
}

function readJsonFile(file, limit = MAX_JSON_BYTES) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size > limit) throw new Error(`${file} is larger than ${limit} bytes`);
    const buffer = Buffer.alloc(size);
    fs.readSync(fd, buffer, 0, size, 0);
    return JSON.parse(buffer.toString("utf-8"));
  } finally {
    fs.closeSync(fd);
  }
}

function tryReadJson(file, limit) {
  try {
    return readJsonFile(file, limit);
  } catch {
    return null;
  }
}

/** Reads and validates the configuration; throws an Error naming the first problem. */
export function loadConfig(configPath, env = process.env, overrides = {}) {
  const raw = readJsonFile(configPath, 1024 * 1024);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("the configuration must be a JSON object");
  const home = ocbiHome(env);
  const thresholds = { ...DEFAULT_THRESHOLDS };
  for (const [key, value] of Object.entries(raw.thresholds ?? {})) {
    if (!(key in DEFAULT_THRESHOLDS)) throw new Error(`unknown threshold ${key}`);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`threshold ${key} must be a number of 0 or more`);
    thresholds[key] = value;
  }
  const intervalSeconds = raw.intervalSeconds ?? 60;
  if (typeof intervalSeconds !== "number" || intervalSeconds < 10) throw new Error("intervalSeconds must be 10 or more");
  const processMatch = raw.processMatch ?? DEFAULT_PROCESS_MATCH;
  if (!Array.isArray(processMatch) || processMatch.some((m) => typeof m !== "string" || m.length < 4)) {
    throw new Error("processMatch must be a list of substrings of at least 4 characters");
  }
  const memoryMetric = raw.memoryMetric ?? "auto";
  if (!MEMORY_METRICS.includes(memoryMetric)) throw new Error(`memoryMetric must be one of ${MEMORY_METRICS.join(", ")}`);
  if (!Array.isArray(raw.stores) || raw.stores.length === 0) throw new Error("stores must list at least one store");
  const names = new Set();
  const stores = raw.stores.map((entry, i) => {
    if (typeof entry !== "object" || entry === null) throw new Error(`stores[${i}] must be an object`);
    const { name } = entry;
    if (typeof name !== "string" || !STORE_NAME.test(name)) {
      throw new Error(`stores[${i}].name must be 1-40 letters, digits, dots, dashes or underscores`);
    }
    if (names.has(name)) throw new Error(`store name ${name} is used twice`);
    names.add(name);
    let indexPath = expandHome(entry.indexPath);
    let hookLogDir = expandHome(entry.hookLogDir);
    if (entry.repositoryConfig !== undefined) {
      const repoConfigPath = expandHome(entry.repositoryConfig);
      if (typeof repoConfigPath !== "string" || !path.isAbsolute(repoConfigPath)) throw new Error(`stores[${i}].repositoryConfig must be an absolute path`);
      hookLogDir ??= path.join(path.dirname(repoConfigPath), "logs", "post-checkout");
      if (indexPath === undefined) {
        try {
          const repoConfig = readJsonFile(repoConfigPath, 1024 * 1024);
          const configured = repoConfig.storage?.indexPath ?? "codebase-index/index";
          if (typeof configured !== "string" || !configured.trim()) throw new Error("invalid index path");
          indexPath = path.resolve(path.dirname(path.dirname(repoConfigPath)), expandHome(configured));
        } catch {
          return { name, repositoryConfigUnavailable: true, indexPath: null, hookLogDir };
        }
      }
    }
    for (const [field, value] of [["indexPath", indexPath], ["hookLogDir", hookLogDir]]) {
      if (value !== undefined && (typeof value !== "string" || !path.isAbsolute(value))) {
        throw new Error(`stores[${i}].${field} must be an absolute path`);
      }
    }
    if (indexPath === undefined) throw new Error(`stores[${i}] needs indexPath or repositoryConfig`);
    return { name, indexPath, hookLogDir: hookLogDir ?? null };
  });
  const stateDir = expandHome(overrides.stateDir ?? raw.stateDir ?? path.join(home, "monitor"));
  const notifyScript = raw.notifyScript === null ? null : expandHome(raw.notifyScript ?? path.join(home, "ocbi-notify.sh"));
  if (!path.isAbsolute(stateDir)) throw new Error("stateDir must be an absolute path");
  if (notifyScript !== null && !path.isAbsolute(notifyScript)) throw new Error("notifyScript must be an absolute path or null");
  return { configPath, intervalSeconds, thresholds, processMatch, memoryMetric, stores, stateDir, notifyScript };
}

// ---------------------------------------------------------------------------------------------
// Processes

/** Seconds in a ps elapsed or cpu time: [[dd-]hh:]mm:ss[.cc]. */
export function parseClock(value) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
}

/** Rows of `ps -axww -o pid=,lstart=,time=,rss=,command=` in UTC. Also accepts elapsed times in fixtures. */
export function parsePs(text, nowMs) {
  const rows = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4}|\S+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const elapsed = parseClock(match[2]);
    const startMs = elapsed === null ? Date.parse(`${match[2]} GMT`) : nowMs - elapsed * 1000;
    const cpu = parseClock(match[3]);
    if (!Number.isFinite(startMs) || cpu === null) continue;
    rows.push({
      pid: Number(match[1]),
      startMs,
      cpuSeconds: cpu,
      rssKiB: Number(match[4]),
      command: match[5],
    });
  }
  return rows;
}

function readProcesses(options, nowMs) {
  const text = options.psFile
    ? fs.readFileSync(options.psFile, "utf-8")
    : execFileSync("/bin/ps", ["-axww", "-o", "pid=,lstart=,time=,rss=,command="], {
      encoding: "utf-8",
      // The background job can wait seconds to start ps. An absolute start time keeps
      // that delay out of the identity check, even across a daylight-saving transition.
      env: { LC_ALL: "C", TZ: "UTC0", PATH: "/usr/bin:/bin" },
      // Background jobs can be throttled while the machine is under load.
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  const rows = parsePs(text, nowMs);
  if (!options.psFile && !rows.length) throw new Error("ps returned no readable process rows");
  return rows;
}

/**
 * The live process a lock or lease names: alive, and started no later than the lock was taken
 * (a later start is another process that reused the pid). Null when it is gone.
 */
function liveOwner(byPid, pid, startedAtMs) {
  const row = byPid.get(pid);
  if (!row) return null;
  if (Number.isFinite(startedAtMs) && row.startMs > startedAtMs + 5_000) return null;
  return row;
}

const NODE_EXECUTABLE = /^(?:node|nodejs)(?:-?\d+(?:\.\d+)*)?$/;
const NODE_OPTIONS_WITH_VALUE = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "-C", "--title",
  "--env-file", "--env-file-if-exists", "--input-type", "--inspect-port",
  "--disable-warning", "--unhandled-rejections", "--report-dir", "--watch-path",
]);

/**
 * The script a Node.js command line runs: the text from its first argument that is not an
 * option up to the first `.js`, `.mjs` or `.cjs` that ends an argument (an install path may
 * contain spaces). Null when the command is not Node.js running a script by absolute path, such
 * as `grep`, `tail` or an editor naming a package file, or Node.js running another script that
 * only mentions one.
 */
export function nodeScript(command) {
  // The executable runs up to the first argument that is an option or an absolute path, so a
  // Node.js installed under a path with spaces is still recognized.
  const first = /^(.+?)\s+(?=[/-])/.exec(command);
  if (!first || !NODE_EXECUTABLE.test(path.posix.basename(first[1]))) return null;
  let rest = command.slice(first[0].length);
  while (rest.startsWith("-")) {
    const option = /^(\S+)\s*/.exec(rest);
    if (["-e", "--eval", "-p", "--print", "-"].includes(option[1])) return null;
    rest = rest.slice(option[0].length);
    if (NODE_OPTIONS_WITH_VALUE.has(option[1])) rest = rest.replace(/^\S+\s*/, "");
  }
  const end = /\.[cm]?js(?=\s|$)/.exec(rest);
  if (!rest.startsWith("/") || !end) return null;
  const script = rest.slice(0, end.index + end[0].length);
  // A second absolute path or an option before the end means another script came first.
  return /\s[/-]/.test(script) ? null : script;
}

/** Whether a ps row is a package process: Node.js running a script inside a processMatch path. */
export function isPackageProcess(row, processMatch) {
  const script = nodeScript(row.command);
  return script !== null && processMatch.some((m) => script.includes(m));
}

// Reads the macOS physical footprint (`ri_phys_footprint`, what Activity Monitor calls Memory)
// of each pid with proc_pid_rusage, and the process start time with PROC_PIDTBSDINFO, through
// the `proc_info` system call (336). It needs no build step, no privileges and no download:
// /usr/bin/perl ships with macOS. Offsets are those of struct rusage_info_v0 (96 bytes,
// ri_phys_footprint at 72) and struct proc_bsdinfo (136 bytes, pbi_start_tvsec at 120).
// The footprint counts compressed and swapped pages once and excludes shared file-backed pages,
// so it stays accurate when resident memory drops because the system compressed a process.
// Output per pid: `<pid> ok <footprint bytes> <start sec> <start usec>` or `<pid> err <errno>`.
export const FOOTPRINT_HELPER = `
use strict; use warnings;
for my $p (@ARGV) {
  next unless $p =~ /\\A[1-9][0-9]{0,9}\\z/;
  my $u = "\\0" x 96;
  if (syscall(336, 9, $p + 0, 0, 0, $u, 0) != 0) { print "$p err ", $! + 0, "\\n"; next; }
  my $b = "\\0" x 136;
  my $n = syscall(336, 2, $p + 0, 3, 0, $b, 136);
  my ($s, $us) = $n == 136 ? unpack("Q< Q<", substr($b, 120, 16)) : (0, 0);
  print "$p ok ", unpack("Q<", substr($u, 72, 8)), " $s $us\\n";
}
`;
const ESRCH = 3;

/** Lines of the footprint helper, by pid: { footprintBytes, startMs } or { errno }. */
export function parseFootprint(text) {
  const byPid = new Map();
  for (const line of text.split("\n")) {
    const ok = /^(\d+) ok (\d+) (\d+) (\d+)$/.exec(line.trim());
    if (ok) {
      const footprintBytes = Number(ok[2]);
      const startMs = Number(ok[3]) * 1000 + Math.floor(Number(ok[4]) / 1000);
      if (Number.isSafeInteger(footprintBytes)) byPid.set(Number(ok[1]), { footprintBytes, startMs: Number(ok[3]) > 0 ? startMs : null });
      continue;
    }
    const err = /^(\d+) err (\d+)$/.exec(line.trim());
    if (err) byPid.set(Number(err[1]), { errno: Number(err[2]) });
  }
  return byPid;
}

/**
 * The footprints of `pids`, or `{ error }` naming why they cannot be read. The reason is stable
 * across runs, so a log line about it is written once.
 */
function readFootprints(config, options, pids) {
  if (config.memoryMetric === "rss") return { error: "memoryMetric is rss", expected: true };
  if (options.footprintFile) {
    try {
      return { byPid: parseFootprint(fs.readFileSync(options.footprintFile, "utf-8")) };
    } catch (error) {
      return { error: `footprint helper failed: ${error.code ?? "error"}` };
    }
  }
  if (options.psFile) return { error: "injected process listing", expected: true };
  if (process.platform !== "darwin") return { error: `not available on ${process.platform}`, expected: true };
  if (pids.length === 0) return { byPid: new Map() };
  if (!fs.existsSync(PERL)) return { error: `${PERL} is not installed` };
  try {
    const text = execFileSync(PERL, ["-e", FOOTPRINT_HELPER, ...pids.slice(0, MAX_FOOTPRINT_PIDS).map(String)], {
      encoding: "utf-8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { byPid: parseFootprint(text) };
  } catch (error) {
    return { error: `footprint helper failed: ${error?.code ?? (error?.status !== undefined ? `exit ${error.status}` : "error")}` };
  }
}

/**
 * The memory of package processes: their physical footprint where it can be read, resident
 * memory where it cannot. A pid that exited or now names another process (its start time differs
 * from the listing's) is left out: the process the listing saw is gone.
 */
export function measureMemory(rows, footprints) {
  let rssKiB = 0;
  let totalBytes = 0;
  let measured = 0;
  let fallback = 0;
  let gone = 0;
  const errnos = new Set();
  for (const row of rows) {
    const reading = footprints.byPid?.get(row.pid);
    if (reading && (reading.errno === ESRCH || (Number.isFinite(reading.startMs) && Math.abs(reading.startMs - row.startMs) > 5_000))) {
      gone += 1;
      continue;
    }
    rssKiB += row.rssKiB;
    if (reading && reading.errno === undefined && reading.startMs !== null) {
      measured += 1;
      totalBytes += reading.footprintBytes;
      continue;
    }
    if (footprints.byPid) errnos.add(reading ? reading.errno ?? "no start time" : "no reply");
    fallback += 1;
    totalBytes += row.rssKiB * 1024;
  }
  const metric = footprints.byPid && (measured > 0 || fallback === 0) ? "footprint" : "rss";
  const reason = footprints.error ?? (metric === "rss" ? `footprint unreadable (${[...errnos].sort().join(", ")})` : null);
  return {
    metric,
    reason,
    expected: Boolean(footprints.expected),
    totalMiB: Math.round(totalBytes / 1024 / 1024),
    rssMiB: Math.round(rssKiB / 1024),
    footprintProcesses: measured,
    rssProcesses: fallback,
    goneProcesses: gone,
  };
}

// ---------------------------------------------------------------------------------------------
// Store checks

function mtimeMs(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

function storeActivityMs(indexPath) {
  let latest = 0;
  for (const name of STORE_ACTIVITY_FILES) latest = Math.max(latest, mtimeMs(path.join(indexPath, name)) ?? 0);
  return latest;
}

/**
 * Whether `<index>/vectors.integrity.json` names the publication that is current now. The package
 * names a generation publication `generation:<id>:...`; a record of another generation is stale.
 * A record of a layout without a generation counts while the pointer names none either.
 */
export function readIntegrity(indexPath) {
  const record = tryReadJson(path.join(indexPath, "vectors.integrity.json"));
  const pointer = tryReadJson(path.join(indexPath, "vectors.pointer.json"));
  const generation = typeof pointer?.generation === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(pointer.generation) ? pointer.generation : null;
  let recordLive = false;
  if (record && typeof record.identity === "string") {
    const recorded = /^generation:([^:]+):/.exec(record.identity)?.[1];
    recordLive = recorded !== undefined ? recorded === generation : generation === null;
  }
  let missingGeneration = null;
  if (generation !== null && !fs.existsSync(path.join(indexPath, "vectors.generations", generation, "vectors"))) {
    missingGeneration = generation;
  }
  return { recordLive, reason: recordLive ? String(record.reason ?? "") : null, missingGeneration };
}

function readWriterLock(indexPath) {
  const owner = tryReadJson(path.join(indexPath, "indexing.lock", "owner.json"));
  if (!owner || !Number.isInteger(owner.pid) || typeof owner.startedAt !== "string") {
    return fs.existsSync(path.join(indexPath, "indexing.lock")) ? { unreadable: true } : null;
  }
  const startedAtMs = Date.parse(owner.startedAt);
  if (!Number.isFinite(startedAtMs)) return { unreadable: true };
  return { pid: owner.pid, startedAtMs, token: String(owner.token ?? `${owner.pid}:${owner.startedAt}`), operation: String(owner.operation ?? "") };
}

function readWorkerLeases(indexPath) {
  let entries;
  try {
    entries = fs.readdirSync(indexPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const leases = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^background-worker\.[0-9a-f]{8,64}\.lease$/.test(entry.name)) continue;
    const dir = path.join(indexPath, entry.name);
    const owner = tryReadJson(path.join(dir, "owner.json"));
    if (!owner || !Number.isInteger(owner.pid) || typeof owner.token !== "string" || !/^[0-9a-f-]{36}$/i.test(owner.token)) continue;
    const heartbeat = tryReadJson(path.join(dir, `heartbeat.${owner.token}.json`));
    const beatMs = Date.parse(heartbeat?.heartbeatAt ?? owner.heartbeatAt ?? "");
    leases.push({ id: entry.name, pid: owner.pid, startedAtMs: Date.parse(owner.startedAt ?? ""), heartbeatMs: Number.isFinite(beatMs) ? beatMs : null });
  }
  return leases;
}

// ---------------------------------------------------------------------------------------------
// Hook logs

// The index summary of src/tools/utils.ts formatIndexStats: `<label> (<count>): <first ten>[...]`,
// each entry a path, or `<path>: <error message>` when the file could not be read or prepared.
const UNINDEXED_SUMMARY = /^\s*(?:Files not indexed|Files with no extractable chunks) \((\d+)\): /;
// A file read error as Node.js words it (`ENOENT: no such file or directory, open '...'`).
const READ_FAILURE = /: (?:ENOENT|EACCES|EPERM|EIO|ENOTDIR|EISDIR|ELOOP|EMFILE|ENFILE|ENAMETOOLONG|ESTALE|EBUSY|ENXIO): /;

/**
 * The number of files an index summary line reports as not indexed, when the entries it shows
 * include a file read failure; null for any other line, including a summary of files that were
 * read but yielded no chunks.
 */
export function unreadableSummaryCount(line) {
  const match = UNINDEXED_SUMMARY.exec(line);
  if (!match || !READ_FAILURE.test(line.slice(match[0].length))) return null;
  const count = Number(match[1]);
  return Number.isSafeInteger(count) ? count : null;
}

/**
 * Events in post-checkout hook log lines, in order. A pass's own output (an integrity failure
 * message, an index summary) precedes the `== exit` line that dates it, so such hints wait in
 * `pending`. `passes` lists each exit line with its time (null when undated) and the not-indexed
 * count of its summary when that summary showed read failures.
 */
export function parseHookLines(lines, pending, fallbackMs) {
  const events = [];
  const passes = [];
  let { integrity } = pending;
  let partial = Number.isSafeInteger(pending.partial) ? pending.partial : null;
  let lastTime = fallbackMs;
  for (const line of lines) {
    if (line.startsWith("== ")) {
      const stamp = ISO_TS.exec(line)?.[1];
      if (stamp) lastTime = Date.parse(stamp);
      // The header of a new pass, or a skip or start failure: no summary before it belongs to
      // the next exit line.
      if (/^== (?:\d{4}-\d{2}-\d{2}T|skipped\b)/.test(line)) partial = null;
    }
    const unreadable = unreadableSummaryCount(line);
    if (unreadable !== null) {
      partial = unreadable;
      continue;
    }
    if (/Vector fingerprint mismatch|vector index is broken|integrity check: broken|VECTOR_INTEGRITY/i.test(line) && !line.startsWith("== skipped")) {
      if (line.startsWith("== integrity check: broken")) events.push({ kind: "integrity", ms: lastTime });
      else integrity = true;
      continue;
    }
    const ts = ISO_TS.exec(line)?.[1];
    const ms = ts ? Date.parse(ts) : null;
    if (line.startsWith("== busy:")) {
      partial = null;
      events.push({ kind: "busy", ms: ms ?? fallbackMs });
    } else if (line.startsWith("== skipped") && /vector index is broken/.test(line)) {
      events.push({ kind: "integrity", ms: ms ?? fallbackMs });
    } else if (/^== exit /.test(line)) {
      const code = /^== exit (\S+)/.exec(line)[1];
      const at = ms ?? fallbackMs;
      if (code !== "0") events.push({ kind: "error", ms: at });
      if (integrity) events.push({ kind: "integrity", ms: at });
      passes.push({ ms, partial, success: code === "0" });
      integrity = false;
      partial = null;
    } else if (/^== \S+ failed to start a refresh/.test(line)) {
      events.push({ kind: "error", ms: ms ?? fallbackMs });
    }
  }
  return { events, passes, pending: { integrity, partial } };
}

/**
 * A failed retry can report another severe omission, but it cannot establish that an earlier
 * omission was fixed. Only a later successful refresh can clear the incident.
 */
function latestPartial(previous, passes, threshold) {
  let latest = previous;
  for (const pass of passes) {
    if (latest && pass.ms < latest.ms) continue;
    if (pass.partial !== null && pass.partial >= threshold) latest = { ms: pass.ms, count: pass.partial };
    else if (pass.success) latest = null;
  }
  return latest;
}

function inHookWindow(ms, nowMs, windowMs) {
  return Number.isFinite(ms) && ms > nowMs - windowMs && ms <= nowMs + 60_000;
}

function isPartialPass(value) {
  return typeof value === "object" && value !== null && Number.isFinite(value.ms) && Number.isSafeInteger(value.count);
}

function readRange(file, start, end) {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    const read = fs.readSync(fd, buffer, 0, end - start, start);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * New hook events of one store since the previous run. A file never seen before is read only when
 * it changed within the hook window, and only its tail; events older than the window never count.
 */
function scanHookLogs(dir, previousFiles, nowMs, thresholds, firstRun) {
  const windowMs = thresholds.hookWindowSeconds * 1000;
  const files = {};
  const events = [];
  if (!dir) return { files, events, missing: false };
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".log"));
  } catch {
    return { files: previousFiles ?? {}, events, missing: true };
  }
  names.sort();
  if (names.length > MAX_FILES_PER_STORE) names = names.slice(-MAX_FILES_PER_STORE);
  for (const name of names) {
    const file = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const prev = previousFiles?.[name];
    const ino = String(stat.ino);
    let start;
    let pending = { integrity: false, partial: null };
    // The last partial pass of this log stays through rotation and truncation; a summary waiting
    // for its exit line does not, since the rest of that pass is gone with the old content.
    let partial = isPartialPass(prev?.partial) && inHookWindow(prev.partial.ms, nowMs, windowMs) ? prev.partial : null;
    const record = (offset, waiting) => ({
      ino,
      offset,
      ...(waiting.integrity ? { integrity: true } : {}),
      ...(Number.isSafeInteger(waiting.partial) ? { pendingPartial: waiting.partial } : {}),
      ...(partial ? { partial } : {}),
    });
    if (prev && prev.ino === ino && stat.size >= prev.offset) {
      start = prev.offset;
      pending = { integrity: Boolean(prev.integrity), partial: Number.isSafeInteger(prev.pendingPartial) ? prev.pendingPartial : null };
    } else if (prev || (!firstRun && stat.mtimeMs > nowMs - windowMs)) {
      start = 0; // rotated, truncated or created since the last run
    } else if (stat.mtimeMs > nowMs - windowMs) {
      start = Math.max(0, stat.size - MAX_LOG_READ_BYTES);
    } else {
      files[name] = { ino, offset: stat.size };
      continue;
    }
    if (stat.size - start > MAX_LOG_READ_BYTES) {
      start = stat.size - MAX_LOG_READ_BYTES;
      pending.partial = null;
    }
    if (stat.size === start) {
      files[name] = record(start, pending);
      continue;
    }
    let chunk = readRange(file, start, stat.size);
    let skipFirst = start > 0 && !(prev && prev.ino === ino && start === prev.offset);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      files[name] = record(start, pending);
      continue;
    }
    chunk = chunk.subarray(0, lastNewline);
    let lines = chunk.toString("utf-8").split("\n");
    if (skipFirst) lines = lines.slice(1);
    const fallbackMs = prev && prev.ino === ino && start === prev.offset ? nowMs : null;
    const parsed = parseHookLines(lines, pending, fallbackMs);
    for (const event of parsed.events) if (inHookWindow(event.ms, nowMs, windowMs)) events.push(event);
    const recent = parsed.passes.filter((pass) => inHookWindow(pass.ms, nowMs, windowMs));
    partial = latestPartial(partial, recent, thresholds.partialIndexFileCount);
    files[name] = record(start + lastNewline + 1, parsed.pending);
  }
  return { files, events, missing: false };
}

// ---------------------------------------------------------------------------------------------
// Evaluation

const minutes = (ms) => Math.max(1, Math.round(ms / 60_000));

/** One monitoring pass over `state`; returns the conditions that hold and the next state. */
export function evaluate(config, previous, inputs) {
  const { nowMs, processes } = inputs;
  const t = config.thresholds;
  const intervalMs = config.intervalSeconds * 1000;
  const firstRun = !previous || previous.version !== STATE_VERSION;
  const prev = firstRun ? { stores: {}, procs: {}, streaks: {} } : previous;
  const gap = firstRun || nowMs - prev.lastRunMs > 3 * intervalMs || nowMs < prev.lastRunMs;
  const elapsedMs = gap ? 0 : nowMs - prev.lastRunMs;
  const next = { version: STATE_VERSION, lastRunMs: nowMs, stores: {}, procs: {}, streaks: {}, incidents: prev.incidents ?? {}, recent: prev.recent ?? {}, notifications: prev.notifications ?? [] };
  const conditions = [];
  const notes = [];
  const byPid = new Map(processes.map((row) => [row.pid, row]));

  // A streak is the awake time a condition has held: it grows by the time between runs and is
  // dropped by any run where the condition does not hold and by a gap (sleep, a missed run).
  const streak = (key, holds, firstIntervalMs = elapsedMs) => {
    if (!holds) return null;
    const continued = !gap && prev.streaks?.[key] !== undefined;
    const since = continued ? prev.streaks[key] + elapsedMs : firstIntervalMs;
    next.streaks[key] = since;
    return { ms: since, runs: continued ? 2 : 1 };
  };

  // Per-process CPU since the previous run, from cumulative cpu time.
  const ours = processes.filter((row) => isPackageProcess(row, config.processMatch));
  let cpuDelta = 0;
  for (const row of ours) {
    const key = String(row.pid);
    const seen = prev.procs?.[key];
    next.procs[key] = { startMs: row.startMs, cpuSeconds: row.cpuSeconds };
    if (!gap && seen && Math.abs(seen.startMs - row.startMs) < 5_000 && row.cpuSeconds >= seen.cpuSeconds) {
      const delta = row.cpuSeconds - seen.cpuSeconds;
      cpuDelta += delta;
    }
  }
  const cpuPercent = elapsedMs > 0 ? (cpuDelta * 100_000) / elapsedMs : null;
  const cpuStreak = streak("cpu", cpuPercent !== null && t.cpuPercent > 0 && cpuPercent >= t.cpuPercent);
  if (cpuStreak) {
    const avg = Math.round(((prev.cpuAvg ?? cpuPercent) * (cpuStreak.ms - elapsedMs) + cpuPercent * elapsedMs) / Math.max(cpuStreak.ms, 1));
    next.cpuAvg = avg;
    if (t.cpuSustainSeconds > 0 && cpuStreak.ms >= t.cpuSustainSeconds * 1000) {
      conditions.push({
        key: "cpu",
        title: "OCBI: high CPU",
        body: `Codebase index processes have averaged about ${avg}% CPU for ${minutes(cpuStreak.ms)} minutes.`,
      });
    }
  }

  // Memory: the macOS physical footprint when it can be read, resident memory otherwise. The
  // streak belongs to one metric, so a switch between them starts the sustain time again.
  const memory = measureMemory(ours, inputs.footprints ?? { error: "not measured", expected: true });
  // Memory is a point reading. The interval before the first high sample is unknown.
  const memoryStreak = streak(`memory:${memory.metric}`, t.rssTotalMiB > 0 && memory.totalMiB >= t.rssTotalMiB, 0);
  if (t.rssSustainSeconds > 0 && memoryStreak && memoryStreak.ms >= t.rssSustainSeconds * 1000) {
    const what = memory.metric === "footprint"
      ? `of memory (physical footprint, compressed memory included${memory.rssProcesses > 0 ? `; resident memory for ${memory.rssProcesses} process${memory.rssProcesses === 1 ? "" : "es"}` : ""})`
      : "of resident memory";
    conditions.push({
      key: "memory",
      title: "OCBI: high memory",
      body: `Codebase index processes have used about ${(memory.totalMiB / 1024).toFixed(1)} GiB ${what} for ${minutes(memoryStreak.ms)} minutes.`,
    });
  }

  for (const store of config.stores) {
    const name = store.name;
    const prevStore = prev.stores?.[name] ?? {};
    const nextStore = { events: [] };
    next.stores[name] = nextStore;

    if (store.repositoryConfigUnavailable) {
      if (streak(`${name}:config`, true).runs >= 2) {
        conditions.push({ key: `${name}:config`, title: `OCBI: repository config unavailable (${name})`, body: "Check the repository location and index configuration." });
      }
      continue;
    }
    if (!fs.existsSync(store.indexPath)) {
      if (streak(`${name}:missing`, true).runs >= 2) {
        conditions.push({ key: `${name}:store-missing`, title: `OCBI monitor: store not found (${name})`, body: `The index path configured for ${name} does not exist.` });
      }
      continue;
    }

    // The shared writer.
    const lock = readWriterLock(store.indexPath);
    const activityMs = storeActivityMs(store.indexPath);
    if (lock && !lock.unreadable) {
      const owner = liveOwner(byPid, lock.pid, lock.startedAtMs);
      if (owner) {
        const heldMs = nowMs - lock.startedAtMs;
        const longStreak = streak(`${name}:writer:${lock.token}`, true);
        const lastActivityMs = prevStore.writer?.token === lock.token ? prevStore.writer.activityMs : null;
        nextStore.writer = { token: lock.token, activityMs, cpuSeconds: owner.cpuSeconds };
        const before = prevStore.writer?.cpuSeconds;
        const pidCpu = !gap && lastActivityMs !== null && owner.cpuSeconds >= before && elapsedMs > 0
          ? (owner.cpuSeconds - before) * 100_000 / elapsedMs : undefined;
        const quiet = streak(
          `${name}:writer-quiet:${lock.token}`,
          pidCpu !== undefined && pidCpu < t.writerStallCpuPercent && lastActivityMs !== null && activityMs <= lastActivityMs,
        );
        if (t.writerLimitSeconds > 0 && heldMs >= t.writerLimitSeconds * 1000 && longStreak.runs >= 2) {
          conditions.push({
            key: `${name}:writer-long`,
            title: `OCBI: index writer over ${minutes(t.writerLimitSeconds * 1000)} min (${name})`,
            body: `One index operation has held the ${name} store for ${minutes(heldMs)} minutes. Checkouts waiting for it give up after ${minutes(t.writerLimitSeconds * 1000)} minutes.`,
          });
        }
        if (t.writerStallSeconds > 0 && quiet && quiet.ms >= t.writerStallSeconds * 1000 && heldMs >= t.writerLimitSeconds * 1000) {
          conditions.push({
            key: `${name}:writer-stalled`,
            title: `OCBI: index writer looks stalled (${name})`,
            body: `The writer of the ${name} store has used no CPU and written nothing for ${minutes(quiet.ms)} minutes.`,
          });
        }
      } else {
        notes.push(`${name}: writer lock of a process that is gone (pid ${lock.pid}); the next writer reclaims it`);
      }
    }

    // Background worker leases whose live process stopped its heartbeat.
    if (t.workerHeartbeatStaleSeconds > 0) {
      for (const lease of readWorkerLeases(store.indexPath)) {
        if (lease.heartbeatMs === null || !liveOwner(byPid, lease.pid, lease.startedAtMs)) continue;
        const staleMs = nowMs - lease.heartbeatMs;
        const s = streak(`${name}:lease:${lease.id}:${lease.pid}`, staleMs >= t.workerHeartbeatStaleSeconds * 1000);
        if (s && s.runs >= 2) {
          conditions.push({
            key: `${name}:worker-stalled`,
            title: `OCBI: background worker not responding (${name})`,
            body: `A background worker of the ${name} store last updated its heartbeat ${minutes(staleMs)} minutes ago while its process still runs.`,
          });
          break;
        }
      }
    }

    // Vector publication integrity.
    const integrity = readIntegrity(store.indexPath);
    if (integrity.recordLive) {
      conditions.push({
        key: `${name}:integrity`,
        title: `OCBI: vector index integrity failure (${name})`,
        body: `The ${name} store recorded a broken vector publication. Searches and refreshes fail until it is repaired.`,
      });
    }
    if (integrity.missingGeneration) {
      nextStore.missingGeneration = integrity.missingGeneration;
      if (prevStore.missingGeneration === integrity.missingGeneration) {
        conditions.push({
          key: `${name}:integrity-generation`,
          title: `OCBI: vector index files missing (${name})`,
          body: `The vector generation the ${name} store publishes is not on disk.`,
        });
      }
    }

    // Post-checkout hook logs.
    const windowMs = t.hookWindowSeconds * 1000;
    const scan = scanHookLogs(store.hookLogDir, firstRun ? null : prevStore.files, nowMs, t, firstRun || prevStore.files === undefined);
    nextStore.files = scan.files;
    const events = [...(prevStore.events ?? []), ...scan.events.map((e) => [e.kind, e.ms])]
      .filter(([, ms]) => ms > nowMs - windowMs)
      .sort((a, b) => a[1] - b[1])
      .slice(-MAX_EVENTS);
    nextStore.events = events;
    const count = (kind) => events.filter(([k]) => k === kind).length;
    const busy = count("busy");
    const errors = count("error");
    const window = minutes(windowMs);
    if (t.hookBusyCount > 0 && busy >= t.hookBusyCount) {
      conditions.push({
        key: `${name}:hook-busy`,
        title: `OCBI: store busy (${name})`,
        body: `Background refreshes found the ${name} store busy ${busy} times in the last ${window} minutes.`,
      });
    }
    if (t.hookErrorCount > 0 && errors >= t.hookErrorCount) {
      conditions.push({
        key: `${name}:hook-errors`,
        title: `OCBI: refresh failures (${name})`,
        body: `Background refreshes of the ${name} store failed ${errors} times in the last ${window} minutes. Details are in its post-checkout logs.`,
      });
    }
    // A refresh that left many files out because it could not read them (the checkout changed or
    // vanished under it) still exits 0. One incident per store while the latest pass of any of its
    // logs within the window was such a pass.
    if (t.partialIndexFileCount > 0) {
      const partialCount = Math.max(0, ...Object.values(scan.files)
        .map((file) => file.partial)
        .filter((p) => isPartialPass(p) && inHookWindow(p.ms, nowMs, windowMs) && p.count >= t.partialIndexFileCount)
        .map((p) => p.count));
      if (partialCount > 0) {
        conditions.push({
          key: `${name}:partial-index`,
          title: `OCBI: refresh left files unindexed (${name})`,
          body: `A background refresh of the ${name} store finished without ${partialCount} files, some because they could not be read. Searches on that checkout may miss results until its next refresh.`,
        });
      }
    }
    if (count("integrity") > 0 && !conditions.some((c) => c.key === `${name}:integrity`)) {
      conditions.push({
        key: `${name}:integrity`,
        title: `OCBI: vector index integrity failure (${name})`,
        body: `A background refresh of the ${name} store reported a broken vector index in the last ${window} minutes.`,
      });
    }
  }

  return { conditions, next, notes, metrics: { cpuPercent: cpuPercent === null ? null : Math.round(cpuPercent), memory, rssMiB: memory.rssMiB, processes: ours.length, gap } };
}

// ---------------------------------------------------------------------------------------------
// Incidents and notifications

/** A body ocbi-notify.sh cannot turn into an action: its two-argument form runs what follows " Run: ". */
export function safeText(text) {
  return String(text).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/run\s*:/gi, "run -").slice(0, 300);
}

/** Opens, re-notifies and resolves incidents; returns what to log and what to notify. */
export function reconcile(config, state, conditions, nowMs, notifierReady = config.notifyScript !== null) {
  const t = config.thresholds;
  const canNotify = notifierReady && t.maxNotificationsPerHour > 0;
  const actions = [];
  const holding = new Map(conditions.map((c) => [c.key, c]));
  for (const [key, incident] of Object.entries(state.incidents)) {
    if (holding.has(key)) continue;
    incident.misses = (incident.misses ?? 0) + 1;
    if (incident.misses >= t.clearAfterRuns) {
      delete state.incidents[key];
      if (!incident.retry) state.recent[key] = nowMs;
      actions.push({ type: "resolved", key, title: incident.title });
    }
  }
  for (const condition of conditions) {
    const incident = state.incidents[condition.key];
    if (incident) {
      incident.misses = 0;
      incident.lastSeenMs = nowMs;
      if (incident.retry) {
        if (canNotify) actions.push({ type: "retry", ...condition });
      } else if (t.renotifySeconds > 0 && nowMs - incident.notifiedMs >= t.renotifySeconds * 1000) {
        incident.notifiedMs = nowMs;
        actions.push({ type: "renotify", ...condition });
      }
      continue;
    }
    const closed = state.recent[condition.key];
    state.incidents[condition.key] = { title: condition.title, sinceMs: nowMs, lastSeenMs: nowMs, notifiedMs: nowMs, misses: 0 };
    const quiet = closed !== undefined && nowMs - closed < t.reopenCooldownSeconds * 1000;
    actions.push({ type: quiet ? "reopened" : "open", ...condition });
  }
  for (const [key, closedMs] of Object.entries(state.recent)) {
    if (nowMs - closedMs > Math.max(t.reopenCooldownSeconds, 3600) * 1000) delete state.recent[key];
  }
  state.notifications = recentAttempts(state.notifications, nowMs);
  // Give untried alerts a turn before retrying a failing notifier for the same store.
  const pending = actions.filter((action) => ["open", "renotify", "retry"].includes(action.type));
  const priority = (action) => state.incidents[action.key].lastAttemptMs ?? 0;
  pending.sort((a, b) => priority(a) - priority(b));
  for (const action of pending) {
    const incident = state.incidents[action.key];
    if (!canNotify) {
      action.suppressed = notifierReady ? "rate limit" : "notifier unavailable";
      incident.retry = config.notifyScript !== null && t.maxNotificationsPerHour > 0;
      continue;
    }
    if (state.notifications.length >= t.maxNotificationsPerHour) {
      incident.retry = true;
      if (incident.rateLimited) continue;
      incident.rateLimited = true;
      action.suppressed = "rate limit";
      continue;
    }
    incident.rateLimited = false;
    incident.lastAttemptMs = nowMs;
    action.notify = true;
    state.notifications.push(nowMs);
  }
  return actions.filter((action) => action.type !== "retry" || action.notify || action.suppressed);
}

/** The notifier, when it is a regular executable file of this user that no one else can write. */
export function checkNotifier(file) {
  if (!file) return { ok: false, reason: "no notifyScript configured" };
  try {
    const real = fs.realpathSync(file);
    const stat = fs.statSync(real);
    if (!stat.isFile()) return { ok: false, reason: `${file} is not a regular file` };
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return { ok: false, reason: `${file} belongs to another user` };
    if ((stat.mode & 0o022) !== 0) return { ok: false, reason: `${file} is writable by group or others` };
    if ((stat.mode & 0o100) === 0) return { ok: false, reason: `${file} is not executable` };
    return { ok: true, path: real };
  } catch (error) {
    return { ok: false, reason: `${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function notify(notifier, title, body, logFile, stamp, key) {
  try {
    execFileSync(notifier, [safeText(title), safeText(body)], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch (error) {
    appendLog(logFile, `${stamp} NOTIFY-FAILED ${key} ${String(error.message ?? error).split("\n")[0]}`);
    return false;
  }
}

function recentAttempts(values, nowMs) {
  return Array.isArray(values) ? values.filter((ms) => Number.isFinite(ms) && nowMs - ms < 3600_000) : [];
}

function readState(dir) {
  return tryReadJson(path.join(dir, "state.json"), 8 * 1024 * 1024);
}

function appendLog(file, line) {
  try {
    if (fs.statSync(file).size > INCIDENT_LOG_ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    // No log yet.
  }
  fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------------------------------------
// Run

function acquireRunLock(dir, nowMs) {
  const lock = path.join(dir, "run.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lock, `${process.pid} ${nowMs}\n`, { flag: "wx", mode: 0o600 });
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const [pid] = (fs.readFileSync(lock, "utf-8").trim().split(" ")).map(Number);
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (e) {
        alive = e?.code === "EPERM";
      }
      const age = Date.now() - (mtimeMs(lock) ?? 0);
      if (alive && age < 10 * 60_000) return null;
      fs.rmSync(lock, { force: true });
    }
  }
  return null;
}

export function run(argv, env = process.env, out = process.stdout) {
  const options = { config: env.OCBI_MONITOR_CONFIG || defaultConfigPath(env) };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") options.config = argv[++i];
    else if (arg === "--state-dir") options.stateDir = argv[++i];
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--check-config") options.checkConfig = true;
    else if (arg === "--now") options.now = argv[++i];
    else if (arg === "--ps-file") options.psFile = argv[++i];
    else if (arg === "--footprint-file") options.footprintFile = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      out.write("Usage: ocbi-monitor.mjs [--config PATH] [--state-dir PATH] [--dry-run] [--check-config]\n");
      return 0;
    } else throw new Error(`unknown argument ${arg}`);
  }
  const configPath = expandHome(options.config);
  const fallback = path.join(ocbiHome(env), "monitor");
  let config;
  try {
    config = loadConfig(configPath, env, { stateDir: options.stateDir });
    const result = runChecks(options, config, out);
    if (!options.dryRun && !options.checkConfig && result === 0) {
      for (const dir of new Set([fallback, config.stateDir])) {
        const marker = path.join(dir, "run-failed.json");
        if (fs.existsSync(marker)) fs.unlinkSync(marker);
      }
    }
    return result;
  } catch (error) {
    if (options.dryRun || options.checkConfig) throw error;
    const raw = config ?? tryReadJson(configPath);
    const script = raw?.notifyScript === null ? null : expandHome(raw?.notifyScript ?? path.join(ocbiHome(env), "ocbi-notify.sh"));
    const message = String(error.message ?? error).split("\n")[0].slice(0, 512);
    const when = Date.parse(options.now);
    const nowMs = Number.isFinite(when) ? when : Date.now();
    const stamp = new Date(nowMs).toISOString();
    const limit = raw?.thresholds?.maxNotificationsPerHour ?? DEFAULT_THRESHOLDS.maxNotificationsPerHour;
    for (const dir of new Set([config?.stateDir ?? fallback, fallback])) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const marker = path.join(dir, "run-failed.json");
        const logFile = path.join(dir, "incidents.log");
        const previous = tryReadJson(marker);
        const repeated = previous?.message === message;
        if (repeated && previous.delivered) return 1;
        if (!repeated) appendLog(logFile, `${stamp} RUN-FAILED ${message}`);
        // Failed checks cannot rely on being able to write the main state file.
        // Keep their attempts in the marker until the next successful check.
        const attempts = recentAttempts(previous?.attempts, nowMs);
        const normalAttempts = recentAttempts(readState(dir)?.notifications, nowMs);
        const notifier = typeof script === "string" && checkNotifier(script);
        const failure = { message, attempts, delivered: false };
        fs.writeFileSync(marker, JSON.stringify(failure), { mode: 0o600 });
        if (notifier?.ok && attempts.length + normalAttempts.length < limit) {
          attempts.push(nowMs);
          const body = error.code === "ETIMEDOUT"
            ? "A system check timed out. The monitor will try again on its next run."
            : "Check the monitor configuration and incident log.";
          failure.delivered = notify(notifier.path, "OCBI monitor stopped checking", body, logFile, stamp, "monitor");
          fs.writeFileSync(marker, JSON.stringify(failure), { mode: 0o600 });
        }
        if (repeated) return 1;
        break;
      } catch (reportError) {
        if (dir === fallback) throw reportError;
      }
    }
    throw error;
  }
}

function runChecks(options, config, out) {
  const notifier = checkNotifier(config.notifyScript);
  if (options.checkConfig) {
    const stores = config.stores.map((s) => ({
      ...s,
      indexPathExists: s.indexPath !== null && fs.existsSync(s.indexPath),
      hookLogDirExists: s.hookLogDir ? fs.existsSync(s.hookLogDir) : null,
    }));
    // A read of the monitor's own footprint shows whether the metric is available here.
    const probe = measureMemory([{ pid: process.pid, startMs: Date.now() - process.uptime() * 1000, rssKiB: 0 }], readFootprints(config, options, [process.pid]));
    const memory = { configured: config.memoryMetric, metric: probe.metric, ...(probe.reason ? { reason: probe.reason } : {}) };
    out.write(`${JSON.stringify({ ...config, stores, memory, notifier }, null, 2)}\n`);
    return 0;
  }
  const nowMs = options.now ? Date.parse(options.now) : Date.now();
  if (!Number.isFinite(nowMs)) throw new Error("--now must be an ISO time");

  const statePath = path.join(config.stateDir, "state.json");
  let release = null;
  if (!options.dryRun) {
    fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    release = acquireRunLock(config.stateDir, nowMs);
    if (!release) return 0;
  }
  try {
    const previous = readState(config.stateDir);
    const processes = readProcesses(options, nowMs);
    const pids = processes.filter((row) => isPackageProcess(row, config.processMatch)).map((row) => row.pid);
    const footprints = readFootprints(config, options, pids);
    const { conditions, next, notes, metrics } = evaluate(config, previous, { nowMs, processes, footprints });
    const failed = tryReadJson(path.join(config.stateDir, "run-failed.json"));
    next.notifications.push(...recentAttempts(failed?.attempts, nowMs));
    const actions = reconcile(config, next, conditions, nowMs, notifier.ok);
    const stamp = new Date(nowMs).toISOString();
    if (options.dryRun) {
      out.write(`${JSON.stringify({ at: stamp, metrics, conditions, actions, notes, notifier }, null, 2)}\n`);
      return 0;
    }
    const logFile = path.join(config.stateDir, "incidents.log");
    if (!notifier.ok && previous?.notifierProblem !== notifier.reason) {
      appendLog(logFile, `${stamp} NOTIFIER-UNAVAILABLE ${notifier.reason}`);
    }
    next.notifierProblem = notifier.ok ? undefined : notifier.reason;
    // An unexpected fallback to resident memory is logged once per reason, and so is recovery.
    const memoryProblem = metrics.memory.metric === "rss" && !metrics.memory.expected ? metrics.memory.reason : undefined;
    if (memoryProblem !== previous?.memoryProblem && (memoryProblem || previous?.memoryProblem)) {
      appendLog(logFile, memoryProblem
        ? `${stamp} MEMORY-METRIC rss (physical footprint unavailable: ${memoryProblem})`
        : `${stamp} MEMORY-METRIC ${metrics.memory.metric}`);
    }
    next.memoryProblem = memoryProblem;
    for (const action of actions) {
      const detail = action.body ? ` ${action.title} | ${action.body}` : ` ${action.title}`;
      const suffix = action.suppressed ? ` (not notified: ${action.suppressed})` : action.type === "reopened" ? " (not notified: reopened within cooldown)" : "";
      appendLog(logFile, `${stamp} ${action.type.toUpperCase()} ${action.key}${detail}${suffix}`);
      if (action.notify && notifier.ok) {
        const incident = next.incidents[action.key];
        incident.retry = !notify(notifier.path, action.title, action.body, logFile, stamp, action.key);
        if (!incident.retry) incident.notifiedMs = nowMs;
      }
    }
    const temporary = `${statePath}.tmp.${process.pid}`;
    fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(temporary, statePath);
    return 0;
  } finally {
    release?.();
  }
}

const invokedDirectly = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`ocbi-monitor: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
