import { realpathSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { HostMode } from "../config/host.js";
import type { executeIndexStatus } from "../tools/execute-common.js";

import { parseHostMode } from "../config/host.js";
import { loadConfigFile } from "../config/merger.js";
import { parseConfig } from "../config/schema.js";
import { resolveDefaultProjectRoot } from "../git/index.js";
import { IsolatedClient } from "../isolated/client.js";
import { formatIndexResult, indexResultSchema, statusResultSchema } from "../isolated/protocol.js";
import type { WorkspaceStatusResult } from "../tools/workspace-status.js";
import type { handleIndexCommand } from "./mcp/cli.js";
import { redactSensitiveText } from "../utils/redact.js";
import { runHistoryCli } from "./history-cli.js";

type TextSink = (text: string) => void;
type Result = { text: string; isError?: boolean };
type GraphDirection = "callers" | "callees";

export interface CbiDeps {
  runIndex?: typeof handleIndexCommand;
  runStatus?: typeof executeIndexStatus;
  runDefinition?: (projectRoot: string | undefined, host: HostMode, query: string) => Promise<Result>;
  runSearch?: (projectRoot: string | undefined, host: HostMode, query: string, limit: number) => Promise<Result>;
  runCallGraph?: (
    projectRoot: string | undefined,
    host: HostMode,
    symbol: string,
    direction: GraphDirection,
    filePath?: string,
  ) => Promise<Result>;
  runWorkspaceStatus?: (repoSpecs: string[], cwd: string, host: HostMode) => Promise<WorkspaceStatusResult>;
  initializeRuntimeForConfig?: (projectRoot: string, config: ReturnType<typeof parseConfig>, host: HostMode) => void;
  readConfigFile?: (filePath: string) => unknown;
  printStdout?: TextSink;
  printStderr?: TextSink;
}

export interface CbiCommandArgs {
  project: string;
  host: HostMode;
  config?: string;
  limit: number;
  filePath?: string;
  positionals: string[];
  checkFreshness: boolean;
  workingTree: boolean;
  json: boolean;
}

function printUsage(output: TextSink): void {
  output(`Usage: ocbi <command> [options]

Commands:
  status [--check-freshness] [--json] Show stored status; optionally check source freshness
  impact --working-tree [--json]  Inspect current indexed working-tree file impact
  index [options]                 Create or refresh the index
  search <query> [--limit <n>]    Full-content semantic search
  definition <symbol>             Find authoritative definitions
  graph <callers|callees> <symbol> Inspect direct call-graph edges
  workspace status --repo NAME=PATH [--repo NAME=PATH ...] [--host <mode>] [--json]
                                  Show bounded multi-repository readiness
  history <sync|search|status|clear> Local-only opt-in GitHub issue/PR evidence

Isolated Linux x64 (status, index, search only):
  --isolated-socket <absolute path> --isolated-project <absolute path>
  Run from the exact approved project root. Only status supports --json.

Global options:
  --project <path>  Project root, default: containing Git checkout or current directory
  --host <mode>     opencode, codex, claude, pi (alias: omp), or jcode
  --config <path>   Explicit JSON config path
  --help            Show this message
`);
}

function printCommandUsage(output: TextSink, command: string): void {
  const usage: Record<string, string> = {
    status: "Usage: ocbi status [--check-freshness] [--json] [--project <path>] [--host <mode>] [--config <path>]",
    impact: "Usage: ocbi impact --working-tree [--json] [--project <path>] [--host <mode>] [--config <path>]",
    index: "Usage: ocbi index [--project <path>] [--host <mode>] [--config <path>] [--force] [--estimate-only] [--dry-run] [--verbose]",
    search: "Usage: ocbi search <query> [--limit <n>] [--project <path>] [--host <mode>] [--config <path>]",
    definition: "Usage: ocbi definition <symbol> [--project <path>] [--host <mode>] [--config <path>]",
    graph: "Usage: ocbi graph <callers|callees> <symbol> [--file <path>] [--project <path>] [--host <mode>] [--config <path>]",
    workspace: "Usage: ocbi workspace status --repo NAME=PATH [--repo NAME=PATH ...] [--host <mode>] [--json]",
  };
  output(usage[command] ?? "Usage: ocbi <command> [options]");
}

function optionValue(args: string[], index: number, name: string): { value: string; consumed: number } {
  const arg = args[index];
  const equalsPrefix = `--${name}=`;
  if (arg.startsWith(equalsPrefix)) return { value: arg.slice(equalsPrefix.length), consumed: 0 };
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`--${name} requires a value.`);
  return { value, consumed: 1 };
}

