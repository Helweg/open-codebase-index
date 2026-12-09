// Disposable native-backed fixture. Routed source selection is not used or changed.
import { writeSync } from "node:fs";
import { generateChunkHash, generateChunkId, parseFile } from "../../src/native/parsing.js";
import { publishEnrolledSelection, type EnrolledChunk } from "../../src/indexer/enrolled-evidence.js";
import { EnrolledStore, evidenceDigest } from "../../src/indexer/enrolled-store.js";

interface Selection {
  root: string;
  owner: string;
  catalog: string;
  files: string[];
  fail?: string;
  incompatible?: boolean;
  stopAt?: string;
  vector?: number[];
}

export async function publish({ root, owner, catalog, files, fail, incompatible, stopAt, vector }: Selection): Promise<void> {
  const store = new EnrolledStore(root, 3, (event) => {
    if (event.phase === stopAt) {
      writeSync(1, `${JSON.stringify(event)}\n`);
      process.kill(process.pid, "SIGKILL");
    }
  });
  await store.write(owner, catalog, async (publication) => {
    await publishEnrolledSelection(publication, {
      owner, catalog, policy: evidenceDigest("fixture selection"), contract: evidenceDigest("fixture embedding contract"), commit: null,
      signal: AbortSignal.timeout(10_000), discovery: { files: files.map((path) => ({ path, size: 128 })), skipped: [] },
      prepare: async (file, bytes): Promise<EnrolledChunk[]> => parseFile(file, bytes.toString("utf8")).map((chunk) => {
        const { startLine, endLine, content, chunkType, name, language } = chunk;
        const hash = generateChunkHash(chunk);
        return {
          row: { chunkId: generateChunkId(file, chunk), contentHash: hash, filePath: file, startLine, endLine, nodeType: chunkType, name, language, sourceText: content },
          metadata: { filePath: file, startLine, endLine, chunkType, name, language, hash, sourceText: content },
          texts: [incompatible ? `another contract: ${content}` : content],
        };
      }),
      embed: async ({ texts }) => {
        writeSync(1, `provider:${evidenceDigest(texts[0])}\n`);
        if (fail && texts[0].includes(fail)) throw new Error("Synthetic provider failure");
        return { vector: vector ?? [0.25, 0.5, 0.75], tokensUsed: 1 };
      },
      saveMarkers: (sealed) => {
        publication.database.setMetadata("index.embeddingModel", "fixture");
        if (sealed) publication.database.setMetadata(`fixture.strategy.${catalog}`, "2");
      },
    });
  });
}

if (process.argv[2]) {
  process.umask(0o077);
  await publish(JSON.parse(process.argv[2]));
}
