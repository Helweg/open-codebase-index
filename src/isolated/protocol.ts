import type { Socket } from "node:net";

import * as path from "node:path";
import { z } from "zod";

export const MAX_REQUEST_BYTES = 16_384;
export const MAX_REPLY_BYTES = 262_144;
export const OPERATION_TIMEOUT_MS = 120_000;

const noArguments = z.strictObject({});
export const tools = {
  index_status: { description: "Read the project's stored catalog status without checking source freshness.", input: noArguments },
  index_codebase: { description: "Incrementally index the project's approved source after edits.", input: noArguments },
  codebase_search: {
    description: "Search the project's indexed source.",
    input: z.strictObject({ query: z.string().min(1).max(2048), limit: z.number().int().min(1).max(12).optional() }),
  },
} as const;

function hasNoControlCharacter(value: string): boolean {
  return [...value].every((char) => {
    const code = char.charCodeAt(0);
    return code > 0x1f && code !== 0x7f;
  });
}

export function canonicalPathSyntax(value: string): boolean {
  return path.isAbsolute(value) && path.resolve(value) === value && hasNoControlCharacter(value);
}

const project = z.string().max(4096).refine(canonicalPathSyntax);
export const requestSchema = z.discriminatedUnion("tool", [
  z.strictObject({ version: z.literal(1), project, tool: z.literal("index_status"), arguments: tools.index_status.input }),
  z.strictObject({ version: z.literal(1), project, tool: z.literal("index_codebase"), arguments: tools.index_codebase.input }),
  z.strictObject({ version: z.literal(1), project, tool: z.literal("codebase_search"), arguments: tools.codebase_search.input }),
]);
export type IsolatedRequest = z.infer<typeof requestSchema>;

const count = z.number().int().nonnegative();
export const statusResultSchema = z.object({
  state: z.enum(["ready", "missing", "empty", "legacy"]),
  indexed: z.boolean(),
  indexedChunks: count,
  branch: z.string(),
  currentBranch: z.string(),
  freshness: z.literal("not_checked"),
  branchReadiness: z.object({
    state: z.enum(["ready", "missing", "empty", "legacy"]),
    activeCatalogChunkCount: count,
    registeredCatalog: z.boolean(),
  }),
});

export const indexResultSchema = z.object({
  outcome: z.enum(["complete", "incomplete"]),
  totalFiles: count,
  indexedChunks: count,
  existingChunks: count,
  removedChunks: count,
  failedChunks: count,
});
export type IndexResult = z.infer<typeof indexResultSchema>;

export function formatIndexResult(result: IndexResult): string {
  const { outcome, totalFiles, indexedChunks, existingChunks, removedChunks, failedChunks } = result;
  return `Indexing ${outcome}: ${totalFiles} files processed, ${indexedChunks} new chunks embedded, ` +
    `${existingChunks} unchanged, ${removedChunks} removed, ${failedChunks} failed to embed.`;
}

export const replySchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), result: z.record(z.string(), z.unknown()) }),
  z.strictObject({ ok: z.literal(false), error: z.enum(["rejected", "busy", "unavailable", "unknown_outcome"]) }),
]);
export type IsolatedReply = z.infer<typeof replySchema>;

export function assertLinuxX64(): void {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("The isolated OCBI route requires Linux x64.");
  }
}

export function readFrame(socket: Socket, maxBytes: number, deadline?: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const finish = (error?: unknown, value?: unknown): void => {
      clearTimeout(timer);
      socket.pause();
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("end", onClose);
      if (error === undefined) resolve(value);
      else reject(error);
    };
    const onClose = (): void => finish(new Error("IPC disconnected before a complete frame"));
    const expired = (): void => finish(new Error("IPC frame deadline expired"));
    const timer = deadline === undefined ? undefined : setTimeout(expired, Math.max(0, deadline - performance.now()));
    const onData = (chunk: Buffer): void => {
      if (deadline !== undefined && performance.now() >= deadline) return expired();
      received += chunk.length;
      if (received > maxBytes) return finish(new Error("IPC frame too large"));
      const newline = chunk.indexOf(10);
      if (newline !== -1 && newline !== chunk.length - 1) return finish(new Error("Expected a single IPC frame"));
      chunks.push(chunk);
      if (newline !== -1) {
        try {
          finish(undefined, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, received))));
        } catch (error) {
          finish(error);
        }
      }
    };
    socket.on("close", onClose);
    socket.on("end", onClose);
    socket.on("data", onData);
    socket.resume();
  });
}

export function encodeFrame(value: unknown, maxBytes: number): string {
  const frame = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(frame) > maxBytes) throw new Error("IPC frame too large");
  return frame;
}
