import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ChunkData } from "../src/native/index.js";
import type { IndexerCacheKey } from "../src/tools/operation-runtime.js";
import { execFileSync, fork } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/adapters/mcp/server.js";
import { parseConfig } from "../src/config/schema.js";
import { FunctionWrapperFilter } from "../src/indexer/function-filter.js";
import { indexedSymbolId, indexedSymbolIdPrefix } from "../src/indexer/indexed-symbol-id.js";
import { native } from "../src/native/binding.js";
import { Database, hashContent, parseFile, parseFiles, VectorStore } from "../src/native/index.js";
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

function copyFrozenFixture(source: string, destination: string): void {
  fs.cpSync(source, destination, {
    recursive: true,
    filter: (entry) => {
      if (fs.lstatSync(entry).isSymbolicLink()) {
        throw new Error(`Frozen MCP fixture must not contain symlinks: ${entry}`);
      }
      return true;
    },
  });
}

it("rejects links into files outside a frozen MCP fixture", () => {
  rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-fixture-isolation-"));
  const source = path.join(rawRoot, "source");
  fs.mkdirSync(path.join(source, ".codebase-index"), { recursive: true });
  const outside = path.join(rawRoot, "outside.txt");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(source, ".codebase-index", "config.json"));
  const destination = path.join(rawRoot, "copy");

  expect(() => copyFrozenFixture(source, destination)).toThrow(/must not contain symlinks/);
  expect(fs.existsSync(path.join(destination, ".codebase-index", "config.json"))).toBe(false);
  expect(fs.readFileSync(outside, "utf8")).toBe("outside");
});