export function parseCbiCommandArgs(command: string, args: string[], cwd: string): CbiCommandArgs {
  let project: string | undefined;
  let host: HostMode = "opencode";
  let config: string | undefined;
  let limit = 5;
  let filePath: string | undefined;
  let checkFreshness = false;
  let workingTree = false;
  let json = false;
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") throw new Error("help-requested");
    if (command === "status" && arg === "--check-freshness") {
      checkFreshness = true;
      continue;
    }
    if ((command === "status" || command === "impact") && arg === "--json") {
      json = true;
      continue;
    }
    if (command === "impact" && arg === "--working-tree") {
      workingTree = true;
      continue;
    }

    if (arg === "--project" || arg.startsWith("--project=")) {
      const parsed = optionValue(args, index, "project");
      project = path.resolve(cwd, parsed.value);
      index += parsed.consumed;
      continue;
    }
    if (arg === "--host" || arg.startsWith("--host=")) {
      const parsed = optionValue(args, index, "host");
      host = parseHostMode(parsed.value);
      index += parsed.consumed;
      continue;
    }
    if (arg === "--config" || arg.startsWith("--config=")) {
      const parsed = optionValue(args, index, "config");
      config = path.resolve(cwd, parsed.value);
      index += parsed.consumed;
      continue;
    }
    if (command === "search" && (arg === "--limit" || arg.startsWith("--limit="))) {
      const parsed = optionValue(args, index, "limit");
      limit = Number(parsed.value);
      if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer.");
      index += parsed.consumed;
      continue;
    }
    if (command === "graph" && (arg === "--file" || arg.startsWith("--file="))) {
      const parsed = optionValue(args, index, "file");
      filePath = path.resolve(cwd, parsed.value);
      index += parsed.consumed;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`Unknown option: ${arg}`);
    positionals.push(arg);
  }

  return { project: project ?? resolveDefaultProjectRoot(cwd), host, config, limit, filePath, positionals, checkFreshness, workingTree, json };
}

async function initializeFromConfig(args: CbiCommandArgs, deps: CbiDeps): Promise<void> {
  if (!args.config) return;
  const rawConfig = (deps.readConfigFile ?? loadConfigFile)(args.config);
  if (rawConfig === null) throw new Error(`Config file not found: ${args.config}`);
  // Native code runtime is only loaded for an explicit code command, never history/status/clear.
  const { initializeTools } = await import("../tools/operation-runtime.js");
  (deps.initializeRuntimeForConfig ?? initializeTools)(args.project, parseConfig(rawConfig), args.host);
}

const defaultSearch = async (projectRoot: string | undefined, host: HostMode, query: string, limit: number): Promise<Result> => {
  // Search is a code-only execution boundary; history never imports the code runtime.
  const { searchCodebase } = await import("../tools/operations.js");
  const { formatSearchResults } = await import("../tools/utils.js");
  const results = await searchCodebase(projectRoot, host, query, { limit });
  return results.length === 0
    ? { text: "No matching code found. Try a different query or run `ocbi index` first." }
    : { text: `Found ${results.length} results for "${query}":\n\n${formatSearchResults(results, "score")}` };
};

function requirePositionals(args: CbiCommandArgs, command: string, count: number): string[] {
  if (args.positionals.length !== count) {
    let expected = "a direction and a symbol";
    if (count === 0) expected = "no positional arguments";
    else if (count === 1) expected = "exactly one argument";
    throw new Error(`${command} requires ${expected}.`);
  }
  return args.positionals;
}

function isIsolatedSelector(arg: string): boolean {
  const flag = arg.split("=", 1)[0];
  return flag === "--isolated-socket" || flag === "--isolated-project";
}

