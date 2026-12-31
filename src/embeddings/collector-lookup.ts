import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { spawn } from "node:child_process";
import { getDefaultResultOrder } from "node:dns";

// getaddrinfo cannot be cancelled by destroying a Node socket. Keep the
// system lookup (including host overrides and address ordering) in a child
// that the export deadline can terminate, even when getaddrinfo is stuck.
const LOOKUP = `
const { lookup } = require('node:dns');
process.once('disconnect', () => process.exit());
lookup(process.argv[1], JSON.parse(process.argv[2]), (error, address, family) => {
  if (error) process.exit(1);
  process.send({ address, family }, () => process.disconnect());
});
`;

export function collectorLookup(signal: AbortSignal): LookupFunction {
  return (hostname, options, done) => {
    const ordered = options.order === undefined && options.verbatim === undefined
      ? { ...options, order: getDefaultResultOrder() }
      : options;
    const child = spawn(process.execPath, ["--input-type=commonjs", "-e", LOOKUP, "--", hostname, JSON.stringify(ordered)], {
      stdio: ["ignore", "ignore", "ignore", "ipc"], signal, killSignal: "SIGKILL", windowsHide: true,
    });
    let completed = false;
    function fail(): void {
      if (completed) return;
      completed = true;
      done(new Error("Embedding telemetry collector hostname lookup failed."), "");
    }
    child.once("error", fail);
    child.once("close", fail);
    child.once("message", (result: unknown) => {
      if (completed || signal.aborted) return;
      completed = true;
      const { address, family } = result as { address: string | LookupAddress[]; family?: number };
      done(null, address, family);
    });
  };
}
