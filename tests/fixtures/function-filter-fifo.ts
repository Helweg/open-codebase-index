import { once } from "node:events";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "../../src/adapters/mcp/server.js";
import { parseConfig } from "../../src/config/schema.js";
import { getIndexerCacheKey, indexerCache } from "../../src/tools/operation-runtime.js";

const [mode, root, query, code] = process.argv.slice(2);
if (!root || !query || !code || !process.send) throw new Error("Expected an IPC probe and fixture inputs");
const direct = path.join(root, "ordinary.ts");
const wrapper = path.join(root, "exported.ts");
const fifoPaths = new Set<unknown>([direct, wrapper]);
const open = fs.promises.open;
const readFile = fs.promises.readFile;

// Report after submitting the asynchronous open. With no writer, a
// blocking open cannot complete; only the supervising process terminates it.
fs.promises.open = (source, flags, mode) => {
  const pending = open(source, flags, mode);
  if (fifoPaths.has(source) && (typeof flags !== "number" || (flags & fs.constants.O_NONBLOCK) === 0)) {
    process.send!({ event: "blocking-open", value: "open" });
  }
  return pending;
};
fs.promises.readFile = ((...args: Parameters<typeof readFile>) => {
  const pending = readFile(...args);
  if (fifoPaths.has(args[0])) process.send!({ event: "blocking-open", value: "readFile" });
  return pending;
}) as typeof readFile;
syncBuiltinESMExports();

if (mode === "blocking-control") {
  const fd = await fs.promises.open(direct, "r");
  await fd.close();
  throw new Error("A writerless blocking FIFO unexpectedly opened");
}
if (mode !== "query") throw new Error(`Unknown probe mode: ${mode}`);
const config = parseConfig({
  ...JSON.parse(fs.readFileSync(path.join(root, ".codebase-index", "config.json"), "utf8")),
  search: { minScore: 0, includeContext: true },
});
let paused = false;
globalThis.fetch = async (_url, init) => {
  const { input } = JSON.parse(String(init?.body)) as { input: string[] };
  if (input.length !== 1 || (input[0] !== query && input[0] !== code)) {
    throw new Error("FIFO probe must not reindex the fixture");
  }
  if (!paused) {
    paused = true;
    const resume = once(process, "message");
    process.send!({ event: "query-paused" });
    const [command] = await resume;
    if (command !== "resume") throw new Error("Unexpected FIFO probe control message");
  }
  return Response.json({ data: [{ embedding: [1, 0, 0, 0] }] });
};
const host = "pi";
const server = createMcpServer(root, config, host);
const client = new Client({ name: "function-filter-fifo", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
try {
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const outcomes = [];
  for (const [name, input] of [["codebase_search", { query }], ["find_similar", { code }]] as const) {
    const result = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: { ...input, chunkType: "function", limit: 30 } }),
    );
    const text = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    if (result.isError) throw new Error(`${name}: ${text}`);
    const hits = text.split(/^\[\d+\] /m).slice(1);
    outcomes.push({
      name,
      directUnavailable: hits.some((hit) => hit.includes("/ordinary.ts:") && hit.includes("[File not accessible]")),
      wrapperPresent: hits.some((hit) => hit.includes("/exported.ts:")),
    });
  }
  process.send({ event: "results", value: outcomes });
} finally {
  await client.close();
  await server.close();
  await indexerCache.get(getIndexerCacheKey(root, host))?.close();
  process.disconnect?.();
}