function runFifoProbe(mode: "query" | "blocking-control", root: string, query: string, code: string): Promise<unknown> {
  const child = fork(
    fileURLToPath(new URL("./fixtures/function-filter-fifo.ts", import.meta.url)),
    [mode, root, query, code],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  let response: unknown;
  let boundary: unknown;
  let error: Error | undefined;
  let control: Promise<unknown> | undefined;
  // Failsafe only. Readiness, release and the reason for terminating the
  // blocking child are established by IPC, not elapsed time.
  const stop = setTimeout(() => {
    error = new Error(`FIFO ${mode} probe exceeded its hard process deadline`);
    child.kill("SIGKILL");
  }, 15_000);
  child.on("error", (failure) => { error = failure; });
  child.on("message", (message: { event: string; value?: unknown }) => {
    switch (message.event) {
      case "query-paused":
        // Hold the healthy query while a separate child submits an actual
        // blocking open and is reaped. This delay cannot be confused with a hang.
        control = runFifoProbe("blocking-control", root, query, code).then(() => {
          if (child.connected) child.send("resume", (failure) => { if (failure) error = failure; });
        }, (failure: Error) => {
          error = failure;
          child.kill("SIGKILL");
        });
        break;
      case "blocking-open":
        boundary = message.value;
        child.kill("SIGKILL");
        break;
      case "results":
        response = message.value;
        break;
    }
  });
  child.once("close", async (status, signal) => {
    clearTimeout(stop);
    await control;
    if (error) reject(error);
    else if (mode === "blocking-control" && boundary === "open" && signal === "SIGKILL") resolve(boundary);
    else if (mode === "query" && boundary === undefined && status === 0 && response !== undefined && control) resolve(response);
    else reject(new Error(`FIFO ${mode} probe failed: status=${status}, signal=${signal}, blocking open=${boundary}`));
  });
  return promise;
}

it("proves persisted structural function syntax after source drift without admitting detached text or a Zig method", async () => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-structural-functions-")));
  const structuralConfig = parseConfig({ ...config, include: ["**/*.ts", "**/*.zig"] });
  // The legacy splitter skips the short opening and closing windows of the
  // template. Both sources retain the same two overlapping windows at 10–21
  // and 19–30; the missing opening is the only syntax that distinguishes them.
  const ambiguousWindows = [
    "export default", "()=>{", "",
    `void "detached template evidence ${"x".repeat(1100)}";`,
    ...Array<string>(7).fill(""),
    `return "${"y".repeat(1100)}";`,
    ...Array<string>(8).fill(""), "};",
  ].join("\n");
  const detachedFunction = `${"\n".repeat(9)}${ambiguousWindows}\n`;
  const detachedTemplate = `export default \`\n${"\n".repeat(8)}${ambiguousWindows}\n\`;\n`;
  const singleWindow = [
    "export default", "()=>{", "",
    `return "single unanchored window ${"z".repeat(2200)}";`,
    ...Array<string>(7).fill(""), "};",
  ].join("\n");
  const thresholdLines = [
    "export default function () {",
    '  return "crlf split threshold evidence ";',
    ...Array<string>(9).fill(""),
    "  // end of first window",
    "}",
  ];
  // The LF form is exactly the unsplit byte threshold. Keep the final window
  // above the minimum retained size as well.
  thresholdLines[9] = `  // ${"y".repeat(27)}`;
  thresholdLines[10] = "  /* literal\rCR in a block comment */";
  thresholdLines[1] = `${thresholdLines[1].slice(0, -2)}`
    + `${"x".repeat(2000 - thresholdLines.join("\n").length)}";`;
  const longCrlfLines = [...thresholdLines];
  longCrlfLines[1] = `  console.log("crlf boundary evidence ${"x".repeat(2150)}");`;
  longCrlfLines[10] = "  /* literal CR at a CRLF line boundary\r";
  longCrlfLines[11] = "  */ // end of long first window";
  const singleCrlfLines = longCrlfLines.slice(0, 12);
  singleCrlfLines[1] = `  console.log("single crlf boundary evidence ${"x".repeat(2150)}");`;
  singleCrlfLines[11] = "  */ }";
  const lateNamed = `${"\n".repeat(19)}export function indexedLateExport() {\n`
    + '  const value = "named late export evidence";\n  console.log(value);\n  return value;\n}\n';
  const lateInterface = `${"\n".repeat(19)}interface LeadingFixture { description: string; handler: () => void; }\n`;
  const lateNamedMerged = lateInterface + 'export function indexedMergedExport() {\n'
    + '  const value = "named late merged evidence";\n  console.log(value);\n  return value;\n}\n';
  const indexWitness = '\nfunction indexWitness() {\n'
    + '  const run = function nestedWitness() { return "separate nested declaration in the same parser input"; };\n'
    + '  return run();\n}\n';
  const nestedInExport = lateInterface + 'export default function () {\n'
    + '  const run = function nestedWitness() { return "nested inside the authenticated export"; };\n'
    + '  console.log(run);\n  return run();\n}\n'
    + '\nfunction indexWitness() { return "separate declaration authenticating the entire source"; }\n';
  const source = {
    "export.ts": 'export default function () { return "catalog evidence marker"; }\n',
    "control.ts": 'export default class { field = "catalog evidence marker"; }\n',
    "split-export.ts": `export default function () {\n${Array.from({ length: 22 }, (_, i) =>
      `  console.log("continuation evidence ${i}: ${"x".repeat(90)}");`,
    ).join("\n")}\n}\n`,
    "tall-export.ts": `${"\n".repeat(9)}export default function () {\n${"\n".repeat(10)}`
      + '  return "tall unsplit export evidence";\n}\n',
    "merged-export.ts": "interface LeadingFixture { description: string; handler: () => void; }\n"
      + 'export default function () { return "merged anonymous export evidence"; }\n',
    "late-merged-export.ts": `${"\n".repeat(9)}interface ShortLeadingFixture { description: string; handler: () => void; }\n`
      + 'export default function () {\n  return "late merged export evidence"; }\n',
    "named-export.ts": lateNamed,
    "named-export-crlf.ts": lateNamed.replaceAll("\n", "\r\n"),
    "unknown-prefix.ts": `0;${lateNamed}`,
    "named-merged.ts": lateNamedMerged,
    "named-merged-crlf.ts": lateNamedMerged.replaceAll("\n", "\r\n"),
    "sibling-merged.ts": lateInterface + 'export default function () {\n'
      + '  const value = "sibling authenticated export evidence";\n  console.log(value);\n  return value;\n}\n'
      + indexWitness,
    "nested-in-export.ts": nestedInExport,
    "wrong-nested-row.ts": nestedInExport,
    "unknown-prefix-nested.ts": `0;${nestedInExport}`,
    "unprovable-sibling.ts": `0;${lateInterface}` + 'export default function () {\n'
      + '  const value = "unprovable sibling evidence";\n  console.log(value);\n  return value;\n}\n'
      + indexWitness,
    "merged-control.ts": "interface LeadingFixture { description: string; handler: () => void; }\n"
      + 'export default class { field = "merged anonymous class control"; }\n',
    "crlf-export.ts": `${thresholdLines.join("\r\n")}\r\n`,
    "plain-crlf-export.ts": `${thresholdLines.join("\r\n").replace("literal\rCR", "literal CR")}\r\n`,
    "long-crlf-export.ts": `${longCrlfLines.join("\r\n")}\r\n`,
    "single-crlf-export.ts": `${singleCrlfLines.join("\r\n")}\r\n`,
    "siblings.ts": `export interface Shared {\n${Array.from({ length: 10 }, (_, i) =>
      `  value${i}: string;`,
    ).join("\n")}\n} export function Shared() {\n  const value = "same line sibling evidence";\n  console.log(value);\n  return value;\n}\n`,
    "ambiguous-function.ts": detachedFunction,
    "ambiguous-template.ts": detachedFunction,
    "detached-template.ts": `export default \`\n${"\n".repeat(8)}${singleWindow}\n\`;\n`,
    "invalid.ts": "export const = ;\n",
    "worker.zig": "pub const Worker = struct {\n    pub fn structMethod(self: *Worker) void { _ = self; }\n};\n",
  };
  for (const [file, text] of Object.entries(source)) fs.writeFileSync(path.join(root, file), text);
  key = getIndexerCacheKey(root, host);
  const writer = createMcpServer(root, structuralConfig, host);
  // Swap only the parser's read, not discovery and hashing. Even a matching
  // discovery hash cannot distinguish those two stored windows after reopen.
  const readFile = fs.promises.readFile;
  let indexPath: string;
  const read = vi.spyOn(fs.promises, "readFile").mockImplementation(async (...args) =>
    args[0] === path.join(root, "ambiguous-template.ts") ? Buffer.from(detachedTemplate) : readFile(...args));
  try {
    await getIndexerForProject(root, host).index();
    indexPath = (await getIndexerForProject(root, host).getStatus()).indexPath;
    expect(read.mock.calls.filter(([file]) => file === path.join(root, "ambiguous-template.ts"))).toHaveLength(1);
  } finally {
    read.mockRestore();
    await writer.close();
    await indexerCache.get(key)?.close();
    indexerCache.delete(key);
  }
  const database = new Database(path.join(indexPath, "codebase.db"));
  try {
    const nested = database.getChunksByFile("wrong-nested-row.ts").find(({ nodeType }) => nodeType === "function")!;
    database.upsertChunk({ ...nested, name: "wrongNestedWitness" });
  } finally {
    database.close();
  }
  fs.writeFileSync(path.join(root, "export.ts"), "export default class Stale {}\n");
  fs.unlinkSync(path.join(root, "control.ts"));
  fs.unlinkSync(path.join(root, "split-export.ts"));
  fs.unlinkSync(path.join(root, "siblings.ts"));
  fs.unlinkSync(path.join(root, "detached-template.ts"));
  for (const file of [
    "tall-export.ts", "merged-export.ts", "late-merged-export.ts", "merged-control.ts", "crlf-export.ts", "plain-crlf-export.ts",
    "long-crlf-export.ts", "single-crlf-export.ts", "unknown-prefix.ts",
  ]) {
    fs.unlinkSync(path.join(root, file));
  }
  for (const file of ["ambiguous-function.ts", "ambiguous-template.ts"]) {
    fs.writeFileSync(path.join(root, file), `class Stale {}\n${"\n".repeat(30)}`);
  }

  server = createMcpServer(root, structuralConfig, host);
  client = new Client({ name: "structural-function-filter-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const search = async (query: string, chunkType?: "function") => {
    const result = await client!.callTool({ name: "codebase_search", arguments: { query, chunkType, limit: 10 } });
    const text = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    expect(result.isError, text).not.toBe(true);
    return text;
  };

  const unfiltered = await search("catalog evidence marker");
  expect(unfiltered).toMatch(/export_statement[^\n]*[/\\]export\.ts:1-1\b/);
  expect(unfiltered).toMatch(/export_statement[^\n]*[/\\]control\.ts:1-1\b/);
  const filtered = await search("catalog evidence marker", "function");
  expect.soft(filtered).toMatch(/export_statement[^\n]*[/\\]export\.ts:1-1\b/);
  expect(filtered).not.toContain("control.ts");
  fs.unlinkSync(path.join(root, "export.ts"));
  expect.soft(await search("catalog evidence marker", "function")).toMatch(/export_statement[^\n]*[/\\]export\.ts:1-1\b/);
  const continuation = /export_statement[^\n]*[/\\]split-export\.ts:10-21\b/;
  expect(await search("continuation evidence")).toMatch(continuation);
  expect.soft(await search("continuation evidence", "function")).toMatch(continuation);
  for (const [query, expected] of [
    ["tall unsplit export evidence", /export_statement[^\n]*[/\\]tall-export\.ts:10-22\b/],
    ["merged anonymous export evidence", /interface_declaration[^\n]*[/\\]merged-export\.ts:1-2\b/],
    ["late merged export evidence", /interface_declaration[^\n]*[/\\]late-merged-export\.ts:10-12\b/],
    ["named late export evidence", /export_statement "indexedLateExport" in .*[/\\]named-export\.ts:20-24\b/],
    ["named late export evidence", /export_statement "indexedLateExport" in .*[/\\]named-export-crlf\.ts:20-24\b/],
    ["named late merged evidence", /interface_declaration[^\n]*[/\\]named-merged\.ts:20-25\b/],
    ["named late merged evidence", /interface_declaration[^\n]*[/\\]named-merged-crlf\.ts:20-25\b/],
    ["sibling authenticated export evidence", /interface_declaration[^\n]*[/\\]sibling-merged\.ts:20-25\b/],
    ["crlf boundary evidence", /export_statement[^\n]*[/\\]long-crlf-export\.ts:1-12\b/],
    ["end of long first window", /export_statement[^\n]*[/\\]long-crlf-export\.ts:10-13\b/],
    ["single crlf boundary evidence", /export_statement[^\n]*[/\\]single-crlf-export\.ts:1-12\b/],
    ["crlf split threshold evidence", /export_statement[^\n]*[/\\]crlf-export\.ts:1-12\b/],
    ["end of first window", /export_statement[^\n]*[/\\]crlf-export\.ts:10-13\b/],
    ["crlf split threshold evidence", /export_statement[^\n]*[/\\]plain-crlf-export\.ts:1-12\b/],
    ["end of first window", /export_statement[^\n]*[/\\]plain-crlf-export\.ts:10-13\b/],
  ] as const) {
    expect(await search(query)).toMatch(expected);
    expect.soft(await search(query, "function")).toMatch(expected);
  }
  for (const [file, query, expected] of [
    ["named-export.ts", "named late export evidence", /export_statement "indexedLateExport" in .*[/\\]named-export\.ts:20-24\b/],
    ["named-export-crlf.ts", "named late export evidence", /export_statement "indexedLateExport" in .*[/\\]named-export-crlf\.ts:20-24\b/],
    ["named-merged.ts", "named late merged evidence", /interface_declaration[^\n]*[/\\]named-merged\.ts:20-25\b/],
    ["named-merged-crlf.ts", "named late merged evidence", /interface_declaration[^\n]*[/\\]named-merged-crlf\.ts:20-25\b/],
  ] as const) {
    fs.unlinkSync(path.join(root, file));
    expect.soft(await search(query, "function"), `deleted ${file}`).toMatch(expected);
  }
  expect(await search("named late export evidence")).toMatch(/export_statement "indexedLateExport" in .*[/\\]unknown-prefix\.ts:20-24\b/);
  expect(await search("named late export evidence", "function")).not.toContain("unknown-prefix.ts");
  expect(await search("separate nested declaration")).toMatch(
    /function "nestedWitness" in .*[/\\]sibling-merged\.ts:28-28\b/,
  );
  fs.unlinkSync(path.join(root, "sibling-merged.ts"));
  expect.soft(await search("sibling authenticated export evidence", "function")).toMatch(
    /interface_declaration[^\n]*[/\\]sibling-merged\.ts:20-25\b/,
  );
  const nestedWrapper = /interface_declaration[^\n]*[/\\]nested-in-export\.ts:20-25\b/;
  for (const file of ["nested-in-export.ts", "wrong-nested-row.ts", "unknown-prefix-nested.ts"]) {
    fs.unlinkSync(path.join(root, file));
  }
  const nestedUnfiltered = await search("nested inside the authenticated export");
  expect(nestedUnfiltered).toMatch(nestedWrapper);
  expect(nestedUnfiltered).toMatch(/interface_declaration[^\n]*[/\\]wrong-nested-row\.ts:20-25\b/);
  expect(nestedUnfiltered).toMatch(/interface_declaration[^\n]*[/\\]unknown-prefix-nested\.ts:20-25\b/);
  const nestedSearch = await search("nested inside the authenticated export", "function");
  expect.soft(nestedSearch).toMatch(nestedWrapper);
  expect(nestedSearch).toMatch(/function "nestedWitness" in .*[/\\]nested-in-export\.ts:22-22\b/);
  expect(nestedSearch).not.toMatch(/interface_declaration[^\n]*[/\\](?:wrong-nested-row|unknown-prefix-nested)\.ts:/);
  fs.unlinkSync(path.join(root, "unprovable-sibling.ts"));
  expect(await search("unprovable sibling evidence")).toMatch(/interface_declaration[^\n]*[/\\]unprovable-sibling\.ts:20-25\b/);
  expect(await search("unprovable sibling evidence", "function")).not.toContain("unprovable-sibling.ts");
  expect(await search("merged anonymous class control")).toMatch(/interface_declaration[^\n]*[/\\]merged-control\.ts:1-2\b/);
  expect(await search("merged anonymous class control", "function")).not.toContain("merged-control.ts");
  expect(await search("same line sibling evidence")).toMatch(/export_statement "Shared" in .*[/\\]siblings\.ts:12-16\b/);
  expect.soft(await search("same line sibling evidence", "function")).toMatch(
    /export_statement "Shared" in .*[/\\]siblings\.ts:12-16\b/,
  );
  const detached = /export_statement[^\n]*[/\\]ambiguous-(?:function|template)\.ts:10-21\b/g;
  const unfilteredDetached = await search("detached template evidence");
  expect(unfilteredDetached.match(detached) ?? [], unfilteredDetached).toHaveLength(2);
  expect.soft(await search("detached template evidence", "function")).not.toMatch(/[/\\]ambiguous-(?:function|template)\.ts:/);
  fs.writeFileSync(path.join(root, "ambiguous-template.ts"), detachedFunction);
  expect.soft(await search("detached template evidence", "function")).not.toContain("ambiguous-template.ts");
  const single = /export_statement[^\n]*[/\\]detached-template\.ts:10-21\b/;
  expect(await search("single unanchored window")).toMatch(single);
  expect.soft(await search("single unanchored window", "function")).not.toContain("detached-template.ts");
  expect(await search("structMethod")).toMatch(/function_declaration "structMethod" in .*[/\\]worker\.zig:/);
  expect(await search("structMethod", "function")).not.toContain("worker.zig");
});

it.each(["merged", "line-aligned"] as const)("authenticates late %s parser input without using the witness to classify it", async (layout) => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-source-witness-")));
  const query = "ambiguous retained source marker";
  const merged = layout === "merged";
  const leading = "\n".repeat(19) + (merged
    ? "interface SourceWitness { description: string; handler: () => void; }\n" : "");
  const statement = '\nconsole.log("separate retained top-level statement without a declaration witness");\n';
  const source = `${leading}export ${merged ? "default function ()" : "function recovered()"} {\n  console.log("body");\n  return "${query}";\n}\n${statement}`;
  const row = merged ? "interface_declaration" : "export_statement";
  const lastLine = merged ? 24 : 23;
  const sources = {
    "authenticated.ts": source,
    "other-snapshot.ts": source,
    "edited.ts": `0;${source}`,
    "class-only.ts": `${leading}export default class {\n  description = "body";\n  marker = "${query}";\n}\n${statement}`,
  };
  for (const [file, text] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), text);
  const config = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { minScore: 0 },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map(() => ({ embedding: [1, 0, 0, 0] })) });
  });
  try {
    key = getIndexerCacheKey(root, host);
    const writer = createMcpServer(root, config, host);
    const indexer = getIndexerForProject(root, host);
    let indexPath: string;
    try {
      await indexer.index();
      indexPath = (await indexer.getStatus()).indexPath;
    } finally {
      await writer.close();
      await indexer.close();
      indexerCache.delete(key);
    }

    fs.unlinkSync(path.join(root, "authenticated.ts"));
    // Keep the correct digest in the catalog, but never owned alongside this row.
    const database = new Database(path.join(indexPath, "codebase.db"));
    try {
      const authenticated = database.getSymbolsByFile("authenticated.ts");
      expect(authenticated.map(({ name, startLine, endLine }) => [name, startLine, endLine]))
        .toEqual([merged ? ["SourceWitness", 20, 20] : ["recovered", 20, 23]]);
      const witnesses = database.getSymbolsByFile("other-snapshot.ts");
      expect(witnesses.map(({ name }) => name)).toEqual([merged ? "SourceWitness" : "recovered"]);
      const ids = witnesses.map(({ id }) => id);
      database.deleteBranchSymbolsBySymbolIds(ids);
      database.addSymbolsToBranchBatch("witness-only-snapshot", ids);
    } finally {
      database.close();
    }
    // Identical emitted row, different parser input due to a discarded prefix.
    fs.writeFileSync(path.join(root, "edited.ts"), source);

    server = createMcpServer(root, config, host);
    client = new Client({ name: "source-witness-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    for (const [name, input] of [["codebase_search", { query }], ["find_similar", { code: query }]] as const) {
      const retainedRows = async (filters: object) => {
        const response = await client!.callTool({ name, arguments: { ...input, ...filters, limit: 20 } });
        const text = response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        expect(response.isError, text).not.toBe(true);
        return [...text.matchAll(new RegExp(String.raw`${row}[^\n]*[/\\]([^/\\:]+\.ts):20-${lastLine}\b`, "g"))]
          .map(([, file]) => file).sort();
      };
      const companion = await client!.callTool({
        name, arguments: { ...input, ...(name === "codebase_search"
          ? { query: "separate retained top-level statement" }
          : { code: "separate retained top-level statement" }), limit: 20 },
      });
      expect(companion.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n"))
        .toMatch(new RegExp(String.raw`expression_statement[^\n]*[/\\]authenticated\.ts:${lastLine + 2}-${lastLine + 2}\b`));
      expect(await retainedRows({}), name).toEqual(Object.keys(sources).sort());
      expect.soft(await retainedRows({ chunkType: "function" }), name).toEqual(["authenticated.ts"]);
    }
  } finally {
    fetch.mockRestore();
  }
});

