import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IndexerCacheKey } from "../src/tools/operation-runtime.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/adapters/mcp/server.js";
import { parseConfig } from "../src/config/schema.js";
import {
  configCache,
  defaultProjectRoots,
  getIndexerCacheKey,
  getIndexerForProject,
  indexerCache,
} from "../src/tools/operation-runtime.js";
import { resetAutoIndexCoordinatorsForTests } from "../src/utils/auto-index.js";
import { resetBackgroundWorkersForTests } from "../src/utils/background-worker.js";

const host = "pi";
const config = parseConfig({
  indexing: { mode: "structural", autoIndex: false, watchFiles: false, requireProjectMarker: false },
  include: ["**/*.go"],
});

let rawRoot: string | undefined;
let key: IndexerCacheKey | undefined;
let previousDefaultRoot: string | undefined;
let client: Client | undefined;
let server: McpServer | undefined;

beforeEach(() => {
  vi.stubEnv("GIT_DIR", undefined);
  rawRoot = undefined;
  key = undefined;
  client = undefined;
  server = undefined;
  previousDefaultRoot = defaultProjectRoots.get(host);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const fixtureKey = key;
  const cleanup = [
    () => client?.close(),
    () => server?.close(),
    resetBackgroundWorkersForTests,
    resetAutoIndexCoordinatorsForTests,
    () => fixtureKey === undefined ? undefined : indexerCache.get(fixtureKey)?.close(),
    () => {
      if (fixtureKey !== undefined) {
        indexerCache.delete(fixtureKey);
        configCache.delete(fixtureKey);
      }
      if (previousDefaultRoot === undefined) defaultProjectRoots.delete(host);
      else defaultProjectRoots.set(host, previousDefaultRoot);
    },
    () => {
      if (rawRoot !== undefined) fs.rmSync(rawRoot, { recursive: true, force: true });
    },
  ];
  const failures: unknown[] = [];
  for (const step of cleanup) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Failed to clean up the MCP call-path fixture");
  }
});

it("reports only resolved Go call paths when both endpoints resolve", async () => {
  rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-call-graph-path-mcp-"));
  const root = fs.realpathSync(rawRoot);
  fs.writeFileSync(path.join(root, "caller.go"), `package worker

func Run(Shadowed func()) {
  Shadowed()
}

func RunDirect() {
  Shadowed()
}
`);
  fs.writeFileSync(path.join(root, "target.go"), "package worker\n\nfunc Shadowed() {}\n");

  key = getIndexerCacheKey(root, host);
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
