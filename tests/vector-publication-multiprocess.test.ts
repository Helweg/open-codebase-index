import { fork, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getVectorGenerationsPath, getVectorPointerPath, inspectVectorPublication } from "../src/indexer/vector-publication.js";
import { VectorStore } from "../src/native/index.js";

const DIMENSIONS = 8;
const BATCH_SIZE = 50;

interface WorkerMessage {
  type: "saving" | "saved" | "done" | "error";
  round?: number;
  count?: number;
  loads?: number;
  distinct?: number;
  integrity?: string;
  message?: string;
}

interface Worker {
  child: ChildProcess;
  messages: WorkerMessage[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  next: (type: WorkerMessage["type"], round?: number) => Promise<WorkerMessage>;
  output: () => string;
}

describe("vector publication across processes", () => {
  let tempDir: string;
  let storePath: string;
  let workers: Worker[] = [];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vector-publication-mp-"));
    storePath = path.join(tempDir, "vectors");
  });

  afterEach(async () => {
    for (const worker of workers) worker.child.kill("SIGKILL");
    await Promise.all(workers.map((worker) => worker.exited));
    workers = [];
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function start(role: "writer" | "reader", env: Record<string, string> = {}): Worker {
    const messages: WorkerMessage[] = [];
    const output: string[] = [];
    const waiters: Array<{ matches: (message: WorkerMessage) => boolean; resolve: (message: WorkerMessage) => void }> = [];
    const child = fork(fileURLToPath(new URL("./fixtures/vector-publication-worker.ts", import.meta.url)), [], {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        TEST_VECTOR_STORE_PATH: storePath,
        TEST_VECTOR_ROLE: role,
        TEST_VECTOR_BATCH_SIZE: String(BATCH_SIZE),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout?.on("data", (chunk) => output.push(String(chunk)));
    child.stderr?.on("data", (chunk) => output.push(String(chunk)));
    child.on("message", (message: WorkerMessage) => {
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (!waiter.matches(message)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    const worker: Worker = {
      child,
      messages,
      exited,
      output: () => output.join(""),
      next: (type, round) => {
        const matches = (message: WorkerMessage): boolean => message.type === type && (round === undefined || message.round === round);
        const seen = messages.find(matches);
        if (seen) return Promise.resolve(seen);
        return Promise.race([
          new Promise<WorkerMessage>((resolve) => { waiters.push({ matches, resolve }); }),
          exited.then(({ code, signal }) => {
            throw new Error(`worker exited (${code ?? signal}) before "${type}": ${JSON.stringify(messages.at(-1))} ${output.join("")}`);
          }),
        ]);
      },
    };
    workers.push(worker);
    return worker;
  }

  function loadStrictCount(): number {
    const store = new VectorStore(storePath, DIMENSIONS);
    store.loadStrict();
    expect(store.getAllKeys()).toHaveLength(store.count());
    return store.count();
  }

  it("lets readers load a whole publication while a writer keeps publishing", async () => {
    const seed = start("writer", { TEST_VECTOR_ROUNDS: "1" });
    await seed.next("done");
    await seed.exited;

    const writer = start("writer", { TEST_VECTOR_ROUNDS: "40" });
    const readers = [1, 2, 3].map(() => start("reader", { TEST_VECTOR_READ_MS: "4000" }));

    const results = await Promise.all(readers.map((reader) => reader.next("done")));
    const written = await writer.next("done");
    await Promise.all([writer.exited, ...readers.map((reader) => reader.exited)]);

    for (const reader of readers) {
      expect(reader.messages.filter((message) => message.type === "error")).toEqual([]);
    }
    expect(written.count).toBe(41 * BATCH_SIZE);
    for (const result of results) {
      expect(result.loads).toBeGreaterThan(0);
      expect((result.count ?? 0) % BATCH_SIZE).toBe(0);
    }
    // The readers overlapped the writer: together they saw more than one publication.
    expect(Math.max(...results.map((result) => result.distinct ?? 0))).toBeGreaterThan(1);
    expect(loadStrictCount()).toBe(41 * BATCH_SIZE);
    expect(fs.readdirSync(getVectorGenerationsPath(storePath)).filter((name) => !name.startsWith("."))).toHaveLength(2);
  }, 120_000);

  it("leaves a loadable publication when the writer is killed during a save", async () => {
    const seed = start("writer", { TEST_VECTOR_ROUNDS: "2" });
    await seed.next("done");
    await seed.exited;
    let published = 2 * BATCH_SIZE;
    expect(loadStrictCount()).toBe(published);

    // Kill a writer at a different point of its save each time, a larger store making a longer save.
    for (const [attempt, delayMs] of [0, 1, 3, 6, 10, 20].entries()) {
      const writer = start("writer", { TEST_VECTOR_ROUNDS: "1000", TEST_VECTOR_BATCH_SIZE: String(BATCH_SIZE) });
      await writer.next("saving", published / BATCH_SIZE + attempt % 3);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      writer.child.kill("SIGKILL");
      await writer.exited;

      const count = loadStrictCount();
      expect(count % BATCH_SIZE).toBe(0);
      expect(count).toBeGreaterThanOrEqual(published);
      published = count;
      const publication = inspectVectorPublication(storePath);
      expect(publication.layout).toBe("generation");
      expect(publication.vectorCount).toBe(count);
    }

    // The next save that completes removes whatever the killed writers left staged.
    const finisher = start("writer", { TEST_VECTOR_ROUNDS: "2" });
    const done = await finisher.next("done");
    await finisher.exited;
    expect(done.count).toBe(published + 2 * BATCH_SIZE);
    expect(loadStrictCount()).toBe(published + 2 * BATCH_SIZE);
    expect(fs.readdirSync(getVectorGenerationsPath(storePath)).filter((name) => !name.startsWith("."))).toHaveLength(2);
    const pointerName = path.basename(getVectorPointerPath(storePath));
    expect(fs.readdirSync(tempDir).filter((name) => name.startsWith(pointerName) && name !== pointerName)).toEqual([]);
  }, 120_000);

  it("moves a store an earlier release saved to generations under readers", async () => {
    const seed = start("writer", { TEST_VECTOR_ROUNDS: "3" });
    await seed.next("done");
    await seed.exited;
    const publication = inspectVectorPublication(storePath);
    fs.copyFileSync(publication.vectorsPath, storePath);
    fs.copyFileSync(publication.metadataPath, `${storePath}.meta.json`);
    fs.rmSync(getVectorPointerPath(storePath));
    fs.rmSync(getVectorGenerationsPath(storePath), { recursive: true });
    expect(inspectVectorPublication(storePath).layout).toBe("legacy");

    const readers = [1, 2].map(() => start("reader", { TEST_VECTOR_READ_MS: "2500" }));
    const writer = start("writer", { TEST_VECTOR_ROUNDS: "10" });
    const results = await Promise.all(readers.map((reader) => reader.next("done")));
    await writer.next("done");
    await Promise.all([writer.exited, ...readers.map((reader) => reader.exited)]);

    for (const reader of readers) {
      expect(reader.messages.filter((message) => message.type === "error")).toEqual([]);
    }
    for (const result of results) expect(result.count).toBeGreaterThanOrEqual(3 * BATCH_SIZE);
    expect(inspectVectorPublication(storePath).layout).toBe("generation");
    expect(loadStrictCount()).toBe(13 * BATCH_SIZE);
    // The second generation publish retired the pair the earlier release saved.
    expect(fs.existsSync(storePath)).toBe(false);
    expect(fs.existsSync(`${storePath}.meta.json`)).toBe(false);
  }, 120_000);
});