it.each([
  { start: 25, end: 40, sibling: true, eol: "\n", windows: ["25-36", "34-40"] },
  { start: 20, end: 32, sibling: false, eol: "\n", windows: ["20-31", "29-32"] },
  { start: 20, end: 32, sibling: false, eol: "\r\n", windows: ["20-31", "29-32"] },
  { start: 20, end: 33, sibling: false, eol: "\n", windows: ["20-31", "29-33"], nested: 28 },
  { start: 20, end: 33, sibling: false, eol: "\r\n", windows: ["20-31", "29-33"], nested: 28 },
  { start: 20, end: 33, sibling: false, eol: "\r\n", windows: ["20-31", "29-33"], nested: 28, longNested: true },
  { start: 25, end: 40, sibling: true, eol: "\n", windows: ["25-36", "34-40"], nested: 33 },
  { start: 25, end: 40, sibling: true, eol: "\r\n", windows: ["25-36", "34-40"], nested: 33 },
  { start: 20, end: 33, sibling: false, eol: "\n", windows: ["20-31", "29-33"], inline: " " },
  { start: 20, end: 33, sibling: false, eol: "\r\n", windows: ["20-31", "29-33"], inline: "", noFinalEol: true },
  { start: 20, end: 40, sibling: false, eol: "\n", windows: ["20-31", "29-40"], sameStart: true },
  { start: 20, end: 40, sibling: false, eol: "\r\n", windows: ["20-31", "29-40"], sameStart: true },
  { start: 20, end: 40, sibling: false, eol: "\n", windows: ["20-31", "29-40"], sameStart: true, inline: " " },
  { start: 20, end: 33, sibling: false, eol: "\n", windows: ["20-31", "29-33"], openingInline: true },
  { start: 20, end: 40, sibling: false, eol: "\r\n", windows: ["20-31", "29-40"], sameStart: true, openingInline: true },
  { start: 20, end: 33, sibling: false, eol: "\n", windows: ["20-31", "29-33"], inline: " ", repeatClosing: true },
  { start: 20, end: 33, sibling: false, eol: "\n", windows: ["20-31", "29-33"], openingInline: true, openingTight: true, inline: " " },
  { start: 20, end: 33, sibling: false, eol: "\r\n", windows: ["20-31", "29-33"], nested: 28, longNested: true, openingInline: true, inline: "", repeatClosing: true, noFinalEol: true },
])("authenticates deleted split export windows at $start–$end (nested: $nested, split nested: $longNested, same start: $sameStart, opening inline: $openingInline, tight opening: $openingTight, closing inline: $inline, repeated close: $repeatClosing, EOL: $eol) in both MCP retrieval tools", async ({
  start, end, sibling, eol, windows, nested, sameStart, inline, noFinalEol, openingInline, longNested, openingTight, repeatClosing,
}) => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-window-witness-")));
  const query = "retained overlapping window marker";
  const leading = "\n".repeat(19) + (sibling ? "export interface SourceWitness { description: string; }\n" + "\n".repeat(4) : "");
  const lines = Array.from({ length: end - start - 1 }, (_, index) =>
    `  console.log("${query} ${index} ${"x".repeat(184)}");`);
  if (nested !== undefined) {
    lines[nested - start - 1] = "  const run = function nestedWitness() {";
    lines[nested - start + 3] = "  };";
    if (longNested) {
      lines[nested - start + 1] = `    console.log("${"x".repeat(2150)}"); // literal CR\r`;
    }
  }
  const opening = sameStart
    ? "export function recovered(run = function nestedWitness() {"
    : `export ${sibling ? "default function ()" : "function recovered()"} {`;
  if (sameStart) {
    for (let i = 0; i < 11; i++) lines[i] = `  console.log("${query} ${i}");`;
    lines[11] = "}) {";
  }
  const companion = sibling ? "SourceWitness" : openingInline ? "separate opening statement" : "separate later statement";
  const openingStatement = `console.log("separate opening statement ${"s".repeat(90)}");`;
  const closingStatement = `console.log("separate later statement ${"s".repeat(90)}");`;
  const prefix = openingInline ? `${openingStatement}${openingTight ? "" : " "}` : "";
  const statementLine = inline === undefined ? end + 2 : end;
  const closing = repeatClosing ? `  ${closingStatement} }` : "}";
  const source = `${leading}${prefix}${opening}\n${lines.join("\n")}\n${closing}`
    + (sibling || (openingInline && inline === undefined) ? "" : `${inline ?? "\n\n"}${closingStatement}`)
    + (noFinalEol ? "" : "\n");
  const files = ["recovered.ts", "discarded-prefix.ts", "conflicting-overlap.ts"];
  if (nested !== undefined || sameStart) files.push("conflicting-nested.ts");
  if (inline !== undefined) files.push("unretained-inline-space.ts");
  if (openingInline) files.push("unretained-boundary.ts");
  const permuteRows = Boolean(openingInline && (sameStart || longNested));
  if (permuteRows) files.push("reversed.ts");
  for (const file of files) {
    const text = (file === "unretained-inline-space.ts"
      ? source.replace(`}${inline}${closingStatement}`, `}\t${" ".repeat(19)}${closingStatement}`)
      : file === "unretained-boundary.ts" ? source.replace(prefix, `${prefix}0; `) : source
    ).replaceAll("\n", eol);
    fs.writeFileSync(path.join(root, file), file === "discarded-prefix.ts" ? `0;${text}` : text);
  }
  const hybridConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { fusionStrategy: "weighted", hybridWeight: 0, minScore: 0.6 },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map((text) => {
      // Relevance is explicit: the retained statement or nested expression
      // must not win the unfiltered slot over an overlapping export window.
      const body = text.includes("\n\n") ? text.slice(text.indexOf("\n\n") + 2) : text;
      if (text === query || body.startsWith(opening) || body.startsWith(lines[8]!)) {
        return { embedding: [1, 0, 0, 0] };
      }
      if (text === companion || body === openingStatement || body === closingStatement || (sibling && body.includes(companion))) {
        return { embedding: [0, 1, 0, 0] };
      }
      return { embedding: [0, 0, 1, 0] };
    }) });
  });
  try {
    key = getIndexerCacheKey(root, host);
    server = createMcpServer(root, hybridConfig, host);
    client = new Client({ name: "covering-window-witness-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const indexer = getIndexerForProject(root, host);
    await indexer.index();
    const database = new Database(path.join((await indexer.getStatus()).indexPath, "codebase.db"));
    try {
      const retained = database.getChunksByFile("recovered.ts");
      if (!sibling) {
        expect(retained.filter(({ nodeType }) => nodeType === "export_statement")
          .map(({ startLine, endLine }) => `${startLine}-${endLine}`).sort()).toEqual(windows);
        const statements = retained.filter(({ nodeType }) => nodeType === "expression_statement");
        expect(statements.map(({ startLine, endLine, contentHash }) => [startLine, endLine, contentHash]))
          .toEqual([
            ...(openingInline ? [[start, start, hashContent(openingStatement)]] : []),
            ...(!openingInline || inline !== undefined ? [[statementLine, statementLine, hashContent(closingStatement)]] : []),
          ]);
        if (repeatClosing) {
          expect(retained.find(({ startLine }) => startLine === start + 9)?.contentHash)
            .toBe(hashContent(lines.slice(8).concat(closing).join("\n")));
        }
      }
      if (longNested) {
        const corroborator = retained.find(({ name }) => name === "nestedWitness");
        const nestedSource = ["function nestedWitness() {", ...lines.slice(nested! - start, nested! - start + 3), "  }"].join("\n");
        expect(corroborator).toMatchObject({
          nodeType: "function", startLine: nested, endLine: nested! + 4,
          contentHash: hashContent(nestedSource),
        });
        expect(fs.readFileSync(path.join(root, "recovered.ts"), "utf8"))
          .toContain(nestedSource.replaceAll("\n", "\r\n"));
      }
      if (openingInline) {
        const rowKey = ({ nodeType, name, startLine, endLine, contentHash }: ChunkData) =>
          JSON.stringify([nodeType, name, startLine, endLine, contentHash]);
        const retainedKeys = retained.map(rowKey);
        expect(database.getChunksByFile("unretained-boundary.ts").map(rowKey).sort())
          .toEqual([...retainedKeys].sort());
        if (permuteRows) {
          const reversedKeys = [...retainedKeys].reverse();
          // The catalog orders by page start before source line. Supply only
          // sort metadata: these TypeScript rows are still not document rows.
          for (const row of database.getChunksByFile("reversed.ts")) {
            database.upsertChunk({ ...row, pageStart: reversedKeys.indexOf(rowKey(row)) + 1 });
          }
          expect(database.getChunksByFile("reversed.ts").map(rowKey)).toEqual(reversedKeys);
        }
        expect(database.getSymbolsByFile("recovered.ts"))
          .toContainEqual(expect.objectContaining({ name: "recovered", startLine: start, endLine: end }));
      }
      if (sameStart) {
        expect(retained.find(({ name }) => name === "nestedWitness"))
          .toMatchObject({ nodeType: "function", startLine: 20, endLine: 32 });
      }
      const continuation = database.getChunksByFile("conflicting-overlap.ts")
        .find(({ startLine, endLine }) => startLine === start + 9 && endLine === end)!;
      const sourceText = lines.slice(8).concat(closing).join("\n").replace(query, "conflicting window bytes");
      database.upsertChunk({ ...continuation, sourceText, contentHash: hashContent(sourceText) });
      if (nested !== undefined || sameStart) {
        const row = database.getChunksByFile("conflicting-nested.ts")
          .find(({ name }) => name === "nestedWitness");
        const startLine = sameStart ? start : nested!;
        expect(row).toMatchObject({ startLine, endLine: sameStart ? 32 : startLine + 4 });
        const sourceText = sameStart
          ? ["function wrongWitness() {", ...lines.slice(0, 11), "}"].join(eol)
          : ["function wrongWitness() {", ...lines.slice(startLine - start, startLine - start + 3), "  }"].join(eol);
        database.upsertChunk({ ...row!, sourceText, contentHash: hashContent(sourceText) });
      }
    } finally {
      database.close();
    }
    for (const file of files) fs.unlinkSync(path.join(root, file));

    for (const [name, input] of [["codebase_search", { query }], ["find_similar", { code: query }]] as const) {
      const rows = async (filters: object) => {
        const response = await client!.callTool({ name, arguments: { ...input, ...filters, limit: 20 } });
        const text = response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        expect(response.isError, text).not.toBe(true);
        return [...text.matchAll(/export_statement[^\n]*[/\\]([^/\\:]+\.ts):(\d+-\d+)\b/g)]
          .flatMap(([, file, range]) => windows.includes(range) ? [`${file}:${range}`] : []).sort();
      };
      expect(await rows({}), name).toEqual(files.flatMap((file) => windows.map((range) => `${file}:${range}`)).sort());
      const response = await client!.callTool({ name, arguments: name === "codebase_search"
        ? { query: companion, limit: 20 } : { code: companion, limit: 20 } });
      const text = response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
      expect(response.isError, text).not.toBe(true);
      expect(text).toMatch(sibling
        ? /export_statement[^\n]*[/\\]recovered\.ts:20-20\b/
        : new RegExp(String.raw`expression_statement[^\n]*[/\\]recovered\.ts:${openingInline ? start : statementLine}-${openingInline ? start : statementLine}\b`));
      const authenticated = permuteRows ? ["recovered.ts", "reversed.ts"] : ["recovered.ts"];
      expect.soft(await rows({ chunkType: "function" }), name)
        .toEqual(authenticated.flatMap((file) => windows.map((range) => `${file}:${range}`)));
    }
  } finally {
    fetch.mockRestore();
  }
});

