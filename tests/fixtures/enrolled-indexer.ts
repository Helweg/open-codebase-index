import type { IndexingConfig } from "../../src/config/schema.js";

import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import * as path from "node:path";

import { parseConfig } from "../../src/config/schema.js";
import { Indexer } from "../../src/indexer/index.js";
import { EnrolledStore } from "../../src/indexer/enrolled-store.js";
import { Database, hashContent, parseFiles } from "../../src/native/index.js";

process.umask(0o077);
const root = realpathSync(process.argv[2]);
const project = path.join(root, "project");
const backing = path.join(root, "indexer-store");
mkdirSync(project);
mkdirSync(backing);
let providerCalls = 0;

function pdf(marker: string, label = "Equal PDF evidence"): string {
  const content = `BT /F1 14 Tf 50 100 Td (${label}) Tj ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 220 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
  ];
  let bytes = `%PDF-1.4\n% ${marker}\n`;
  const entries = objects.map((body, i) => {
    const offset = String(bytes.length).padStart(10, "0");
    bytes += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return `${offset} 00000 n \n`;
  });
  return `${bytes}xref\n0 6\n0000000000 65535 f \n${entries.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${bytes.length}\n%%EOF\n`;
}

const service = createServer(async (req, res) => {
  providerCalls++;
  assert.equal(req.url, "/v1/embeddings");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const texts = Array.isArray(input) ? input : [input];
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ data: texts.map((_, index) => ({ index, embedding: [0.25, 0.5, 0.75] })) }));
});
service.listen(0, "127.0.0.1");
await once(service, "listening");
const address = service.address();
assert.ok(address && typeof address !== "string");
const { port } = address;
const baseModel = "local-indexer-control";

function makeIndexer(branch: string, {
  model = baseModel, source = project, store = backing, indexing,
}: { model?: string; source?: string; store?: string; indexing?: Partial<IndexingConfig> } = {}): Indexer {
  const config = parseConfig({
    customProvider: { baseUrl: `http://127.0.0.1:${port}/v1`, model, dimensions: 3 },
    scope: "global",
    additionalInclude: ["**/*.{pdf,PDF,pDf}"],
    embeddingProvider: "custom", embeddingFallback: false,
    indexing: { autoGc: false, watchFiles: false, retries: 0, maxChunksPerFile: 40, ...indexing },
    search: { contextLines: 0 },
  });
  return new Indexer(source, config, "codex", {
    indexPath: store, isolatedGit: { branch, baseBranch: "main", commit: null }, enrolledStore: new EnrolledStore(store, 3),
  });
}

async function withIndexer<T>(indexer: Indexer, run: (indexer: Indexer) => Promise<T>): Promise<T> {
  try {
    return await run(indexer);
  } finally {
    await indexer.close();
  }
}

