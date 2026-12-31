import dns from "node:dns";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const lookup = dns.lookup;
dns.lookup = (hostname, options, callback) => {
  if (hostname !== "stalled-collector.test") return lookup(hostname, options, callback);
  writeFileSync(process.env.OCBI_TEST_DNS_MARKER, String(process.pid));
  // Model the referenced getaddrinfo request that socket.destroy() cannot cancel.
  setTimeout(() => callback(new Error("synthetic DNS timeout")), 10_000);
};
syncBuiltinESMExports();
