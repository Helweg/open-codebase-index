import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lifecycleMocks = vi.hoisted(() => ({
  BackgroundWorkerStopError: class BackgroundWorkerStopError extends Error {
    constructor(
      readonly watcherError: unknown | undefined,
      readonly autoIndexError: unknown | undefined,
    ) {
      super("Failed to stop background worker");
    }
  },
  createMcpServer: vi.fn(),
  markMcpServerOrderedShutdown: vi.fn(),
  attachMcpBackgroundWatcher: vi.fn(),
  createWatcherWithIndexer: vi.fn(),
  isHomeDirectory: vi.fn(() => false),
  stopBackgroundWorker: vi.fn(),
  exit: vi.fn(),
}));

vi.mock("../src/mcp-server.js", () => ({
  createMcpServer: lifecycleMocks.createMcpServer,
  attachMcpBackgroundWatcher: lifecycleMocks.attachMcpBackgroundWatcher,
  markMcpServerOrderedShutdown: lifecycleMocks.markMcpServerOrderedShutdown,
}));

vi.mock("../src/utils/auto-index.js", () => ({
  isHomeDirectory: lifecycleMocks.isHomeDirectory,
}));

vi.mock("../src/utils/background-worker.js", () => ({
  BackgroundWorkerStopError: lifecycleMocks.BackgroundWorkerStopError,
  stopBackgroundWorker: lifecycleMocks.stopBackgroundWorker,
}));

vi.mock("../src/watcher/index.js", () => ({
  createWatcherWithIndexer: lifecycleMocks.createWatcherWithIndexer,
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {},
}));

import { runMcpCli } from "../src/adapters/mcp/cli.js";
import { CustomEmbeddingProvider } from "../src/embeddings/providers/custom.js";
import { gatewayEnv, telemetryFixture } from "./fixtures/embedding-telemetry.mjs";

interface FakeMcpServer {
  close: () => Promise<void>;
  connect: (transport: unknown) => Promise<void>;
  server: {
    onclose?: () => void;
  };
}

interface FakeWatcher {
  stop: () => Promise<void>;
}

const processPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("MCP CLI shutdown lifecycle", () => {
  let events: string[];
  let server: FakeMcpServer;
  let tempDir: string;
  let watcher: FakeWatcher;
  let watcherAttached: boolean;

  beforeEach(() => {
    events = [];
    watcherAttached = false;
    tempDir = mkdtempSync(path.join(os.tmpdir(), "mcp-cli-lifecycle-"));
    writeFileSync(
      path.join(tempDir, "config.json"),
      JSON.stringify({ indexing: { autoIndex: false, watchFiles: true, requireProjectMarker: false } }),
    );

    lifecycleMocks.createMcpServer.mockReset();
    lifecycleMocks.markMcpServerOrderedShutdown.mockReset();
    lifecycleMocks.markMcpServerOrderedShutdown.mockImplementation(async () => {
      events.push("diagnostics.mark");
    });
    lifecycleMocks.attachMcpBackgroundWatcher.mockReset();
    lifecycleMocks.createWatcherWithIndexer.mockReset();
    lifecycleMocks.stopBackgroundWorker.mockReset();
    lifecycleMocks.exit.mockReset();
    vi.spyOn(process, "exit").mockImplementation(((code?: number | string) => {
      events.push(`exit:${String(code)}`);
      lifecycleMocks.exit(code);
    }) as never);

    watcher = {
      stop: vi.fn(async () => {
        events.push("watcher.stop");
      }),
    };
    lifecycleMocks.stopBackgroundWorker.mockImplementation(async () => {
      if (watcherAttached) await watcher.stop();
      events.push("backgroundWorker.stop");
    });
    server = {
      close: vi.fn(async () => {
        events.push("server.close");
      }),
      connect: vi.fn(async () => {}),
      server: {
        onclose: () => {
          events.push("server.onclose");
        },
      },
    };
    lifecycleMocks.createMcpServer.mockReturnValue(server);
    lifecycleMocks.createWatcherWithIndexer.mockReturnValue(watcher);
    lifecycleMocks.stopBackgroundWorker.mockImplementation(async () => {
      if (watcherAttached) {
        try {
          await watcher.stop();
        } catch (error) {
          throw new lifecycleMocks.BackgroundWorkerStopError(error, undefined);
        }
      }
      events.push("backgroundWorker.stop");
    });
    lifecycleMocks.attachMcpBackgroundWatcher.mockImplementation((_project, _config, _host, factory) => {
      watcherAttached = true;
      factory?.();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (processPlatformDescriptor) {
      Object.defineProperty(process, "platform", processPlatformDescriptor);
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function startCli(): Promise<void> {
    await runMcpCli([
      "node",
      "dist/cli.js",
      "--host",
      "jcode",
      "--project",
      tempDir,
      "--config",
      path.join(tempDir, "config.json"),
    ]);
  }

  async function expectSuccessfulShutdown(): Promise<void> {
    await vi.waitFor(() => {
      expect(lifecycleMocks.exit).toHaveBeenCalledWith(0);
    });
    expect(watcher.stop).toHaveBeenCalledOnce();
    expect(lifecycleMocks.stopBackgroundWorker).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
  }

  it("runs teardown once when stdin emits end and close", async () => {
    const stopGate = createDeferred<void>();
    watcher.stop = vi.fn(() => {
      events.push("watcher.stop");
      return stopGate.promise;
    });
    lifecycleMocks.createWatcherWithIndexer.mockReturnValue(watcher);
    await startCli();

    process.stdin.emit("end");
    process.stdin.emit("close");
    await Promise.resolve();

    expect(watcher.stop).toHaveBeenCalledOnce();
    expect(server.close).not.toHaveBeenCalled();

    stopGate.resolve();
    await expectSuccessfulShutdown();
    expect(events).toEqual(["diagnostics.mark", "watcher.stop", "backgroundWorker.stop", "server.close", "exit:0"]);
  });

  it.each(["timeout-during-cleanup", "disconnect-during-cleanup", "ack-during-cleanup", "shared-budget"] as const)("bounds telemetry shutdown: %s", async (scenario) => {
    const fixture = await telemetryFixture();
    vi.stubEnv(gatewayEnv, fixture.gateway);
    // Keep real HTTP I/O but advance only the recorder's scheduled clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    const stopping = createDeferred<void>();
    const stopGate = createDeferred<void>();
    const exited = createDeferred<void>();
    const pushFailed = createDeferred<void>();
    vi.spyOn(console, "error").mockImplementation((message) => {
      if (message === "[codebase-index] Could not publish embedding request telemetry.") pushFailed.resolve();
    });
    let started = false;
    watcher.stop = vi.fn(async () => {
      stopping.resolve();
      if (scenario !== "shared-budget") await stopGate.promise;
    });
    lifecycleMocks.exit.mockImplementation(() => exited.resolve());
    try {
      // Vitest's own IPC channel is not an MCP engine supervisor.
      const send = process.send;
      let startup: Promise<void>;
      process.send = undefined;
      try {
        startup = startCli();
      } finally {
        process.send = send;
      }
      await startup;
      started = true;
      const provider = new CustomEmbeddingProvider({ provider: "custom", baseUrl: fixture.provider }, {
        provider: "custom", model: "test", maxTokens: 4096, dimensions: 4, timeoutMs: 2000,
      });
      fixture.collector.push(() => {});
      await provider.embedBatch(["first"]);
      await vi.advanceTimersByTimeAsync(10_000);
      const earlier = await fixture.next(fixture.pushes, 0);
      expect(earlier.path).toBe("/metrics/job/ocbi_mcp");
      fixture.backend.push(() => {});
      const secondRequest = provider.embedBatch(["second"]);
      const secondAttempt = await fixture.next(fixture.requests, 1);
      await vi.advanceTimersByTimeAsync(75);
      fixture.embed(secondAttempt);
      await secondRequest;
      process.stdin.emit("end");
      await stopping.promise;
      expect(earlier.response.destroyed).toBe(false);
      if (scenario !== "shared-budget") {
        const disconnected = once(earlier.response, "close", { signal: AbortSignal.timeout(4000) });
        if (scenario === "timeout-during-cleanup") await vi.advanceTimersByTimeAsync(1000);
        else if (scenario === "disconnect-during-cleanup") earlier.response.destroy();
        else earlier.reply(200, "");
        await disconnected;
        if (scenario !== "ack-during-cleanup") await pushFailed.promise;
        expect(lifecycleMocks.exit).not.toHaveBeenCalled();
        expect(server.close).not.toHaveBeenCalled();
        expect(fixture.pushes).toHaveLength(1);
        stopGate.resolve();
        await exited.promise;
        if (scenario === "ack-during-cleanup") {
          expect(fixture.pushes).toHaveLength(2);
          expect(fixture.pushes[1].body).toContain('ocbi_embedding_request_items_count{provider="custom"} 2\n');
        } else {
          expect(fixture.pushes).toHaveLength(1);
        }
      } else {
        fixture.collector.push(() => {});
        await vi.advanceTimersByTimeAsync(750);
        expect(fixture.pushes).toHaveLength(1);
        earlier.reply(200, "");
        const final = await fixture.next(fixture.pushes, 1, 4000);
        expect(final.body).toContain('ocbi_embedding_request_items_count{provider="custom"} 2\n');
        expect(final.body).toContain('ocbi_embedding_request_duration_seconds_bucket{provider="custom",outcome="success",le="0.05"} 1\n');
        expect(final.body).toContain('ocbi_embedding_request_duration_seconds_bucket{provider="custom",outcome="success",le="0.1"} 2\n');
        expect(final.body).toContain('ocbi_embedding_request_duration_seconds_sum{provider="custom",outcome="success"} 0.075\n');
        const disconnected = once(final.response, "close", { signal: AbortSignal.timeout(4000) });
        await vi.advanceTimersByTimeAsync(249);
        expect(lifecycleMocks.exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await disconnected;
        await exited.promise;
        expect(fixture.pushes).toHaveLength(2);
      }
      expect(lifecycleMocks.exit).toHaveBeenCalledWith(0);
    } finally {
      stopGate.resolve();
      if (started && !lifecycleMocks.exit.mock.calls.length) process.stdin.emit("end");
      try {
        await fixture.close();
        if (started) await exited.promise;
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    }
  });

  it("runs teardown when stdin closes without an end event", async () => {
    await startCli();

    process.stdin.emit("close");

    await expectSuccessfulShutdown();
    expect(events).toEqual(["diagnostics.mark", "watcher.stop", "backgroundWorker.stop", "server.close", "exit:0"]);
  });

  it("connects the transport before waiting for background watcher startup", async () => {
    const watcherStarted = createDeferred<void>();
    lifecycleMocks.attachMcpBackgroundWatcher.mockImplementation((_project, _config, _host, factory) => {
      watcherAttached = true;
      factory?.();
      return watcherStarted.promise;
    });

    const starting = startCli();
    await vi.waitFor(() => expect(server.connect).toHaveBeenCalledOnce());
    expect(lifecycleMocks.attachMcpBackgroundWatcher).toHaveBeenCalledOnce();
    expect(server.connect).toHaveBeenCalledBefore(lifecycleMocks.attachMcpBackgroundWatcher);

    watcherStarted.resolve();
    await starting;
    expect(server.connect).toHaveBeenCalledOnce();

    process.stdin.emit("close");
    await expectSuccessfulShutdown();
  });

  it("cleans up before rethrowing a transport startup failure", async () => {
    const connectError = new Error("transport startup failed");
    const baselineListeners = {
      close: process.stdin.listenerCount("close"),
      end: process.stdin.listenerCount("end"),
      sigint: process.listenerCount("SIGINT"),
    };
    server.connect = vi.fn(async () => {
      throw connectError;
    });
    lifecycleMocks.createMcpServer.mockReturnValue(server);

    await expect(startCli()).rejects.toBe(connectError);

    expect(lifecycleMocks.markMcpServerOrderedShutdown).toHaveBeenCalledOnce();
    expect(lifecycleMocks.stopBackgroundWorker).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
    expect(lifecycleMocks.exit).not.toHaveBeenCalled();
    expect(process.stdin.listenerCount("close")).toBe(baselineListeners.close);
    expect(process.stdin.listenerCount("end")).toBe(baselineListeners.end);
    expect(process.listenerCount("SIGINT")).toBe(baselineListeners.sigint);
  });

  it("cleans up an attached worker before rethrowing a watcher startup failure", async () => {
    const watcherError = new Error("watcher startup failed");
    const baselineListeners = {
      close: process.stdin.listenerCount("close"),
      end: process.stdin.listenerCount("end"),
      sigint: process.listenerCount("SIGINT"),
    };
    lifecycleMocks.attachMcpBackgroundWatcher.mockImplementation(async (_project, _config, _host, factory) => {
      watcherAttached = true;
      factory?.();
      throw watcherError;
    });

    await expect(startCli()).rejects.toBe(watcherError);

    expect(lifecycleMocks.markMcpServerOrderedShutdown).toHaveBeenCalledOnce();
    expect(watcher.stop).toHaveBeenCalledOnce();
    expect(lifecycleMocks.stopBackgroundWorker).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
    expect(lifecycleMocks.exit).not.toHaveBeenCalled();
    expect(process.stdin.listenerCount("close")).toBe(baselineListeners.close);
    expect(process.stdin.listenerCount("end")).toBe(baselineListeners.end);
    expect(process.listenerCount("SIGINT")).toBe(baselineListeners.sigint);
  });

  it("still closes the server when watcher teardown fails", async () => {
    const stopError = new Error("watcher stop failed");
    watcher.stop = vi.fn(async () => {
      events.push("watcher.stop");
      throw stopError;
    });
    lifecycleMocks.createWatcherWithIndexer.mockReturnValue(watcher);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await startCli();

    process.stdin.emit("close");

    await vi.waitFor(() => {
      expect(lifecycleMocks.exit).toHaveBeenCalledWith(1);
    });
    expect(server.close).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith("Failed to stop MCP file watcher cleanly:", stopError);
    expect(events).toEqual(["diagnostics.mark", "watcher.stop", "server.close", "exit:1"]);
  });

  it("still closes the server when background worker shutdown fails", async () => {
    const stopError = new Error("background worker stop failed");
    lifecycleMocks.stopBackgroundWorker.mockImplementation(async () => {
      events.push("backgroundWorker.stop");
      throw stopError;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await startCli();

    process.stdin.emit("close");

    await vi.waitFor(() => {
      expect(lifecycleMocks.exit).toHaveBeenCalledWith(1);
    });
    expect(lifecycleMocks.stopBackgroundWorker).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith("Failed to stop automatic indexing cleanly:", stopError);
    expect(events).toEqual(["diagnostics.mark", "backgroundWorker.stop", "server.close", "exit:1"]);
  });

  it("handles SIGINT while MCP transport startup is still pending", async () => {
    const connectGate = createDeferred<void>();
    server.connect = vi.fn(() => connectGate.promise);
    lifecycleMocks.createMcpServer.mockReturnValue(server);

    const cliPromise = runMcpCli([
      "node",
      "dist/cli.js",
      "--host",
      "jcode",
      "--project",
      tempDir,
      "--config",
      path.join(tempDir, "config.json"),
    ]);
    await Promise.resolve();

    process.emit("SIGINT");
    connectGate.resolve();
    await cliPromise;

    await vi.waitFor(() => {
      expect(lifecycleMocks.exit).toHaveBeenCalledWith(0);
    });
    expect(watcher.stop).not.toHaveBeenCalled();
    expect(lifecycleMocks.stopBackgroundWorker).toHaveBeenCalledOnce();
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("does not exit on SIGINT until background indexing has released its worker lease", async () => {
    const workerStopGate = createDeferred<void>();
    lifecycleMocks.stopBackgroundWorker.mockImplementation(async () => {
      events.push("backgroundWorker.stop");
      await workerStopGate.promise;
    });
    await startCli();

    process.emit("SIGINT");
    await vi.waitFor(() => expect(lifecycleMocks.stopBackgroundWorker).toHaveBeenCalledOnce());
    expect(server.close).not.toHaveBeenCalled();
    expect(lifecycleMocks.exit).not.toHaveBeenCalled();

    workerStopGate.resolve();
    await vi.waitFor(() => expect(lifecycleMocks.exit).toHaveBeenCalledWith(0));
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("runs teardown when the MCP server closes", async () => {
    await startCli();

    server.server.onclose?.();

    await expectSuccessfulShutdown();
    expect(events).toEqual(["server.onclose", "diagnostics.mark", "watcher.stop", "backgroundWorker.stop", "server.close", "exit:0"]);
  });

  if (process.platform !== "win32") {
    it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("runs teardown for %s", async (signal) => {
      await startCli();

      process.emit(signal);

      await expectSuccessfulShutdown();
      expect(events).toEqual(["diagnostics.mark", "watcher.stop", "backgroundWorker.stop", "server.close", "exit:0"]);
    });
  }

  it("uses SIGINT but not POSIX-only shutdown signals on Windows", async () => {
    if (!processPlatformDescriptor) {
      throw new Error("Unable to override process.platform for this lifecycle test.");
    }
    Object.defineProperty(process, "platform", { ...processPlatformDescriptor, value: "win32" });
    await startCli();

    process.emit("SIGTERM");
    process.emit("SIGHUP");
    await Promise.resolve();

    expect(watcher.stop).not.toHaveBeenCalled();
    expect(server.close).not.toHaveBeenCalled();

    process.emit("SIGINT");
    await expectSuccessfulShutdown();
  });
});