async function checkReopen(): Promise<void> {
  const file = path.join(project, "beacon.ts");
  writeFileSync(file, 'export const originalBeacon = "old indexed evidence";\n');
  const first = makeIndexer("main");
  try {
    assert.equal((await first.withEnrolledRead(() => first.getStatus())).branchReadiness?.state, "missing");
    assert.equal((await first.index()).indexedChunks, 1);
  } finally {
    await first.close();
  }
  const reopened = makeIndexer("main");
  try {
    assert.equal((await reopened.getIndexFreshness()).current, true);
    writeFileSync(file, 'export const editedBeacon = "unpublished live bytes";\n');
    const results = await reopened.withEnrolledRead(() => reopened.search("originalBeacon", 4));
    assert.equal(results[0].content, 'export const originalBeacon = "old indexed evidence";');
    assert.equal((await reopened.getIndexFreshness()).reason, "files-changed");
  } finally {
    await reopened.close();
  }
  const other = makeIndexer("empty");
  try {
    writeFileSync(file, "");
    assert.equal((await other.index()).failedChunks, 0);
    assert.equal((await other.getIndexFreshness()).current, true);
    assert.equal((await other.withEnrolledRead(() => other.getStatus())).branchReadiness?.state, "empty");
  } finally {
    await other.close();
  }

  rmSync(file);
  const pdfPaths = ["upper.PDF", "mixed.pDf"].map((name) => path.join(project, name));
  for (const pdfPath of pdfPaths) writeFileSync(pdfPath, pdf("previous bytes", `Equal PDF evidence ${path.basename(pdfPath)}`));
  await withIndexer(makeIndexer("pdf-original"), async (indexer) => {
    assert.equal((await indexer.index()).indexedChunks, 2);
  });
  writeFileSync(pdfPaths[1], pdf("current bytes", "Equal PDF evidence mixed.pDf"));
  await withIndexer(makeIndexer("pdf-updated"), async (indexer) => {
    assert.equal((await indexer.index()).existingChunks, 2);
  });
  await withIndexer(makeIndexer("pdf-original"), async (indexer) => {
    assert.deepEqual(await indexer.getIndexFreshness(), { readable: true, current: false, reason: "files-changed" });
    const results = await indexer.withEnrolledRead(() => indexer.search("Equal PDF evidence", 4));
    assert.deepEqual(results.map(({ filePath }) => path.basename(filePath)).sort(), ["mixed.pDf", "upper.PDF"]);
    assert.ok(results.every(({ content }) => content.includes("Equal PDF evidence")));
  });
  await withIndexer(makeIndexer("pdf-updated"), async (indexer) => {
    assert.deepEqual(await indexer.getIndexFreshness(), { readable: true, current: true, reason: "current" });
    writeFileSync(pdfPaths[0], pdf("current bytes", "Equal PDF evidence upper.PDF"));
    assert.deepEqual(await indexer.getIndexFreshness(), { readable: true, current: false, reason: "files-changed" });
  });
  for (const pdfPath of pdfPaths) rmSync(pdfPath);

  const modelStore = path.join(root, "model-store");
  const modelProject = path.join(root, "model-project");
  mkdirSync(modelStore);
  mkdirSync(modelProject);
  const malformedPdf = path.join(modelProject, "document.pdf");
  writeFileSync(malformedPdf, "not a PDF");
  const runModel = <T>(run: (indexer: Indexer) => Promise<T>, model = baseModel, source = modelProject) =>
    withIndexer(makeIndexer("main", { model, source, store: modelStore }), run);
  const modelSnapshot = () => {
    const database = Database.openEnrolled(path.join(modelStore, "codebase.db"), true);
    const identity = hashContent(modelProject).slice(0, 16);
    try {
      return {
        model: database.getMetadata("index.embeddingModel"),
        provider: database.getMetadata("index.embeddingProvider"),
        strategy: database.getMetadata(`index.embeddingStrategyVersion.${identity}`),
        finalized: database.getMetadata(`index.migrationFinalized.${identity}`),
        fallback: database.getMetadata("index.embeddingStrategyVersion"),
        evidence: database.enrolledScope(modelProject, `${identity}:main`),
        state: database.enrolledState(),
        chunks: database.getChunkCount(),
      };
    } finally {
      database.close();
    }
  };
  const failed = await runModel((indexer) => indexer.index());
  assert.deepEqual(failed.parseFailures, [malformedPdf]);
  const before = modelSnapshot();
  assert.equal(before.chunks, 0);
  assert.equal(before.evidence.files.length, 1);
  assert.equal(before.evidence.attempts.length, 0);
  assert.equal(before.model, baseModel);
  assert.equal(before.provider, "custom");
  assert.equal(before.strategy, null);
  assert.equal(before.finalized, null);
  const calls = providerCalls;
  const { revision } = JSON.parse(before.state.proof!);
  assert.equal(typeof revision, "string");
  await assert.rejects(runModel((indexer) => indexer.index(), "new-model", project), {
    reason: "incompatible_enrolled_contract", revision, attempt: undefined,
  });
  await assert.rejects(runModel((indexer) => indexer.clearIndex()), /Legacy maintenance is unavailable/);
  await assert.rejects(runModel((indexer) => indexer.healthCheck()), /Legacy maintenance is unavailable/);
  assert.equal(providerCalls, calls);
  assert.deepEqual(modelSnapshot(), before);

  // Ordinary enrolled reconciliation, not legacy force/clear, removes the scoped failed file.
  rmSync(malformedPdf);
  await runModel((indexer) => indexer.index());
  const empty = modelSnapshot();
  assert.equal(empty.evidence.files.length, 0);
  assert.equal(empty.chunks, 0);
  assert.equal(empty.strategy, "2");
  assert.equal(empty.finalized, "true");
  assert.equal(empty.fallback, null);
  assert.equal((await runModel((indexer) => indexer.getIndexFreshness())).current, true);
  await runModel((indexer) => indexer.index(), "new-model", project);
  const adopted = modelSnapshot();
  assert.equal(adopted.model, "new-model");
  assert.equal(adopted.provider, "custom");
  assert.equal(adopted.fallback, null);
  assert.equal(adopted.strategy, empty.strategy);
  assert.equal(adopted.finalized, empty.finalized);
  assert.deepEqual(adopted.evidence, empty.evidence);
  assert.equal(providerCalls, calls);
}

