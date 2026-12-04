import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IndexerCacheKey } from "../src/tools/operation-runtime.js";
import { execFileSync } from "node:child_process";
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

it("filters both MCP retrieval tools to functions after reopening a hybrid index", async () => {
  const savedRoot = process.env.OCBI_566_FIXTURE;
  const root = fs.realpathSync(rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-mcp-function-filter-")));
  if (savedRoot) copyFrozenFixture(savedRoot, root);

  const sharedBody = Array.from({ length: 22 }, (_, i) =>
    `    console.log("split export fixture line ${i}: ${"x".repeat(90)}");`,
  ).join("\n");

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
      "node.gd": 'extends Node\n\nfunc _ready():\n    print("GDScript lifecycle method; the script itself is a class")\n',
      "split.ts": `export function split() {\n${Array.from({ length: 22 }, (_, i) =>
        `  console.log("split export function fixture line ${i}: ${"x".repeat(90)}");`,
      ).join("\n")}\n}\n`,
    }),
  };
  const fixtureConfig = parseConfig({
    embeddingProvider: "custom",
    customProvider: { baseUrl: "https://embeddings.test/v1", model: "fixture", dimensions: 4, requestIntervalMs: 0 },
    include: ["**/*.ts", "**/*.py", "**/*.gd"],
    indexing: { autoIndex: false, watchFiles: false, requireProjectMarker: false },
    search: { minScore: 0 },
  });
  // Give the named expression a relevance signal even in the frozen index,
  // where it and its enclosing lexical declaration have identical vectors.
  const query = "retrieve implementation fixtures namedExpression";
  const methodQuery = "python_method_only";
  const code = "return fixture namedExpression";
  const assignmentCode = "compare assignment shape";
  const queryInputs = [query, methodQuery, code, "short_free", ...(!savedRoot ? [assignmentCode] : [])];
  let acceptingIndexWrites = !savedRoot;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    if (!acceptingIndexWrites) {
      expect(input).toHaveLength(1);
      expect(queryInputs).toContain(input[0]);
    }
    return Response.json({ data: input.map((text) => {
      if (text === assignmentCode) return { embedding: [0, 1, 0, 0] };
      if (text.includes("const expr = function namedExpression()")) return { embedding: [0.6, 0.8, 0, 0] };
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
          "class_definition:merged-class.py",
          "class_definition:python-class.py",
          "decorated_definition:decorated-class.py",
          "decorated_definition:decorated.py",
          "export_statement:anonymous-class.ts",
          "export_statement:anonymous.ts",
          "export_statement:merged-reverse.ts",
          "export_statement:merged.ts",
          "export_statement:split-class.ts",
          "export_statement:split-class.ts",
          "export_statement:split-class.ts",
          "export_statement:split.ts",
          "export_statement:split.ts",
          "export_statement:split.ts",
          "function_definition:node.gd",
          "interface_declaration:merged-interface.ts",
          "interface_declaration:plain-interface.ts",
          "lexical_declaration:merged-lexical.ts",
        ] : []),
      ].sort());
      expect(await retrieve({ fileType: "py" }), name).toEqual([
        ...(!savedRoot ? [
          "class_definition:merged-class.py",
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
          "decorated_definition:decorated.py",
          "export_statement:anonymous.ts",
          "export_statement:merged-reverse.ts",
          "export_statement:merged.ts",
          "export_statement:split.ts",
          "export_statement:split.ts",
          "export_statement:split.ts",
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
        } else {
          // Prefer the lexical container on purpose; filtering must expose the
          // same-span named expression without changing either raw kind.
          const assignment = { code: assignmentCode };
          const unfiltered = await retrieve({}, assignment);
          const filtered = await retrieve(functionFilter, assignment);
          expect(unfiltered.filter((hit) => hit.endsWith(":expression.ts"))).toEqual(["lexical_declaration:expression.ts"]);
          expect(filtered.filter((hit) => hit.endsWith(":expression.ts"))).toEqual(["function:expression.ts"]);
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

        const mergedInterface = path.join(root, "merged-interface.ts");
        try {
          fs.writeFileSync(mergedInterface, files["merged-interface.ts"]!.replace("LeadingControl", "EditedControl"));
          expect.soft(await retrieve(functionFilter), `${name}: stale merged bytes`).toEqual(
            expectedFunctions.filter((hit) => hit !== "interface_declaration:merged-interface.ts"),
          );
        } finally {
          fs.writeFileSync(mergedInterface, files["merged-interface.ts"]!);
        }
      }

      const exported = path.join(root, "exported.ts");
      const exportedInterface = path.join(root, "interface.ts");
      const ordinary = path.join(root, "ordinary.ts");
      const withoutExported = expectedFunctions.filter((hit) => hit !== "export_statement:exported.ts");
      try {
        // Same line and kind, different bytes. Neither replacement is indexed.
        fs.writeFileSync(exported, files["exported.ts"].replace("standalone", "replacement"));
        fs.writeFileSync(exportedInterface, files["exported.ts"]);
        expect.soft(await retrieve(functionFilter), `${name}: stale wrappers`).toEqual(withoutExported);

        fs.unlinkSync(exported);
        fs.unlinkSync(ordinary);
        expect.soft(await retrieve(functionFilter), `${name}: missing wrapper and direct declaration`).toEqual(withoutExported);
      } finally {
        fs.writeFileSync(exported, files["exported.ts"]);
        fs.writeFileSync(exportedInterface, files["interface.ts"]);
        fs.writeFileSync(ordinary, files["ordinary.ts"]);
      }

      if (!savedRoot && (process.platform === "darwin" || process.platform === "linux")) {
        fs.unlinkSync(exported);
        try {
          execFileSync("mkfifo", [exported]);
          // Keep the FIFO open in both directions so even a regressed blocking
          // read can finish when the deadline closes the last writer.
          // Use a real deadline only to release the kernel read on regression.
          const keeper = fs.openSync(exported, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
          let waitedForWriter = false;
          const release = setTimeout(() => {
            waitedForWriter = true;
            fs.closeSync(keeper);
          }, 1_000);
          try {
            expect.soft(await retrieve(functionFilter), `${name}: non-regular source`).toEqual(withoutExported);
            expect.soft(waitedForWriter, `${name}: must not wait for FIFO EOF`).toBe(false);
          } finally {
            clearTimeout(release);
            if (!waitedForWriter) fs.closeSync(keeper);
          }
        } finally {
          if (fs.existsSync(exported)) fs.unlinkSync(exported);
          fs.writeFileSync(exported, files["exported.ts"]);
        }
      }
    }
  } finally {
    fetch.mockRestore();
  }
});