it("recovers independent legacy joins in both tools and distinguishes budget exhaustion from missing bytes", async () => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-layout-budget-")));
  const query = "legacy layout replay marker";
  const leading = "\n".repeat(19);
  const statement = (i: number) => `console.log("adjacent${i} ${"s".repeat(90)}");`;
  const block = (i: number, separator: string, nested = false, trailing = statement(i)) => [
    `export function replay${i}() {`,
    ...Array.from({ length: 12 }, (_, line) => `  console.log("${query} ${i}:${line} ${"x".repeat(184)}");`),
    (nested ? `  (function nestedWitness(){ console.log("${"n".repeat(120)}"); })(); ${statement(i)} ` : "")
      + `}${separator}${trailing}`,
  ].join("\n");
  const mixed = `${leading}${block(0, " ")}\n\n${block(1, "")}\n`;
  const longer = (i: number) => `console.log("longer${i} ${"l".repeat(130)}");`;
  const mixedOrder = `${leading}${block(2, " ", false, `${longer(2)} ${statement(2)}`)}\n\n`
    + `${block(3, " ", false, `${statement(3)} ${longer(3)}`)}\n`;
  const longest = `console.log("longest4 ${"L".repeat(170)}");`;
  // Neither catalog length order nor its reverse can recover this site.
  const permutation = `${leading}${block(4, " ", false, `${longer(4)} ${longest} ${statement(4)}`)}\n`;
  const ascending = [["s", 90], ["l", 130], ["L", 170], ["m", 210]] as const;
  const ascendingStatements = ascending
    .map(([char, length], i) => `console.log("ascending${i} ${char.repeat(length)}");`);
  // Adding permutations at the second site must not delay reverse at the first.
  const legacyMix = `${leading}${block(6, " ", false, `${statement(6)} ${longer(6)}`)}\n\n`
    + `${block(7, " ", false, ascendingStatements.slice(0, 3).reverse().join(" "))}\n`;
  const sources = {
    "ascending.ts": `${leading}${block(5, " ", false, ascendingStatements.join(" "))}\n`,
    "legacy-mix.ts": legacyMix,
    "nested.ts": `${leading}${block(0, " ", true)}\n`,
    "mixed.ts": mixed,
    "missing.ts": `0;${mixed}`,
    "order.ts": mixedOrder,
    "permutation.ts": permutation,
    // The first tight join is in the second half of a 2^12-layout family.
    "over.ts": leading + Array.from({ length: 12 }, (_, i) => block(i, i % 2 ? " " : "")).join("\n\n") + "\n",
  };
  for (const [file, text] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), text);
  const hybridConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { fusionStrategy: "weighted", hybridWeight: 0, minScore: 0.6 },
    debug: { enabled: true, logLevel: "debug", logSearch: true },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map((text) => ({
      embedding: text.includes(query) ? [1, 0, 0, 0] : [0, 1, 0, 0],
    })) });
  });
  try {
    key = getIndexerCacheKey(root, host);
    server = createMcpServer(root, hybridConfig, host);
    const indexer = getIndexerForProject(root, host);
    await indexer.index();
    const database = new Database(path.join((await indexer.getStatus()).indexPath, "codebase.db"));
    try {
      const retained = database.getChunksByFile("order.ts");
      expect(retained.filter(({ nodeType }) => nodeType === "export_statement")
        .map(({ startLine, endLine }) => `${startLine}-${endLine}`))
        .toEqual(["20-31", "29-33", "35-46", "44-48"]);
      expect(retained.filter(({ nodeType }) => nodeType === "expression_statement")
        .map(({ startLine, endLine, contentHash }) => `${startLine}-${endLine}:${contentHash}`).sort())
        .toEqual([
          `33-33:${hashContent(longer(2))}`, `33-33:${hashContent(statement(2))}`,
          `48-48:${hashContent(statement(3))}`, `48-48:${hashContent(longer(3))}`,
        ].sort());
      const permuted = database.getChunksByFile("permutation.ts");
      expect(permuted.filter(({ nodeType }) => nodeType === "export_statement")
        .map(({ startLine, endLine, name }) => [startLine, endLine, name]))
        .toEqual([[20, 31, "replay4"], [29, 33, "replay4"]]);
      expect(permuted.filter(({ nodeType }) => nodeType === "expression_statement")
        .map(({ startLine, endLine, contentHash }) => `${startLine}-${endLine}:${contentHash}`).sort())
        .toEqual([longer(4), longest, statement(4)].map((text) => `33-33:${hashContent(text)}`).sort());
      expect(database.getChunksByFile("ascending.ts")
        .map(({ nodeType, startLine, endLine, contentHash, name }) =>
          `${nodeType}:${startLine}-${endLine}:${contentHash}:${name ?? ""}`).sort())
        .toEqual([
          "export_statement:20-31:187ba6d63e5459fd:replay5",
          "export_statement:29-33:442dd0bc028a1667:replay5",
          "expression_statement:33-33:3cdb89a972c7d874:",
          "expression_statement:33-33:917d3cd2a6c2e86c:",
          "expression_statement:33-33:a7e81e59ad8fd9b6:",
          "expression_statement:33-33:d3feed0eeba74363:",
        ]);
    } finally {
      database.close();
    }
    client = new Client({ name: "legacy-layout-budget-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = [["codebase_search", { query }], ["find_similar", { code: query }]] as const;
    const rows = async (name: typeof tools[number][0], input: object, chunkType?: "function") => {
      const response = await client!.callTool({ name, arguments: { ...input, chunkType, limit: 50 } });
      const text = response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
      expect(response.isError, text).not.toBe(true);
      return [...text.matchAll(/export_statement[^\n]*[/\\]([^/\\:]+\.ts):(\d+-\d+)\b/g)]
        .map(([, file, span]) => `${file}:${span}`).sort();
    };
    const expected = [
      "ascending.ts:20-31", "ascending.ts:29-33",
      "legacy-mix.ts:20-31", "legacy-mix.ts:29-33", "legacy-mix.ts:35-46", "legacy-mix.ts:44-48",
      "mixed.ts:20-31", "mixed.ts:29-33", "mixed.ts:35-46", "mixed.ts:44-48",
      "nested.ts:20-31", "nested.ts:29-33",
      "order.ts:20-31", "order.ts:29-33", "order.ts:35-46", "order.ts:44-48",
      "permutation.ts:20-31", "permutation.ts:29-33",
    ];
    for (const [name, input] of tools) {
      const unfiltered = await rows(name, input);
      for (const file of ["ascending.ts", "permutation.ts"]) {
        expect(unfiltered.filter((row) => row.startsWith(`${file}:`)), name)
          .toEqual([`${file}:20-31`, `${file}:29-33`]);
      }
      const live = await rows(name, input, "function");
      expect(live, name).toEqual(expect.arrayContaining([...expected, "missing.ts:20-31", "over.ts:20-31"]));
    }
    for (const file of Object.keys(sources)) fs.unlinkSync(path.join(root, file));
    for (const [name, input] of tools) {
      const retained = await rows(name, input);
      expect(retained, name).toEqual(expect.arrayContaining([...expected, "missing.ts:20-31", "over.ts:20-31"]));
      const before = indexer.getLogger().getLogs().length;
      expect.soft(await rows(name, input, "function"), name).toEqual(expected);
      expect.soft(indexer.getLogger().getLogs().slice(before)
        .filter(({ message }) => message === "Legacy function replay budget exhausted")
        .map(({ data }) => data?.filePath), name).toEqual(["over.ts"]);
    }
  } finally {
    fetch.mockRestore();
  }
});