async function runIsolatedCommand(command: string | undefined, args: string[], stdout: TextSink): Promise<void> {
  if (command !== "status" && command !== "index" && command !== "search") {
    throw new Error("Isolated mode supports only status, index, and search.");
  }

  let socket: string | undefined;
  let project: string | undefined;
  let query: string | undefined;
  let limit = 5;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const flag = arg.split("=", 1)[0];
    if (flag === "--isolated-socket" || flag === "--isolated-project") {
      if ((flag === "--isolated-socket" ? socket : project) !== undefined) {
        throw new Error(`${flag} must be specified only once.`);
      }
      const { value, consumed } = optionValue(args, index, flag.slice(2));
      if (flag === "--isolated-socket") socket = value;
      else project = value;
      index += consumed;
    } else if (command === "status" && arg === "--json") {
      json = true;
    } else if (command === "search" && flag === "--limit") {
      const parsed = optionValue(args, index, "limit");
      limit = Number(parsed.value);
      if (!Number.isInteger(limit) || limit < 1 || limit > 12) throw new Error("--limit must be an integer from 1 to 12 in isolated mode.");
      index += parsed.consumed;
    } else if (command === "search" && !arg.startsWith("-") && query === undefined) {
      query = arg;
    } else {
      throw new Error(`Unsupported isolated ${command} argument: ${arg}`);
    }
  }

  if (!socket || !project) throw new Error("Isolated mode requires both --isolated-socket and --isolated-project.");
  if (command === "search" && (!query || query.length > 2048)) {
    throw new Error("Isolated search requires one non-empty query of at most 2048 characters.");
  }

  const client = new IsolatedClient(socket, project);
  const signal = new AbortController().signal;
  const count = z.number().int().nonnegative();
  switch (command) {
    case "status": {
      const result = await client.call("index_status", {}, signal);
      const status = statusResultSchema.safeParse(result);
      if (!status.success) throw new Error("Isolated service returned an invalid status response.");
      const { state, indexedChunks, branch } = status.data;
      stdout(json ? JSON.stringify(status.data, null, 2) : [
        "Source freshness: not checked",
        `Current branch: ${branch}`,
        `Active branch catalog state: ${state}`,
        `Active branch catalog chunks: ${indexedChunks.toLocaleString()}`,
      ].join("\n"));
      return;
    }
    case "index": {
      const result = await client.call("index_codebase", {}, signal);
      const stats = indexResultSchema.safeParse(result);
      if (!stats.success) throw new Error("Isolated indexing outcome is unknown: invalid service response. Check catalog status before deciding whether to index again.");
      const summary = formatIndexResult(stats.data);
      if (stats.data.outcome === "incomplete") throw new Error(summary);
      stdout(summary);
      return;
    }
    case "search": {
      const result = await client.call("codebase_search", { query, limit }, signal);
      const hits = z.array(z.object({
        filePath: z.string(), startLine: count, endLine: count, score: z.number(), content: z.string(), name: z.string().optional(),
      })).safeParse(result.results);
      if (!hits.success) throw new Error("Isolated service returned an invalid search response.");
      if (hits.data.length === 0) {
        stdout("No matching code found. Try a different query or run `ocbi index` with the same isolated selectors.");
        return;
      }
      const formatted = hits.data.map(({ name, filePath, startLine, endLine, score, content }, index) =>
        `[${index + 1}] ${name ? `"${name}" in ` : ""}${filePath}:${startLine}-${endLine} (score: ${score.toFixed(2)})\n\`\`\`\n${content}\n\`\`\``);
      stdout(`Found ${hits.data.length} results for "${query}":\n\n${formatted.join("\n\n")}`);
    }
  }
}

