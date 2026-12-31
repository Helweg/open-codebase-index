import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { spawn } from "node:child_process";
import { getDefaultResultOrder } from "node:dns";
import { isIP } from "node:net";

const LOOKUP_REPLY = "ocbi:collector-lookup";

function isLookupAddress(value: unknown): value is LookupAddress {
  if (typeof value !== "object" || value === null) return false;
  const { address, family } = value as Record<string, unknown>;
  return typeof address === "string" && (family === 4 || family === 6) && isIP(address) === family;
}

// getaddrinfo cannot be cancelled by destroying a Node socket. Keep the
// system lookup (including host overrides and address ordering) in a child
// that the export deadline can terminate, even when getaddrinfo is stuck.
const LOOKUP = `
const { lookup } = require('node:dns');
process.once('disconnect', () => process.exit());
const hostname = process.argv[1];
lookup(hostname, JSON.parse(process.argv[2]), (error, address, family) => {
  if (error) process.exit(1);
  process.send({ type: ${JSON.stringify(LOOKUP_REPLY)}, hostname, address, family }, () => process.disconnect());
});
`;

export function collectorLookup(signal: AbortSignal): LookupFunction {
  return (hostname, options, done) => {
    const ordered = options.order === undefined && options.verbatim === undefined
      ? { ...options, order: getDefaultResultOrder() }
      : options;
    // Keep OS resolver settings but don't start a second inspector or run
    // launcher preloads. Windows environment names are case-insensitive.
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "NODE_OPTIONS") delete env[key];
    }
    const child = spawn(process.execPath, ["--input-type=commonjs", "-e", LOOKUP, "--", hostname, JSON.stringify(ordered)], {
      env, stdio: ["ignore", "ignore", "ignore", "ipc"], signal, killSignal: "SIGKILL", windowsHide: true,
    });
    let completed = false;
    function fail(): void {
      if (completed) return;
      completed = true;
      done(new Error("Embedding telemetry collector hostname lookup failed."), "");
    }
    child.once("error", fail);
    child.once("close", fail);
    child.on("message", (result: unknown) => {
      if (completed || signal.aborted || typeof result !== "object" || result === null) return;
      const reply = result as Record<string, unknown>;
      if (reply.type !== LOOKUP_REPLY || reply.hostname !== hostname) return;
      if (options.all) {
        const { address } = reply;
        if (!Array.isArray(address) || address.length === 0 || !address.every(isLookupAddress)) return;
        completed = true;
        done(null, address);
      } else if (isLookupAddress(reply)) {
        completed = true;
        done(null, reply.address, reply.family);
      }
    });
  };
}