function replaySchedulingFixtures(earlyCount: number) {
  const query = "shared replay scheduling marker";
  const leading = "\n".repeat(19);
  const statements = (name: string) => [170, 130, 90].map((size) =>
    `console.log("${name} ${"s".repeat(size)}");`);
  const block = (name: string, trailing: readonly string[]) => [
    `export function ${name}() {`,
    ...Array.from({ length: 12 }, (_, line) => `  console.log("${query} ${name}:${line} ${"x".repeat(184)}");`),
    `} ${trailing.join(" ")}`,
  ].join("\n");
  const early = Array.from({ length: earlyCount }, (_, i) => {
    const first = `first${i}`;
    const second = `second${i}`;
    const left = statements(first);
    const [longest, medium, shortest] = statements(second);
    const right = [longest, shortest, medium];
    return {
      file: `a${i}/a${i}.ts`,
      source: `${leading}${block(first, left)}\n\n${block(second, right)}\n`,
      wrappers: [[20, 31, first], [29, 33, first], [35, 46, second], [44, 48, second]],
      expressions: [...left.map((text) => [33, text] as const), ...right.map((text) => [48, text] as const)],
    };
  });
  const trailing = statements("later").slice(0, 1);
  const later = {
    file: "z.ts",
    source: `${leading}${block("later", trailing)}\n`,
    wrappers: [[20, 31, "later"], [29, 33, "later"]],
    expressions: trailing.map((text) => [33, text] as const),
  };
  return { query, leading, early, later };
}

it.each([
  { name: "gives a later deleted wrapper a first replay pass in both MCP tools", earlyCount: 4, cutoff: false },
  { name: "skips 32 below-cutoff proof inputs without dropping exact-cutoff windows", earlyCount: 32, cutoff: true },
])("$name", async ({ earlyCount, cutoff }) => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-replay-schedule-")));
  const { query, leading, early, later } = replaySchedulingFixtures(earlyCount);
  const fixtures = [...early, later];
  for (const { file, source } of fixtures) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  const hybridConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { fusionStrategy: "weighted", hybridWeight: 0, minScore: cutoff ? 0 : 0.6 },
    debug: { enabled: true, logLevel: "debug", logSearch: true },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map((text) => {
      if (!text.includes(query)) return { embedding: cutoff ? [-1, 0, 0, 0] : [0, 1, 0, 0] };
      if (!cutoff || text === query) return { embedding: [1, 0, 0, 0] };
      // Orthogonal vectors give an exact zero cosine score without depending on
      // the native SIMD kernel rounding self-similarity to exactly one.
      if (text.includes("later:")) return { embedding: [0, 1, 0, 0] };
      return { embedding: [-0.8, 0.6, 0, 0] };
    }) });
  });
  try {
    key = getIndexerCacheKey(root, host);
    server = createMcpServer(root, hybridConfig, host);
    const indexer = getIndexerForProject(root, host);
    await indexer.index();
    const database = new Database(path.join((await indexer.getStatus()).indexPath, "codebase.db"));
    try {
      for (const { file, source, wrappers, expressions } of fixtures) {
        const rows = database.getChunksByFile(file);
        expect(rows.filter(({ nodeType }) => nodeType === "export_statement")
          .map(({ startLine, endLine, name }) => [startLine, endLine, name]), file).toEqual(wrappers);
        expect(rows.filter(({ nodeType }) => nodeType === "expression_statement")
          .map(({ startLine, endLine, contentHash }) => `${startLine}-${endLine}:${contentHash}`).sort(), file)
          .toEqual(expressions.map(([line, text]) => `${line}-${line}:${hashContent(text)}`).sort());
        expect(rows, file).toHaveLength(wrappers.length + expressions.length);
        // Isolated proof: assemble each whole input from catalog bytes, with
        // just the fixture's known whitespace and order. The shared search
        // must not mistake an expensive layout for missing retained evidence.
        const texts = database.getEmbeddingTextsForFile(file);
        const bodies = new Map(rows.map(({ contentHash, sourceText }) => {
          const text = sourceText ?? texts?.[contentHash] ?? "";
          const body = hashContent(text) === contentHash ? text : text.slice(text.indexOf("\n\n") + 2);
          expect(hashContent(body), `${file}:${contentHash}`).toBe(contentHash);
          return [contentHash, body];
        }));
        const reconstructed = leading + wrappers.filter((_, i) => i % 2 === 0)
          .map(([start], i) => {
            const head = rows.find((row) => row.startLine === start && row.nodeType === "export_statement")!;
            const tail = rows.find((row) => row.startLine === wrappers[i * 2 + 1][0]
              && row.nodeType === "export_statement")!;
            const statements = expressions.filter(([line]) => line === tail.endLine)
              .map(([, text]) => bodies.get(hashContent(text)));
            return `${bodies.get(head.contentHash)}\n${bodies.get(tail.contentHash)!.split("\n").slice(3).join("\n")}`
              + ` ${statements.join(" ")}`;
          }).join("\n\n") + "\n";
        expect(reconstructed, file).toBe(source);
        const hash = hashContent(reconstructed);
        expect(database.getAllBranches().some((branch) =>
          rows.every(({ chunkId }) => database.chunkExistsOnBranch(branch, chunkId))
          && database.getSymbolsForFiles([file], branch).some((symbol) =>
            symbol.id === indexedSymbolId(file, symbol, hash))), file).toBe(true);
        expect(parseFile(file, reconstructed)
          .map(({ chunkType, startLine, endLine, content, name }) =>
            `${chunkType}:${startLine}:${endLine}:${hashContent(content)}:${name ?? ""}`).sort(), file)
          .toEqual(rows.map(({ nodeType, startLine, endLine, contentHash, name }) =>
            `${nodeType}:${startLine}:${endLine}:${contentHash}:${name ?? ""}`).sort());
      }
    } finally {
      database.close();
    }

    client = new Client({ name: "shared-replay-schedule-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    if (cutoff) {
      for (const { file } of fixtures) fs.unlinkSync(path.join(root, file));
      const vectorSearch = vi.spyOn(VectorStore.prototype, "search");
      const proofFilter = vi.spyOn(FunctionWrapperFilter.prototype, "filter");
      try {
        const run = async (filters: object) => {
          const response = await client!.callTool({
            name: "find_similar", arguments: { code: query, limit: 80, ...filters },
          });
          const text = response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
          expect(response.isError, text).not.toBe(true);
          return [...text.matchAll(/export_statement[^\n]*[/\\]([^/\\:]+\.ts):(\d+-\d+)\b/g)]
            .map(([, file, span]) => `${file}:${span}`);
        };
        const baseline = await run({});
        expect(baseline.toSorted()).toEqual(["z.ts:20-31", "z.ts:29-33"]);
        expect(proofFilter).not.toHaveBeenCalled();
        const before = indexer.getLogger().getLogs().length;
        const filtered = await run({ chunkType: "function" });
        const candidates = vectorSearch.mock.results.at(-1)!.value;
        const wrappers = candidates.filter(({ metadata }) => metadata.chunkType === "export_statement");
        for (const { file } of early) {
          const distractors = wrappers.filter(({ metadata }) => metadata.filePath === file);
          expect(distractors).toHaveLength(4);
          expect(distractors.every(({ score }) => score < 0), file).toBe(true);
        }
        const target = wrappers.filter(({ metadata }) => metadata.filePath === "z.ts");
        expect(target.map(({ score }) => score)).toEqual([0, 0]);
        expect(proofFilter.mock.calls.flatMap(([inputs]) => inputs.map(({ id }) => id)).sort())
          .toEqual(target.map(({ id }) => id).sort());
        expect(filtered).toEqual(baseline);
        expect(indexer.getLogger().getLogs().slice(before).filter(({ message }) =>
          message === "Legacy function replay budget exhausted")).toEqual([]);
      } finally {
        proofFilter.mockRestore();
        vectorSearch.mockRestore();
      }
      return;
    }
    const tools = [["codebase_search", { query }], ["find_similar", { code: query }]] as const;
    const windows = async (name: typeof tools[number][0], input: object, filters: object) => {
      const response = await client!.callTool({ name, arguments: { ...input, ...filters, limit: 80 } });
      const text = response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
      expect(response.isError, text).not.toBe(true);
      return [...text.matchAll(/export_statement[^\n]*[/\\]([^/\\:]+\.ts):(\d+-\d+)\b/g)]
        .map(([, file, span]) => `${file}:${span}`).sort();
    };
    for (const [name, input] of tools) {
      for (const { file, wrappers } of early) {
        expect(await windows(name, input, { directory: path.dirname(file), chunkType: "function" }), name)
          .toEqual(wrappers.map(([start, end]) => `${path.basename(file)}:${start}-${end}`).sort());
      }
    }
    for (const { file } of fixtures) fs.unlinkSync(path.join(root, file));
    for (const [name, input] of tools) {
      expect(await windows(name, input, {}), name).toEqual(fixtures.flatMap(({ file, wrappers }) =>
        wrappers.map(([start, end]) => `${path.basename(file)}:${start}-${end}`)).sort());
      const before = indexer.getLogger().getLogs().length;
      const filtered = await windows(name, input, { chunkType: "function" });
      expect.soft(filtered.filter((row) => row.startsWith("z.ts:")), name)
        .toEqual(["z.ts:20-31", "z.ts:29-33"]);
      expect.soft(indexer.getLogger().getLogs().slice(before)
        .filter(({ message }) => message === "Legacy function replay budget exhausted")
        .map(({ data }) => data?.filePath), name)
        .toEqual(early.map(({ file }) => file));
    }
  } finally {
    fetch.mockRestore();
  }
});

it("rejects foreign replay receivers without changing a live session", () => {
  const Replay = native.IndexedFunctionReplay;
  const replay = new Replay();
  replay.queue("empty.ts", [], []);
  expect(() => Replay()).toThrow();
  const foreign = Object.create(Replay.prototype);
  for (const [method, args] of [
    ["queue", ["empty.ts", [], []]],
    ["finish", [() => undefined]],
    ["pendingBytes", []],
    ["pendingHighWater", []],
    ["discard", []],
  ] as const) {
    expect(() => Reflect.apply(Replay.prototype[method], foreign, args)).toThrow();
  }
  expect(replay.finish(() => undefined)).toEqual([
    { keys: [], distinctExpressions: [], replayBudgetExhausted: false },
  ]);
});

