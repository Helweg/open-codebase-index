import childProcess from "node:child_process";
import dns from "node:dns";
import { renameSync, writeFileSync } from "node:fs";
import { url as inspectorUrl } from "node:inspector";
import { syncBuiltinESMExports } from "node:module";

const { OCBI_TEST_DNS_MARKER: marker, OCBI_TEST_DNS_SCENARIO: scenario } = process.env;

function record(path, extra = {}) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({
    pid: process.pid,
    inspector: inspectorUrl() ?? null,
    launcherPreload: globalThis.ocbiLauncherPreload === true,
    ...extra,
  }));
  renameSync(temporary, path);
}

if (!process.send) {
  record(`${marker}-launcher`);
  const spawn = childProcess.spawn;
  childProcess.spawn = (executable, args, options) => {
    // Instrument only the resolver spawn, from the test's parent CLI. The
    // helper never needs to inherit the CLI's NODE_OPTIONS to run this seam.
    if (args?.[0] === "--input-type=commonjs" && options?.stdio?.[3] === "ipc") {
      return spawn(executable, ["--import", import.meta.url, ...args], options);
    }
    return spawn(executable, args, options);
  };
} else {
  const order = JSON.parse(process.argv[2]).order;
  if (scenario === "stall") {
    const lookup = dns.lookup;
    dns.lookup = (hostname, options, callback) => {
      if (hostname !== "stalled-collector.test") return lookup(hostname, options, callback);
      // Model a referenced getaddrinfo request that socket.destroy() cannot cancel.
      setTimeout(() => callback(new Error("synthetic DNS timeout")), 10_000);
      record(marker, { order });
    };
  } else {
    record(marker, { order });
    if (scenario === "ipc" || scenario === "invalid-only") {
      const wrongAddress = [{ address: "127.0.0.2", family: 4 }];
      process.send({ unrelated: "preload-ready" });
      process.send({ hostname: process.argv[1], address: wrongAddress });
      process.send({ type: "ocbi:collector-lookup", hostname: process.argv[1], address: [{ address: "invalid", family: 4 }] });
      process.send({ type: "ocbi:collector-lookup", hostname: "wrong.test", address: wrongAddress });
      if (scenario === "invalid-only") {
        await new Promise((resolve) => process.send({ unrelated: "exiting" }, resolve));
        process.exit(0);
      }
    }
  }
}
syncBuiltinESMExports();
