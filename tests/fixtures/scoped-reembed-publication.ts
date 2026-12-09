import { parseConfig } from "../../src/config/schema.js";
import { Indexer } from "../../src/indexer/index.js";
import { hashContent } from "../../src/native/index.js";
import { installPublicationInterruption } from "./publication-interruption.js";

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
  installPublicationInterruption({
    shouldInterruptBeforeCommit: () => storing && boundary === "before-commit",
    isPublicationCommit: () => storing,
    shouldInterruptAtParserProof: (committed) => committed && boundary === "after-commit",
    receipt: (database, committed, key) => ({
      point: key === undefined ? "catalog-before-commit" : "first-parser-proof-after-commit",
      committed,
      inputs,
      strategy: database.getMetadata(`index.embeddingStrategyVersion.${identity}`),
      pending: database.getMetadata(`index.forceReembed.${identity}`),
      finalized: database.getMetadata(`index.migrationFinalized.${identity}`),
    }),
  });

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