async function checkSourceFallback(): Promise<void> {
  const source = path.join(project, "over-cap.ts");
  const branch = "source-fallback";
  const query = "shared fallback evidence";
  const lines = [
    'export function first() { return "shared fallback evidence from the first stage of a synthetic indexing pipeline"; }',
    'export function second() { return "shared fallback evidence from the second stage of a synthetic indexing pipeline"; }',
    'export function third() { return "shared fallback evidence from the third stage of a synthetic indexing pipeline"; }',
    'export function fourth() { return "shared fallback evidence from the fourth stage of a synthetic indexing pipeline"; }',
    'export function fifth() { return "shared fallback evidence from the fifth stage of a synthetic indexing pipeline"; }',
    'export function sixth() { return "shared fallback evidence from the sixth stage of a synthetic indexing pipeline"; }',
  ];
  const content = `${lines.join("\n")}\n`;
  const maxChunksPerFile = 2;
  const linesPerChunk = 3;
  writeFileSync(source, content);
  const [semantic] = parseFiles([{ path: source, content }], linesPerChunk, maxChunksPerFile);
  assert.ok(!semantic.parseFailed && semantic.chunks.length > maxChunksPerFile,
    `Expected over-cap semantic chunks, got ${semantic.chunks.length}`);

  const disabledStore = path.join(root, "no-fallback-store");
  mkdirSync(disabledStore);
  const open = (fallbackToTextOnMaxChunks: boolean) => makeIndexer(branch, {
    store: fallbackToTextOnMaxChunks ? backing : disabledStore,
    indexing: { maxChunksPerFile, linesPerChunk, fallbackToTextOnMaxChunks },
  });
  const observe = (fallbackToTextOnMaxChunks: boolean) =>
    withIndexer(open(fallbackToTextOnMaxChunks), async (indexer) => {
      const freshness = await indexer.getIndexFreshness();
      return indexer.withEnrolledRead(async () => {
        const { currentBranch, branchReadiness } = await indexer.getStatus();
        const snippets = (await indexer.search(query, 4))
          .map(({ filePath, startLine, endLine, content }) => ({ filePath, startLine, endLine, content }))
          .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
        return { currentBranch, branchReadiness, freshness, snippets };
      });
    });
  const expectedSnippet = (startLine: number, endLine: number) => ({
    filePath: source, startLine, endLine, content: lines.slice(startLine - 1, endLine).join("\n"),
  });
  const textWindows = [expectedSnippet(1, 3), expectedSnippet(4, 6)];
  const catalog = {
    currentBranch: branch,
    branchReadiness: { state: "ready", activeCatalogChunkCount: 2, registeredCatalog: true },
    freshness: { readable: true, current: true, reason: "current" },
  };

  assert.equal((await withIndexer(open(true), (indexer) => indexer.index())).indexedChunks, 2);
  const enabled = await observe(true);
  assert.deepEqual(enabled, { ...catalog, snippets: textWindows });

  assert.equal((await withIndexer(open(false), (indexer) => indexer.index())).indexedChunks, 2);
  const disabled = await observe(false);
  assert.deepEqual(disabled, { ...catalog, snippets: [expectedSnippet(1, 1), expectedSnippet(6, 6)] });
  assert.throws(() => assert.deepEqual(disabled.snippets, textWindows), { code: "ERR_ASSERTION" });

  assert.equal((await withIndexer(open(true), (indexer) => indexer.index())).indexedChunks, 0);
  assert.deepEqual(await observe(true), enabled);
}

try {
  switch (process.argv[3]) {
    case "reopen":
      await checkReopen();
      break;
    case "source-fallback":
      await checkSourceFallback();
      break;
    default:
      throw new Error(`Unknown enrolled indexer scenario: ${process.argv[3]}`);
  }
} finally {
  service.close();
  await once(service, "close");
}
