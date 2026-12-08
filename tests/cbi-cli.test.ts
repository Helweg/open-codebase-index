import { describe, expect, it, vi } from "vitest";

import { parseCbiCommandArgs, runCbiCli } from "../src/adapters/cbi.js";

describe("ocbi CLI (with cbi compatibility alias)", () => {
  it.each(["ocbi", "cbi"])("prints primary help through the %s alias", async (binary) => {
    for (const command of [undefined, "status", "impact", "index", "search", "definition", "graph", "workspace"]) {
      const output: string[] = [];
      const args = command === "workspace" ? ["workspace", "status"] : command ? [command] : [];
      const exitCode = await runCbiCli(["node", binary, ...args, "--help"], "/tmp", {
        printStdout: (text) => output.push(text),
        printStderr: (text) => output.push(text),
      });
      expect(exitCode).toBe(0);
      expect(output.join("\n")).toContain(`Usage: ocbi ${command ?? "<command>"}`);
      expect(output.join("\n")).not.toContain("Usage: cbi");
    }
  });

  it("parses search options without treating option values as positional arguments", () => {
    expect(parseCbiCommandArgs("search", ["retry logic", "--limit", "3", "--project", "repo", "--host", "jcode"], "/tmp"))
      .toMatchObject({ positionals: ["retry logic"], limit: 3, project: "/tmp/repo", host: "jcode" });
  });

  it.each([
    ["status", "--isolated-socket=/run/ocbi/index.sock", /requires both/],
    ["status", "--isolated-project=/repo", /requires both/],
    ["status", "--check-freshness", /Unsupported isolated status argument: --check-freshness/],
    ["status", "--project=/other", /Unsupported isolated status argument: --project/],
    ["status", "--config=/local.json", /Unsupported isolated status argument: --config/],
    ["status", "--host=codex", /Unsupported isolated status argument: --host/],
    ["index", "--force", /Unsupported isolated index argument: --force/],
    ["index", "--dry-run", /Unsupported isolated index argument: --dry-run/],
    ["search", "--limit=13", /--limit must be an integer from 1 to 12/],
    ["search", "--json", /Unsupported isolated search argument: --json/],
    ["history", "status", /Isolated mode supports only/],
    ["workspace", "status", /Isolated mode supports only/],
  ] as const)("fails closed for %s %s with isolated routing", async (command, arg, error) => {
    const binding = arg.startsWith("--isolated-")
      ? []
      : ["--isolated-project=/repo", "--isolated-socket=/run/ocbi/index.sock"];
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(await runCbiCli(["node", "ocbi", command, arg, ...binding], "/repo", {
      printStdout: (text) => stdout.push(text),
      printStderr: (text) => stderr.push(text),
    })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toMatch(error);
  });

  it.each([
    ["search", "signalGate", "--check-freshness"],
    ["search", "signalGate", "--json"],
    ["definition", "signalGate", "--check-freshness"],
    ["definition", "signalGate", "--json"],
    ["graph", "callers", "signalGate", "--check-freshness"],
    ["graph", "callers", "signalGate", "--json"],
    ["index", "--check-freshness"],
    ["index", "--json"],
    ["workspace", "status", "--repo", "fixture=/tmp", "--check-freshness"],
  ])("rejects status-only flags on %s", async (...args) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(await runCbiCli(["node", "ocbi", ...args], "/tmp", {
      printStdout: (text) => stdout.push(text),
      printStderr: (text) => stderr.push(text),
    })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toMatch(/Unknown (?:index )?option/);
  });

  it.each([
    ["impact"],
    ["impact", "--json"],
    ["impact", "--working-tree", "extra"],
    ["impact", "--working-tree", "--pr", "1"],
    ["impact", "--working-tree", "--branch", "main"],
    ["impact", "--working-tree", "--check-conflicts"],
    ["impact", "--working-tree", "--check-freshness"],
    ["status", "--working-tree"],
    ["search", "signalGate", "--working-tree"],
  ])("rejects unsupported impact CLI invocations: %s", async (...args) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(await runCbiCli(["node", "ocbi", ...args], "/tmp", {
      printStdout: (text) => stdout.push(text),
      printStderr: (text) => stderr.push(text),
    })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toMatch(/requires --working-tree|requires no positional arguments|Unknown option/);
  });

  it("dispatches search, definition, and graph commands with parsed inputs", async () => {
    const calls: string[] = [];
    const deps = {
      runSearch: async (_root: string | undefined, _host: string, query: string, limit: number) => {
        calls.push(`search:${query}:${limit}`);
        return { text: "search result" };
      },
      runDefinition: async (_root: string | undefined, _host: string, query: string) => {
        calls.push(`definition:${query}`);
        return { text: "definition result" };
      },
      runCallGraph: async (_root: string | undefined, _host: string, symbol: string, direction: "callers" | "callees", filePath?: string) => {
        calls.push(`graph:${direction}:${symbol}:${filePath}`);
        return { text: "graph result" };
      },
      printStdout: () => undefined,
      printStderr: () => undefined,
    };

    await runCbiCli(["node", "cbi", "search", "retry", "--limit=2"], "/tmp", deps);
    await runCbiCli(["node", "cbi", "definition", "Indexer"], "/tmp", deps);
    await runCbiCli(["node", "cbi", "graph", "callees", "Indexer", "--file", "src/index.ts"], "/tmp", deps);

    expect(calls).toEqual(["search:retry:2", "definition:Indexer", "graph:callees:Indexer:/tmp/src/index.ts"]);
  });

  it("parses search options placed around the positional query without leaking values into positionals", () => {
    const cwd = "/tmp";

    const before = parseCbiCommandArgs("search", ["project-query", "--project", "repo", "--host", "jcode", "--config", "ci.json", "--limit", "3"], cwd);
    expect(before).toMatchObject({
      positionals: ["project-query"],
      project: "/tmp/repo",
      host: "jcode",
      config: "/tmp/ci.json",
      limit: 3,
    });

    const after = parseCbiCommandArgs("search", ["project-query", "--limit", "3", "--project", "repo", "--host", "jcode", "--config", "ci.json"], cwd);
    expect(after).toMatchObject({
      positionals: ["project-query"],
      project: "/tmp/repo",
      host: "jcode",
      config: "/tmp/ci.json",
      limit: 3,
    });
  });

  it("parses definition options before and after the positional symbol without treating values as positionals", () => {
    const before = parseCbiCommandArgs("definition", ["--project", "repo", "--host", "jcode", "--config", "ci.json", "CodebaseIndex"], "/tmp");
    expect(before.positionals).toEqual(["CodebaseIndex"]);
    expect(before.project).toBe("/tmp/repo");
    expect(before.host).toBe("jcode");
    expect(before.config).toBe("/tmp/ci.json");

    const after = parseCbiCommandArgs("definition", ["CodebaseIndex", "--config", "ci.json", "--project", "repo", "--host", "jcode"], "/tmp");
    expect(after.positionals).toEqual(["CodebaseIndex"]);
    expect(after.project).toBe("/tmp/repo");
    expect(after.host).toBe("jcode");
    expect(after.config).toBe("/tmp/ci.json");
  });

  it("parses graph --file and shared global options before and after required args", () => {
    const first = parseCbiCommandArgs("graph", ["callers", "codebaseContext", "--file", "src/index.ts", "--project", "repo", "--host", "jcode", "--config", "cli.json"], "/tmp");
    expect(first.positionals).toEqual(["callers", "codebaseContext"]);
    expect(first.filePath).toBe("/tmp/src/index.ts");
    expect(first.project).toBe("/tmp/repo");
    expect(first.host).toBe("jcode");
    expect(first.config).toBe("/tmp/cli.json");

    const second = parseCbiCommandArgs("graph", ["--file", "src/index.ts", "--project", "repo", "--host", "jcode", "callers", "codebaseContext", "--config", "cli.json"], "/tmp");
    expect(second.positionals).toEqual(["callers", "codebaseContext"]);
    expect(second.filePath).toBe("/tmp/src/index.ts");
    expect(second.project).toBe("/tmp/repo");
    expect(second.host).toBe("jcode");
    expect(second.config).toBe("/tmp/cli.json");
  });

  it("redacts apiKey-like values printed to the default stderr sink on CBI operation errors", async () => {
    const stderr: string[] = [];
    const originalConsoleError = console.error;
    const spy = vi.spyOn(console, "error").mockImplementation((text) => {
      stderr.push(String(text));
    });

    const exitCode = await runCbiCli(["node", "cbi", "status", "--project", "/repo", "--host", "jcode"], "/tmp", {
      runStatus: async () => { throw new Error("apiKey=top-secret-value"); },
      printStdout: () => undefined,
      printStderr: undefined,
    });

    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("apiKey=[REDACTED]");
    expect(stderr.join("\n")).not.toContain("top-secret-value");

    spy.mockRestore();
    console.error = originalConsoleError;
  });
});