export async function runCbiCli(argv: string[], cwd: string, deps: CbiDeps = {}): Promise<number> {
  const stdout = deps.printStdout ?? ((text) => console.log(text));
  const stderr = deps.printStderr ?? ((text) => console.error(redactSensitiveText(text)));
  const command = argv[2];
  if (argv.slice(2).some(isIsolatedSelector)) {
    try {
      await runIsolatedCommand(command, argv.slice(3), stdout);
      return 0;
    } catch (error) {
      stderr(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command === "history") return runHistoryCli(argv.slice(3), cwd, { printStdout: stdout, printStderr: stderr });

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printUsage(stdout);
    return 0;
  }

  if (!["status", "impact", "index", "search", "definition", "graph", "workspace"].includes(command)) {
    stderr(`Unknown command: ${command}`);
    printUsage(stderr);
    return 1;
  }

  try {
    // Keep the public CLI facade native-free until a code command actually executes.
    const { executeCallGraph, executeImplementationLookup, executeIndexStatus } = await import("../tools/execute-common.js");
    const { formatWorkspaceStatus, getWorkspaceStatus, parseWorkspaceRepoSpecs } = await import("../tools/workspace-status.js");
    const { handleIndexCommand } = await import("./mcp/cli.js");
    if (command === "workspace") {
      const args = argv.slice(3);
      if (args[0] !== "status") throw new Error("workspace requires the status subcommand.");
      let host: HostMode = "opencode";
      let json = false;
      const repoSpecs: string[] = [];
      for (let index = 1; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === "--help" || arg === "-h") throw new Error("help-requested");
        if (arg === "--json") {
          json = true;
          continue;
        }
        if (arg === "--host" || arg.startsWith("--host=")) {
          const parsed = optionValue(args, index, "host");
          host = parseHostMode(parsed.value);
          index += parsed.consumed;
          continue;
        }
        if (arg === "--repo" || arg.startsWith("--repo=")) {
          const parsed = optionValue(args, index, "repo");
          repoSpecs.push(parsed.value);
          index += parsed.consumed;
          continue;
        }
        throw new Error(arg.startsWith("--") ? `Unknown option: ${arg}` : `Unexpected argument: ${arg}`);
      }
      const result = await (deps.runWorkspaceStatus ?? (async (specs, root, hostMode) =>
        getWorkspaceStatus(parseWorkspaceRepoSpecs(specs, root), hostMode)))(repoSpecs, cwd, host);
      stdout(json ? JSON.stringify(result, null, 2) : formatWorkspaceStatus(result));
      return result.ready ? 0 : 1;
    }

    if (command === "index") {
      if (argv.slice(3).some((arg) => arg === "--help" || arg === "-h")) {
        printCommandUsage(stdout, command);
        return 0;
      }
      return await (deps.runIndex ?? handleIndexCommand)(argv.slice(3), cwd, {
        printStdout: stdout,
        printStderr: stderr,
      });
    }

    const args = parseCbiCommandArgs(command, argv.slice(3), cwd);
    if (command === "impact") {
      requirePositionals(args, command, 0);
      if (!args.workingTree) throw new Error("impact requires --working-tree.");
    }
    await initializeFromConfig(args, deps);

    if (command === "status") {
      requirePositionals(args, command, 0);
      const result = await (deps.runStatus ?? executeIndexStatus)(args.project, args.host, { checkFreshness: args.checkFreshness });
      if (result.isError) { stderr(result.text); return 1; }
      if (args.json && result.details === undefined) throw new Error("Status did not return structured details.");
      stdout(args.json ? JSON.stringify(result.details, null, 2) : result.text);
      return 0;
    }
    if (command === "impact") {
      // Static imports would load the native code runtime for help/history-only CLI use.
      const { getPrImpact } = await import("../tools/operations.js");
      const { formatPrImpact } = await import("../tools/format-pr-impact.js");
      const result = await getPrImpact(args.project, args.host, { workingTree: true });
      stdout(args.json ? JSON.stringify(result, null, 2) : formatPrImpact(result));
      return 0;
    }
    if (command === "search") {
      const [query] = requirePositionals(args, command, 1);
      const result = await (deps.runSearch ?? defaultSearch)(args.project, args.host, query, args.limit);
      if (result.isError) { stderr(result.text); return 1; }
      stdout(result.text);
      return 0;
    }
    if (command === "definition") {
      const [query] = requirePositionals(args, command, 1);
      const result = await (deps.runDefinition ?? ((root, hostMode, symbol) =>
        executeImplementationLookup(root, hostMode, { query: symbol, limit: 5 })))(args.project, args.host, query);
      if (result.isError) { stderr(result.text); return 1; }
      stdout(result.text);
      return 0;
    }

    const [direction, symbol] = requirePositionals(args, command, 2);
    if (direction !== "callers" && direction !== "callees") throw new Error("graph direction must be callers or callees.");
    const result = await (deps.runCallGraph ?? ((root, hostMode, name, graphDirection, file) =>
      executeCallGraph(root, hostMode, { name, direction: graphDirection, filePath: file })))(args.project, args.host, symbol, direction, args.filePath);
    if (result.isError) { stderr(result.text); return 1; }
    stdout(result.text);
    return 0;
  } catch (error) {
    if (error instanceof Error && error.message === "help-requested") {
      printCommandUsage(stderr, command);
      return 0;
    }
    stderr(error instanceof Error ? error.message : String(error));
    printCommandUsage(stderr, command);
    return 1;
  }
}

export function isCbiEntrypoint(moduleUrl: string, argvPath: string | undefined): boolean {
  return argvPath !== undefined && realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvPath);
}