it("keeps the replay busy during effectful queue conversion and preserves conversion errors", () => {
  const replay = new native.IndexedFunctionReplay();
  replay.queue("already-queued.ts", [], []);
  const failure = new Error("snapshot accessor failed");
  let observed: unknown;
  try {
    replay.queue("bad.ts", [], [{
      get rows() {
        expect(() => replay.discard()).toThrow(/busy/i);
        throw failure;
      },
      witnesses: [],
    }]);
  } catch (error) {
    observed = error;
  }
  expect(observed).toBe(failure);
  expect(replay.finish(() => undefined)).toEqual([]);
  replay.queue("reused.ts", [], []);
  expect(replay.finish(() => undefined)).toEqual([
    { keys: [], distinctExpressions: [], replayBudgetExhausted: false },
  ]);
});

it("bounds a large paused replay batch and reloads denied proofs after later first passes", () => {
  const { early, later } = replaySchedulingFixtures(12);
  const inputs = [...early, later].map(({ file, source: fixtureSource }, index) => {
    // The oversized ticket still has a feasible proof: the covering input
    // includes a retained 600 KiB statement and crosses the first-pass quantum.
    const source = index === 0
      ? `${later.source}\nconsole.log("${"x".repeat(600 * 1024)}");\n`
      : fixtureSource;
    const [{ chunks: parsed, symbols }] = parseFiles([{ path: file, content: source }]);
    const hash = hashContent(source);
    const chunks = parsed.map(({ chunkType: kind, name, startLine, endLine, content }) => ({
      kind, name, startLine, endLine, hash: hashContent(content), source: content,
    }));
    const snapshot = {
      rows: chunks.map((_, i) => i),
      witnesses: symbols.map((symbol) => ({
        id: indexedSymbolId(file, symbol, hash), prefix: indexedSymbolIdPrefix(file, symbol),
        startLine: symbol.startLine, endLine: symbol.endLine,
      })),
    };
    expect(snapshot.witnesses.length).toBeGreaterThan(0);
    // Another branch's retained bytes share the file's native input vector.
    // The snapshots under test still use real parser rows and real witnesses.
    const padding = index === 0 ? 17 * 1024 * 1024 : 2 * 1024 * 1024;
    const extra = "p".repeat(padding);
    const padded = file === later.file ? chunks : [...chunks, {
      kind: "expression_statement", startLine: 1, endLine: 1, hash: hashContent(extra),
      ...(index % 2 === 0 ? { source: extra } : { embeddingText: extra }),
    }];
    return { filePath: file, chunks, padded, snapshot };
  });
  const replay = new native.IndexedFunctionReplay();
  for (const { filePath, padded, snapshot } of inputs) {
    replay.queue(filePath, padded, [snapshot]);
  }
  const highWater = replay.pendingHighWater();
  expect(highWater).toBeGreaterThan(14 * 1024 * 1024);
  expect(highWater).toBeLessThanOrEqual(16 * 1024 * 1024);
  const reloaded: string[] = [];
  const proofs = replay.finish((file: number, snapshot: number) => {
    expect(snapshot).toBe(0);
    const { filePath, chunks, snapshot: indexedSnapshot } = inputs[file];
    expect(() => replay.pendingBytes()).toThrow(/busy/i);
    expect(() => replay.finish(() => undefined)).toThrow(/busy/i);
    const independent = new native.IndexedFunctionReplay();
    independent.queue("independent.ts", [], []);
    expect(independent.finish(() => undefined)).toEqual([
      { keys: [], distinctExpressions: [], replayBudgetExhausted: false },
    ]);
    reloaded.push(filePath);
    return { filePath, chunks, snapshot: indexedSnapshot };
  });
  expect(reloaded[0]).toBe(early[0].file);
  expect(reloaded.length).toBeGreaterThan(1);
  expect(reloaded).not.toContain(later.file);
  const windows = (index: number) => proofs[index].keys.map((key: string) => key.split(":").slice(1, 3).join("-")).sort();
  expect(windows(0)).toEqual(["20-31", "29-33"]);
  expect(windows(inputs.length - 1)).toEqual(["20-31", "29-33"]);
  expect(proofs[0].replayBudgetExhausted).toBe(false);
  expect(proofs.at(-1).replayBudgetExhausted).toBe(false);
  expect(replay.pendingBytes()).toBe(0);

  const abandoned = new native.IndexedFunctionReplay();
  for (const { filePath, padded, snapshot } of inputs.slice(0, 2)) {
    abandoned.queue(filePath, padded, [snapshot]);
  }
  expect(abandoned.pendingBytes()).toBeGreaterThan(0);
  const abandonedHighWater = abandoned.pendingHighWater();
  const failure = { message: "reload failed" };
  let observed: unknown;
  try {
    abandoned.finish(() => { throw failure; });
  } catch (error) {
    observed = error;
  }
  expect(observed).toBe(failure);
  expect(abandoned.pendingBytes()).toBe(0);
  expect(abandoned.pendingHighWater()).toBe(abandonedHighWater);
  expect(abandoned.finish(() => undefined)).toEqual([]);
  abandoned.queue(inputs[0].filePath, inputs[0].padded, [inputs[0].snapshot]);
  expect(abandoned.finish(() => undefined)).toEqual([
    { keys: [], distinctExpressions: [], replayBudgetExhausted: false },
  ]);
  const { filePath, padded, snapshot } = inputs[1];
  abandoned.queue(filePath, padded, [snapshot]);
  expect(abandoned.pendingBytes()).toBeGreaterThan(0);
  abandoned.discard();
  expect(abandoned.pendingBytes()).toBe(0);
});

