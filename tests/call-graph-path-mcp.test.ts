import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createMcpServer } from "../src/adapters/mcp/server.js";
import { parseConfig } from "../src/config/schema.js";
import {
  configCache,
  getIndexerCacheKey,
  getIndexerForProject,
  indexerCache,
} from "../src/tools/operation-runtime.js";

const host = "pi";
const config = parseConfig({
  indexing: { mode: "structural", autoIndex: false, watchFiles: false, requireProjectMarker: false },
  include: ["**/*.go"],
});

let root: string;
let client: Client | undefined;
let server: McpServer | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-call-graph-path-mcp-")));
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  const key = getIndexerCacheKey(root, host);
  await indexerCache.get(key)?.close();
  indexerCache.delete(key);
  configCache.delete(key);
  fs.rmSync(root, { recursive: true, force: true });
});

it("reports only resolved Go call paths when both endpoints resolve", async () => {
  fs.writeFileSync(path.join(root, "caller.go"), `package worker

func Run(Shadowed func()) {
  Shadowed()
}

func RunDirect() {
  Shadowed()
}
`);
  fs.writeFileSync(path.join(root, "target.go"), "package worker\n\nfunc Shadowed() {}\n");

  server = createMcpServer(root, config, host);
  client = new Client({ name: "call-graph-path-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  await getIndexerForProject(root, host).index();

  for (const from of ["RunDirect", "Run"]) {
    const result = await client.callTool({ name: "call_graph_path", arguments: { from, to: "Shadowed" } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      from: { status: "resolved", name: from },
      to: { status: "resolved", name: "Shadowed" },
    });
    if (from === "RunDirect") {
      expect(result.content).toEqual([{
        type: "text",
        text: expect.stringMatching(/^Path \(2 hops\):\n\[start\] RunDirect \([^\n]*caller\.go:7\)\n--Call--> Shadowed \([^\n]*target\.go:3\)$/),
      }]);
    } else {
      expect(result.content).toEqual([{
        type: "text",
        text: expect.stringMatching(/^No path found between "Run" and "Shadowed"\./),
      }]);
    }
  }
});
