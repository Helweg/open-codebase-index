import { writeSync } from "node:fs";

import { parseConfig } from "../../src/config/schema.js";
import { Indexer } from "../../src/indexer/index.js";
import { Database, hashContent } from "../../src/native/index.js";

export type Interruption = "before-commit" | "after-commit";

export function createIndexer(project: string, indexPath: string): Indexer {
  return new Indexer(project, parseConfig({
    scope: "global",
    embeddingProvider: "custom",
    customProvider: { baseUrl: "http://localhost:11434/v1", model: "reembed-publication-fixture", dimensions: 8 },
    indexing: { mode: "hybrid", watchFiles: false, requireProjectMarker: false, autoGc: false, retries: 0 },
    include: ["**/*.ts"],
    exclude: [],
  }), "opencode", { indexPath });
}

export function embedFixture(init: RequestInit | undefined, inputs: string[]): Response {
  const { input } = JSON.parse(String(init?.body)) as { input: string[] };
  inputs.push(...input);
  return Response.json({
    data: input.map(() => ({ embedding: [1, 0, 0, 0, 0, 0, 0, 0] })),
    usage: { total_tokens: input.length },
  });
}

export async function interruptReembed(
  project: string,
  indexPath: string,
  boundary: Interruption,
): Promise<never> {
  const inputs: string[] = [];
  globalThis.fetch = async (_url, init) => embedFixture(init, inputs);
  const identity = hashContent(project).slice(0, 16);
  let storing = false;
  let committed = false;
  function interrupt(database: Database, point: string): never {
    const strategy = database.getMetadata(`index.embeddingStrategyVersion.${identity}`);
    const pending = database.getMetadata(`index.forceReembed.${identity}`);
    const finalized = database.getMetadata(`index.migrationFinalized.${identity}`);
    writeSync(1, `${JSON.stringify({ point, committed, inputs, strategy, pending, finalized })}\n`);
    process.kill(process.pid, "SIGKILL");
    throw new Error("Crash injection returned from SIGKILL");
  }

  const commit = Database.prototype.commitWriteTransaction;
  Database.prototype.commitWriteTransaction = function () {
    if (storing && boundary === "before-commit") interrupt(this, "catalog-before-commit");
    commit.call(this);
    if (storing) committed = true;
  };
  const setMetadata = Database.prototype.setMetadata;
  Database.prototype.setMetadata = function (key, value) {
    if (committed && boundary === "after-commit" && key.startsWith("index.parser.javascriptVersion.")) {
      interrupt(this, "first-parser-proof-after-commit");
    }
    return setMetadata.call(this, key, value);
  };

  const indexer = createIndexer(project, indexPath);
  try {
    await indexer.index((progress) => {
      storing ||= progress.phase === "storing" && progress.chunksProcessed > 0;
    });
  } finally {
    await indexer.close();
  }
  throw new Error(`Indexing returned without reaching ${boundary}`);
}