it.each([
  { scope: "directory", distractor: "earlier/a0.ts", filters: { directory: "kept" } },
  { scope: "fileType", distractor: "kept/a0.js", filters: { fileType: "ts" } },
  { scope: "excludeFile", distractor: "kept/a0.ts", filters: { excludeFile: "kept/a0.ts" } },
])("keeps deleted wrapper windows when $scope excludes earlier replay work", async ({ scope, distractor, filters }) => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-scoped-replay-")));
  const query = "scoped replay marker";
  const block = (i: number) => [
    `export function replay${i}() {`,
    ...Array.from({ length: 12 }, (_, line) => `  console.log("${query} ${i}:${line} ${"x".repeat(154)}");`),
    `} console.log("adjacent${i} ${"s".repeat(90)}");`,
  ].join("\n");
  const leading = "\n".repeat(19);
  const target = "kept/z.ts";
  // The discarded prefix makes the 9 independently joined statements
  // unauthenticatable; a scoped query must exclude their replay work.
  const drain = `0;${leading}${Array.from({ length: 9 }, (_, i) => block(i)).join("\n\n")}\n`;
  const files = [distractor, "kept/a1.ts", "kept/a2.ts", "kept/a3.ts", target];
  for (const file of files) {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, file === target ? `${leading}${block(0)}\n` : drain);
  }
  const hybridConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts", "**/*.js"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { fusionStrategy: "weighted", hybridWeight: 0, minScore: 0.6 },
    debug: { enabled: true, logLevel: "debug", logSearch: true },
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map((text) => ({
      embedding: text.includes(query) ? [1, 0, 0, 0] : [0, 1, 0, 0],
    })) });
  });
  try {
    key = getIndexerCacheKey(root, host);
    server = createMcpServer(root, hybridConfig, host);
    const indexer = getIndexerForProject(root, host);
    await indexer.index();
    client = new Client({ name: "scoped-replay-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    for (const file of files) fs.unlinkSync(path.join(root, file));

    for (const [name, input] of [["codebase_search", { query }], ["find_similar", { code: query }]] as const) {
      if (scope === "excludeFile" && name === "codebase_search") continue;
      const rows = async (args: object) => {
        const response = await client!.callTool({ name, arguments: { ...input, ...args, limit: 80 } });
        const text = response.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        expect(response.isError, text).not.toBe(true);
        return [...text.matchAll(/export_statement[^\n]*[/\\]([^/\\:]+\.[jt]s):(\d+-\d+)\b/g)]
          .map(([, file, span]) => `${file}:${span}`).sort();
      };
      const expected = ["z.ts:20-31", "z.ts:29-33"];
      expect(await rows(filters), name).toEqual(expect.arrayContaining(expected));
      const exhaustedFiles = async (args: object) => {
        const before = indexer.getLogger().getLogs().length;
        expect(await rows({ ...args, chunkType: "function" }), name).toEqual(expected);
        return indexer.getLogger().getLogs().slice(before)
          .filter(({ message }) => message === "Legacy function replay budget exhausted")
          .map(({ data }) => data?.filePath);
      };
      expect(await exhaustedFiles({}), name).toContain(distractor);
      expect(await exhaustedFiles(filters), name).not.toContain(distractor);
    }
  } finally {
    fetch.mockRestore();
  }
});

it("filters both MCP retrieval tools to functions after reopening a hybrid index", async () => {
  const savedRoot = process.env.OCBI_566_FIXTURE;
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-function-filter-")));
  if (savedRoot) copyFrozenFixture(savedRoot, root);

  const sharedBody = Array.from({ length: 22 }, (_, i) =>
    `    console.log("split export fixture line ${i}: ${"x".repeat(90)}");`,
  ).join("\n");

  const latePythonFree = `${"\n".repeat(19)}class LeadingFreeControl:\n    description = "leading class fixture"\n`
    + 'def after_class_undecorated():\n    body = "undecorated free function behind a Python class"\n    value = body.strip()\n    return value\n';
  const files = {
    "ordinary.ts": 'function ordinary() { return "ordinary standalone fixture"; }\n',
    "exported.ts": 'export /* declaration */ async function exported() { return "exported standalone fixture"; }\n',
    "expression.ts": 'const expr = function namedExpression() { return "expression standalone fixture"; };\n',
    "ordinary.py": 'def python_function():\n    return "python definition standalone fixture"\n'
      + (savedRoot ? "" : "\ndef short_free():\n    pass\n"),
    "interface.ts": "export interface ExportedControl { handler: () => void; description: string; }\n",
    "class.ts": "abstract class ClassControl {\n  execute() { return 'method should not be classified as a free function'; }\n}\n",
    ...(!savedRoot && {
      "anonymous.ts": 'export default function () { return "anonymous function without an indexed symbol"; }\n',
      "anonymous-class.ts": 'export default class { field = "anonymous class without an indexed symbol"; }\n',
      "multipart.ts": `export default function () { return "truncated provider evidence ${"x".repeat(4200)}"; }\n`,
      "decorated.py": '@trace\ndef decorated():\n    return "decorated Python function definition"\n',
      "decorated-class.py": '@trace\nclass DecoratedControl:\n    field = "decorated Python class"\n',
      "methods/python-class.py": 'class PythonControl:\n    def python_method_only(self):\n        return "indexed symbol, not a free function"\n',
      "split-class.ts": `export default class {\n  static {\n${sharedBody}\n  }\n}\n`,
      "merged.ts": 'export function first() { return "first merged function"; }\nexport interface FollowingControl { description: string; }\n',
      "merged-reverse.ts": 'export interface PrecedingControl { description: string; }\nexport function last() { return "last merged function"; }\n',
      "merged-interface.ts": 'interface LeadingControl { description: string; handler: () => void; }\nexport function afterInterface() { return "merged behind an interface"; }\n',
      "plain-interface.ts": 'interface StandaloneControl { description: string; handler: () => void; }\n',
      "merged-lexical.ts": 'const leadingValue = "small lexical chunk that can retain its kind after merging";\nexport function afterValue() { return "merged behind a lexical declaration"; }\n',
      "merged-class.py": 'class LeadingPythonControl:\n    description = "leading class fixture"\n@trace\ndef after_class():\n    return "merged behind a Python class"\n',
      "merged-free.py": latePythonFree,
      "detached-free.py": latePythonFree.replace(/^\n/, "pass\n"),
      "node.gd": 'extends Node\n\nfunc _ready():\n    print("GDScript lifecycle method; the script itself is a class")\n',
      // The second export fragment and the nested expression both start at 10:0.
      "split.ts": `export function split() {\n${Array.from({ length: 22 }, (_, i) =>
        i === 7 ? "  const nested = (" :
          i === 8 ? 'function nestedExpression() { return "nested same-start expression"; });' :
            `  console.log("split export function fixture line ${i}: ${"x".repeat(90)}");`,
      ).join("\n")}\n}\n`,
    }),
  };
  const fixtureConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: {
      baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0,
      ...(!savedRoot && { maxTokens: 512 }),
    },
    include: ["**/*.ts", "**/*.py", "**/*.gd"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { minScore: 0, includeContext: true },
  });
  // Give the named expression a relevance signal even in the frozen index,
  // where it and its enclosing lexical declaration have identical vectors.
  const splitName = "split";
  const query = "retrieve implementation fixtures namedExpression";
  const methodQuery = "python_method_only";
  const code = "return fixture namedExpression";
  const nestedQuery = "nestedExpression";
  const multipartQuery = "truncated provider evidence";
  const queryInputs = [query, methodQuery, code, "short_free", ...(!savedRoot ? [nestedQuery, splitName, multipartQuery] : [])];
  let acceptingIndexWrites = !savedRoot;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    if (!acceptingIndexWrites) {
      expect(input).toHaveLength(1);
      expect(queryInputs).toContain(input[0]);
    }
    return Response.json({ data: input.map((text) => {
      if (text === nestedQuery) return { embedding: [0, 1, 0, 0] };
      if (text.includes("const expr = function namedExpression()")) return { embedding: [0.6, 0.8, 0, 0] };
      // The named expression and export continuation share a source prefix;
      // only the expression's embedding header identifies its own row.
      if (text.startsWith('TypeScript function "nestedExpression"\n')) return { embedding: [0, 1, 0, 0] };
      return { embedding: [1, 0, 0, 0] };
    }) });
  });

  try {
    key = getIndexerCacheKey(root, host);
    if (!savedRoot) {
      fs.mkdirSync(path.join(root, "methods"));
      for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(root, file), content);
      fs.mkdirSync(path.join(root, ".codebase-index"));
      fs.writeFileSync(path.join(root, ".codebase-index", "config.json"), JSON.stringify(fixtureConfig));
      const writer = createMcpServer(root, fixtureConfig, host);
      try {
        await getIndexerForProject(root, host).index();
      } finally {
        await writer.close();
        await indexerCache.get(key)?.close();
        indexerCache.delete(key);
      }
      // The exact row still exists on disk, but the omitted nonblank
      // prefix has changed and cannot be recovered from indexed row bytes.
      fs.writeFileSync(path.join(root, "detached-free.py"), latePythonFree.replace(/^\n/, "raise Exception\n"));
    }
    acceptingIndexWrites = false;
    server = createMcpServer(root, fixtureConfig, host);
    client = new Client({ name: "function-filter-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const tools = [
      ["codebase_search", { query }],
      ["find_similar", { code }],
    ] as const;
    for (const [name, input] of tools) {
      const retrieveText = async (filters: Record<string, string>, payload: object) => {
        const result = await client!.callTool({ name, arguments: { ...payload, limit: 30, ...filters } });
        const text = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        expect(result.isError, text).not.toBe(true);
        return text;
      };
      const retrieve = async (filters: Record<string, string> = {}, payload: object = input) => {
        const text = await retrieveText(filters, payload);
        return [...text.matchAll(/^\[\d+\] (\w+)(?: "[^"]+")? in .*[/\\]([^/\\:]+):\d+-\d+/gm)]
          .filter(([, , file]) => file !== "split.ts") // Its overlapping spans are asserted separately below.
          .map(([, kind, file]) => `${kind}:${file}`)
          .sort();
      };
      expect(await retrieve(), name).toEqual([
        "class_declaration:class.ts",
        "export_statement:exported.ts",
        "export_statement:interface.ts",
        "function:expression.ts",
        "function_declaration:ordinary.ts",
        "function_definition:ordinary.py",
        "method_definition:class.ts",
        ...(!savedRoot ? [
          "class_definition:detached-free.py",
          "class_definition:merged-class.py",
          "class_definition:merged-free.py",
          "class_definition:python-class.py",
          "decorated_definition:decorated-class.py",
          "decorated_definition:decorated.py",
          "export_statement:anonymous-class.ts",
          "export_statement:anonymous.ts",
          "export_statement:merged-reverse.ts",
          "export_statement:merged.ts",
          "export_statement:multipart.ts",
          "export_statement:split-class.ts",
          "export_statement:split-class.ts",
          "export_statement:split-class.ts",
          "function_definition:node.gd",
          "interface_declaration:merged-interface.ts",
          "interface_declaration:plain-interface.ts",
          "lexical_declaration:merged-lexical.ts",
        ] : []),
      ].sort());
      expect(await retrieve({ fileType: "py" }), name).toEqual([
        ...(!savedRoot ? [
          "class_definition:detached-free.py",
          "class_definition:merged-class.py",
          "class_definition:merged-free.py",
          "class_definition:python-class.py",
          "decorated_definition:decorated-class.py",
          "decorated_definition:decorated.py",
        ] : []),
        "function_definition:ordinary.py",
      ]);
      const invalid = await client.callTool({ name, arguments: { ...input, chunkType: "function_declaration" } });
      expect(invalid.isError, name).toBe(true);
      const expectedFunctions = [
        "export_statement:exported.ts",
        "function:expression.ts",
        "function_declaration:ordinary.ts",
        "function_definition:ordinary.py",
        ...(!savedRoot ? [
          "class_definition:merged-class.py",
          "class_definition:merged-free.py",
          "decorated_definition:decorated.py",
          "export_statement:anonymous.ts",
          "export_statement:merged-reverse.ts",
          "export_statement:merged.ts",
          "export_statement:multipart.ts",
          "interface_declaration:merged-interface.ts",
          "lexical_declaration:merged-lexical.ts",
        ] : []),
      ];
      const functionFilter = { chunkType: "function" };
      expect.soft(await retrieve(functionFilter), name).toEqual(expectedFunctions.sort());

      if (!savedRoot) {
        if (name === "codebase_search") {
          const method = { query: methodQuery };
          const inClassFixture = { directory: "methods" };
          expect(await retrieve(inClassFixture, method)).toContain("function_definition:python-class.py");
          expect(await retrieve({ ...inClassFixture, ...functionFilter }, method)).toEqual([]);
          const freeFunction = { query: "short_free" };
          const pythonFunctions = { fileType: "py" };
          const shortFreeFunction = /function_definition "short_free" in /;
          expect(await retrieveText(pythonFunctions, freeFunction)).toMatch(shortFreeFunction);
          expect.soft(await retrieveText({ ...pythonFunctions, ...functionFilter }, freeFunction)).toMatch(shortFreeFunction);
        }

        const splitClass = path.join(root, "split-class.ts");
        try {
          // Both declarations emit export_statement fragments with identical
          // interior bytes and line spans. Only the indexed header was a class.
          fs.writeFileSync(splitClass, `export default function () {\n  {\n${sharedBody}\n  }\n}\n`);
          expect.soft(await retrieve(functionFilter), `${name}: stale split class header`).toEqual(expectedFunctions);
        } finally {
          fs.writeFileSync(splitClass, files["split-class.ts"]!);
        }

        const split = path.join(root, "split.ts");
        const byExportName = name === "codebase_search" ? { query: splitName } : { code: splitName };
        const continuation = /export_statement "split" in .*[/\\]split\.ts:10-21\b/;
        expect(await retrieveText({}, byExportName), `${name}: indexed same-start continuation`).toMatch(continuation);
        const proved = await retrieveText(functionFilter, byExportName);
        expect.soft(proved, `${name}: proven same-start continuation`).toMatch(continuation);
        const byExpressionName = name === "codebase_search" ? { query: nestedQuery } : { code: nestedQuery };
        const expression = name === "find_similar"
          ? /function "nestedExpression" in .*[/\\]split\.ts:10-10 \(similarity: 100\.0%\)/
          : /function "nestedExpression" in .*[/\\]split\.ts:10-10\b/;
        expect.soft(await retrieveText({}, byExpressionName), `${name}: independently ranked without the filter`)
          .toMatch(expression);
        expect.soft(await retrieveText(functionFilter, byExpressionName), `${name}: independently ranked expression`)
          .toMatch(expression);
        try {
          // Keep the colliding continuation and nested expression unchanged,
          // but remove the function header from the current source.
          fs.writeFileSync(split, files["split.ts"]!
            .replace("export function split() {", "export default class { static {")
            .replace(/\n}\n$/, "\n}}\n"));
          const text = await retrieveText(functionFilter, byExportName);
          expect.soft(text, `${name}: stale same-start export header`).not.toMatch(/export_statement [^\n]*[/\\]split\.ts:/);
          expect.soft(await retrieveText(functionFilter, byExpressionName), `${name}: unaffected nested expression`)
            .toMatch(expression);
        } finally {
          fs.writeFileSync(split, files["split.ts"]!);
        }

        const mergedInterface = path.join(root, "merged-interface.ts");
        try {
          fs.writeFileSync(mergedInterface, files["merged-interface.ts"]!.replace("LeadingControl", "EditedControl"));
          expect.soft(await retrieve(functionFilter), `${name}: retained merged bytes`).toEqual(expectedFunctions);
        } finally {
          fs.writeFileSync(mergedInterface, files["merged-interface.ts"]!);
        }

        const mergedFree = path.join(root, "merged-free.py");
        try {
          fs.writeFileSync(mergedFree, files["merged-free.py"]!.replace("LeadingFreeControl", "EditedFreeControl"));
          expect.soft(await retrieve(functionFilter), `${name}: retained undecorated Python merge`).toEqual(expectedFunctions);
        } finally {
          fs.writeFileSync(mergedFree, files["merged-free.py"]!);
        }
      }

      const exported = path.join(root, "exported.ts");
      const exportedInterface = path.join(root, "interface.ts");
      const ordinary = path.join(root, "ordinary.ts");
      try {
        // The stale regular file does not veto verified indexed bytes, but a
        // live function cannot make an indexed interface eligible.
        fs.writeFileSync(exported, files["exported.ts"].replace("standalone", "replacement"));
        fs.writeFileSync(exportedInterface, files["exported.ts"]);
        expect.soft(await retrieve(functionFilter), `${name}: stale wrappers`).toEqual(expectedFunctions);

        fs.unlinkSync(exported);
        fs.unlinkSync(ordinary);
        expect.soft(await retrieve(functionFilter), `${name}: deleted wrapper backed by complete embedding text`).toEqual(expectedFunctions);
      } finally {
        fs.writeFileSync(exported, files["exported.ts"]);
        fs.writeFileSync(exportedInterface, files["interface.ts"]);
        fs.writeFileSync(ordinary, files["ordinary.ts"]);
      }
      if (!savedRoot && name === "codebase_search") {
        const multipart = path.join(root, "multipart.ts");
        const partialBodyControl = async () => {
          expect(await retrieveText({}, { query: multipartQuery })).toMatch(/export_statement[^\n]*[/\\]multipart\.ts:1-1\b/);
          expect(await retrieveText(functionFilter, { query: multipartQuery })).not.toContain("multipart.ts");
        };
        try {
          fs.writeFileSync(multipart, "export default class Replacement {}\n");
          await partialBodyControl();
          fs.unlinkSync(multipart);
          await partialBodyControl();
        } finally {
          fs.writeFileSync(multipart, files["multipart.ts"]!);
        }
      }
    }

    if (process.platform === "darwin" || process.platform === "linux") {
      for (const file of ["ordinary.ts", "exported.ts"]) {
        const source = path.join(root, file);
        fs.unlinkSync(source);
        execFileSync("mkfifo", [source]);
      }
      expect(await runFifoProbe("query", root, query, code)).toEqual([
        { name: "codebase_search", directUnavailable: true, wrapperPresent: false },
        { name: "find_similar", directUnavailable: true, wrapperPresent: false },
      ]);
    }
  } finally {
    fetch.mockRestore();
  }
});

