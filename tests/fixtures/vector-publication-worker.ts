import { VectorIntegrityError, VectorStore } from "../../src/native/index.js";

/*
 * One process of the vector publication race tests.
 *
 *   writer  publishes the store over and over, growing it by a fixed batch each
 *           round, and reports each round before and after its save.
 *   reader  loads the published store over and over and checks that every load
 *           saw one whole publication.
 */

const DIMENSIONS = 8;

const storePath = process.env.TEST_VECTOR_STORE_PATH;
const role = process.env.TEST_VECTOR_ROLE;
const batchSize = Number(process.env.TEST_VECTOR_BATCH_SIZE ?? "50");
const rounds = Number(process.env.TEST_VECTOR_ROUNDS ?? "20");
const durationMs = Number(process.env.TEST_VECTOR_READ_MS ?? "2000");
if (!storePath || (role !== "writer" && role !== "reader")) {
  throw new Error("TEST_VECTOR_STORE_PATH and TEST_VECTOR_ROLE=writer|reader are required");
}

function report(message: Record<string, unknown>): void {
  process.send?.(message);
}

function vector(seed: number): number[] {
  return Array.from({ length: DIMENSIONS }, (_, index) => ((seed * 31 + index * 17) % 997) / 997);
}

function runWriter(path: string): void {
  const store = new VectorStore(path, DIMENSIONS);
  try {
    store.load();
  } catch (error: unknown) {
    report({ type: "error", message: String(error) });
    process.exit(1);
  }
  const firstRound = store.count() / batchSize;
  for (let round = firstRound; round < firstRound + rounds; round += 1) {
    store.addBatch(Array.from({ length: batchSize }, (_, index) => {
      const id = `round-${round}-chunk-${index}`;
      return {
        id,
        vector: vector(round * batchSize + index),
        metadata: {
          filePath: `src/round-${round}.ts`,
          startLine: index,
          endLine: index + 1,
          chunkType: "function" as const,
          name: id,
          language: "typescript",
          hash: id,
        },
      };
    }));
    report({ type: "saving", round });
    store.save();
    report({ type: "saved", round, count: store.count() });
  }
  report({ type: "done", count: store.count() });
}

function runReader(path: string): void {
  const deadline = Date.now() + durationMs;
  let loads = 0;
  let largest = 0;
  const counts = new Set<number>();
  while (Date.now() < deadline) {
    const store = new VectorStore(path, DIMENSIONS);
    try {
      store.load();
    } catch (error: unknown) {
      report({
        type: "error",
        integrity: error instanceof VectorIntegrityError ? `${error.artifact}:${error.reason}` : undefined,
        message: String(error),
      });
      process.exit(1);
    }
    const count = store.count();
    const keys = store.getAllKeys();
    const metadata = store.getMetadataBatch(keys);
    if (count % batchSize !== 0 || keys.length !== count || metadata.size !== count) {
      report({ type: "error", message: `partial publication: count ${count}, keys ${keys.length}, metadata ${metadata.size}` });
      process.exit(1);
    }
    if (count < largest) {
      report({ type: "error", message: `publication went backwards: ${count} after ${largest}` });
      process.exit(1);
    }
    largest = count;
    counts.add(count);
    loads += 1;
  }
  report({ type: "done", loads, distinct: counts.size, count: largest });
}

if (role === "writer") runWriter(storePath);
else runReader(storePath);
process.disconnect?.();
