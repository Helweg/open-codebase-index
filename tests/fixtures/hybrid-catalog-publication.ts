import * as path from "node:path";

import { parseConfig } from "../../src/config/schema.js";
import { Indexer } from "../../src/indexer/index.js";
import { installPublicationInterruption } from "./publication-interruption.js";

export const MODEL = "hybrid-publication-fixture";
export const QUERY = "originalPublicationSymbol";
export type Scope = "project" | "global";
export type Boundary = "before-commit" | "first-parser-proof";

export function createIndexer(root: string, scope: Scope, model = MODEL): Indexer {
  const config = parseConfig({
    scope,
    embeddingProvider: "custom",
    customProvider: { baseUrl: "http://localhost:11434/v1", model, dimensions: 8 },
    indexing: { mode: "hybrid", watchFiles: false, requireProjectMarker: false, autoGc: false, retries: 0 },
    include: ["**/*.ts"],
    exclude: [],
  });
  return new Indexer(path.join(root, "project"), config, "jcode", {
    indexPath: path.join(root, "index"),
    checkpointIntervalChunks: 2000,
  });
}

export function embeddingResponse(input: string[]): Response {
  return Response.json({
    data: input.map(() => ({ embedding: [1, 0, 0, 0, 0, 0, 0, 0] })),
    usage: { total_tokens: input.length },
  });
}

export async function publishInChild(root: string, scope: Scope, boundary: Boundary): Promise<never> {
  const embedded: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    embedded.push(...input);
    return embeddingResponse(input);
  };

  installPublicationInterruption({
    shouldInterruptBeforeCommit: () => embedded.length > 0 && boundary === "before-commit",
    isPublicationCommit: () => true,
    shouldInterruptAtParserProof: () => boundary === "first-parser-proof",
    receipt: (database, committed, key) => ({
      boundary, committed, embedded, key, version: database.getMetadata("index.version"),
    }),
  });

  const indexer = createIndexer(root, scope);
  try {
    await indexer.index();
  } finally {
    await indexer.close();
  }
  throw new Error(`Index returned without reaching ${boundary}`);
}