it.each([
  {
    label: "different line ranges in an export", kind: "export_statement", span: "1-4",
    source: 'export function shared() {\n  const run = function shared() { return "private binding body"; };\n  return run();\n}\n',
  },
  {
    label: "distinct bindings on the same line", kind: "export_statement", span: "1-1", keepExpression: true,
    source: 'export function shared() { const run = function shared() { return "private binding body"; }; return run(); }\n',
  },
  {
    label: "inside an ordinary declaration", kind: "function_declaration", span: "1-4",
    source: 'function shared() {\n  const run = function shared() { return "private binding body"; };\n  return run();\n}\n',
  },
  {
    label: "an export and its own function expression", kind: "function", span: "1-1",
    source: 'export default (function shared() { return "private binding body"; });\n',
  },
])("deduplicates only actual collisions for $label in both retrieval tools", async ({ kind, span, keepExpression, source }) => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-function-binding-")));
  const fixtureConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { fusionStrategy: "weighted", hybridWeight: 0, rerankTopN: 1, minScore: 0.55, includeContext: false },
  });
  fs.writeFileSync(path.join(root, "bindings.ts"), source);
  fs.writeFileSync(path.join(root, "first.ts"), "function firstNeighbor() { return 'first unrelated match'; }\n");
  fs.writeFileSync(path.join(root, "second.ts"), "function secondNeighbor() { return 'second unrelated match'; }\n");
  if (kind === "function") {
    const parsed = parseFile("bindings.ts", source);
    expect(parsed.map(({ chunkType }) => chunkType)).toEqual(["export_statement", "function"]);
  }
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ data: input.map((text) => ({
      embedding: text.includes("firstNeighbor") ? [0.96, 0.28, 0, 0]
        : text.includes("secondNeighbor") ? [0.6, 0.8, 0, 0]
        : text.includes("private binding body") && !text.includes("return run();")
          ? (kind === "function" && text.includes("export default") ? [0.8, 0.6, 0, 0]
            : kind === "function" ? [1, 0, 0, 0] : [0.8, 0.6, 0, 0])
          : [1, 0, 0, 0],
    })) });
  });
  try {
    key = getIndexerCacheKey(root, host);
    server = createMcpServer(root, fixtureConfig, host);
    await getIndexerForProject(root, host).index();
    client = new Client({ name: "function-binding-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    for (const [name, input] of [
      ["codebase_search", { query: "compare independent behavior" }],
      ["find_similar", { code: "compare independent behavior" }],
    ] as const) {
      const retrieve = async (chunkType?: "function", limit = 10) => {
        const result = await client!.callTool({ name, arguments: { ...input, chunkType, limit } });
        const text = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        expect(result.isError, text).not.toBe(true);
        return [...text.matchAll(/^\[\d+\] (\w+) "(\w+)" in .*[/\\](?:bindings|first|second)\.ts:(\d+-\d+)\b[^\n]*\((?:score|similarity): ([\d.%]+)\)/gm)]
          .map(([, kind, symbol, span, score]) => ({ kind, symbol, span, score }));
      };
      const baseline = await retrieve();
      expect(baseline, name).toEqual([
        { kind, symbol: "shared", span, score: name === "codebase_search" ? "1.00" : "100.0%" },
        { kind: "function_declaration", symbol: "firstNeighbor", span: "1-1", score: name === "codebase_search" ? "0.96" : "96.0%" },
        { kind: "function_declaration", symbol: "secondNeighbor", span: "1-1", score: name === "codebase_search" ? "0.60" : "60.0%" },
      ]);
      const expected = keepExpression ? [
        ...baseline,
        { kind: "function", symbol: "shared", span, score: name === "codebase_search" ? "0.80" : "80.0%" },
      ] : baseline;
      expect.soft(await retrieve("function"), name).toEqual(expected);
      for (const limit of [1, 2, 3]) {
        expect.soft(await retrieve("function", limit), `${name}: full limit ${limit}`)
          .toEqual(await retrieve(undefined, limit));
      }
      if (keepExpression) {
        for (const [limit, fullRows] of [[1.5, 1], [3.5, 3]] as const) {
          expect.soft(await retrieve(undefined, limit), `${name}: baseline fractional limit ${limit}`)
            .toEqual(baseline.slice(0, fullRows));
          expect.soft(await retrieve("function", limit), `${name}: full fractional limit ${limit}`)
            .toEqual(baseline.slice(0, fullRows));
        }
        for (const limit of [4, 4.5]) {
          expect.soft(await retrieve("function", limit), `${name}: spare slot at limit ${limit}`)
            .toEqual(expected);
        }

        const bindings = path.join(root, "bindings.ts");
        fs.unlinkSync(bindings);
        try {
          expect.soft(await retrieve("function"), `${name}: verified retained export and nested expression`)
            .toEqual(expected);
        } finally {
          fs.writeFileSync(bindings, source);
        }
        try {
          fs.truncateSync(bindings, 8 * 1024 * 1024 + 1);
          expect.soft(await retrieve("function"), `${name}: oversized live source uses retained proof`)
            .toEqual(expected);
        } finally {
          fs.writeFileSync(bindings, source);
        }
      }
    }
  } finally {
    fetch.mockRestore();
  }
});

it("recognizes an indexed split export with a dropped opening window only from original syntax", async () => {
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-dropped-opener-")));
  const file = path.join(root, "dropped.ts");
  const query = "dropped opener evidence";
  const body = Array.from({ length: 10 }, (_, line) =>
    `  console.log("${query} ${line} ${"x".repeat(220)}");`).join("\n");
  const source = `export function f() {\n${"\n".repeat(11)}${body}\n}\n`;
  fs.writeFileSync(file, source);
  const fixtureConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { fusionStrategy: "weighted", hybridWeight: 0, minScore: 0.6, includeContext: false },
  });
  let writing = true;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    if (!writing) expect(input).toEqual([query]);
    return Response.json({ data: input.map(() => ({ embedding: [1, 0, 0, 0] })) });
  });
  try {
    key = getIndexerCacheKey(root, host);
    server = createMcpServer(root, fixtureConfig, host);
    await getIndexerForProject(root, host).index();
    writing = false;
    client = new Client({ name: "dropped-opener-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const continuation = /export_statement "f" in .*[/\\]dropped\.ts:10-21\b/;
    const opening = /export_statement "f" in .*[/\\]dropped\.ts:1-12\b/;
    for (const [name, input] of [
      ["codebase_search", { query }], ["find_similar", { code: query }],
    ] as const) {
      const retrieve = async (chunkType?: "function") => {
        const result = await client!.callTool({ name, arguments: { ...input, chunkType, limit: 10 } });
        const text = result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
        expect(result.isError, text).not.toBe(true);
        return text;
      };
      fs.writeFileSync(file, source);
      const unfiltered = await retrieve();
      expect(unfiltered, name).toMatch(continuation);
      expect(unfiltered, name).not.toMatch(opening);
      expect.soft(await retrieve("function"), name).toMatch(continuation);
      fs.truncateSync(file, 8 * 1024 * 1024 + 1);
      expect(await retrieve(), `${name}: oversized live source still has indexed row`).toMatch(continuation);
      expect.soft(await retrieve("function"), `${name}: oversized source cannot authenticate the missing opener`)
        .not.toMatch(continuation);
      fs.writeFileSync(file, source.replace("export function f() {", "export class f { static {").replace(/\n}\n$/, "\n}}\n"));
      expect(await retrieve(), `${name}: changed source still has indexed row`).toMatch(continuation);
      expect.soft(await retrieve("function"), `${name}: changed opener`).not.toMatch(continuation);
      fs.writeFileSync(file, source.replace("export function f() {", "export function f(x) {"));
      expect.soft(await retrieve("function"), `${name}: unauthenticated function opener`).not.toMatch(continuation);
      fs.unlinkSync(file);
      expect(await retrieve(), `${name}: missing source still has indexed row`).toMatch(continuation);
      expect.soft(await retrieve("function"), `${name}: missing opener`).not.toMatch(continuation);
    }
  } finally {
    fetch.mockRestore();
  }
});
