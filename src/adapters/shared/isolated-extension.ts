import type { IsolatedRequest } from "../../isolated/protocol.js";
import type { CodebaseIndexExtensionAPI, CodebaseIndexSession, ExtensionSchemaBuilder } from "./extension-core.js";

import { z } from "zod";
import { IsolatedClient, IsolatedClientError } from "../../isolated/client.js";
import { formatIndexResult, indexResultSchema, statusResultSchema, tools } from "../../isolated/protocol.js";
import { TOOL_NAME } from "../../tools/tool-names.js";

const GUIDANCE = "Use index_status for stored catalog status, not source freshness. " +
  "Run index_codebase explicitly after edits and use codebase_search within this project. " +
  "There is no local fallback or automatic indexing.";

const count = z.number().int().nonnegative();
const searchReply = z.object({ results: z.array(z.object({
  filePath: z.string(), startLine: count, endLine: count, score: z.number(), content: z.string(), name: z.string().optional(),
})) });

function text<T>(value: string, details: T) {
  return { content: [{ type: "text" as const, text: value }], details };
}

export function registerIsolatedExtension(
  pi: CodebaseIndexExtensionAPI, schema: ExtensionSchemaBuilder, project: string, socket: string,
): CodebaseIndexSession {
  let client: IsolatedClient;
  try {
    client = new IsolatedClient(socket, project);
  } catch {
    throw new Error("Cannot enable native isolated OCBI: use canonical project and socket paths and start in the approved project on Linux x64.");
  }
  let lifecycle = new AbortController();
  // omp repairs additionalProperties errors by dropping the offending fields.
  // Constrain the names without that repair; the IPC parser also checks the payload.
  const noArguments = schema.Object({}, { maxProperties: 0 });

  function assertWorkspace(cwd: string): void {
    if (cwd !== project) throw new Error("The OCBI isolated registration does not match this workspace.");
  }

  async function call(tool: IsolatedRequest["tool"], args: unknown, signal: AbortSignal | undefined, cwd: string) {
    assertWorkspace(cwd);
    const requestSignal = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    try {
      return await client.call(tool, args, requestSignal);
    } catch (error: unknown) {
      if (error instanceof IsolatedClientError) {
        console.error(JSON.stringify({ event: "isolated_extension_error", tool, code: error.code }));
        throw error;
      }
      if (error instanceof z.ZodError) throw new Error("Unsupported isolated tool arguments.", { cause: error });
      if (requestSignal.aborted) throw new Error("Isolated request interrupted before submission.", { cause: error });
      throw new IsolatedClientError("rejected");
    }
  }

  pi.registerTool({
    name: TOOL_NAME.INDEX_STATUS,
    label: "Index Status",
    description: tools.index_status.description,
    parameters: noArguments,
    async execute(_id, args, signal, _onUpdate, ctx) {
      const status = statusResultSchema.safeParse(await call(TOOL_NAME.INDEX_STATUS, args, signal, ctx.cwd));
      if (!status.success) throw new Error("Isolated service returned an invalid status response.");
      const { state, indexedChunks, branch } = status.data;
      return text([
        "Source freshness: not checked",
        `Current branch: ${branch}`,
        `Active branch catalog state: ${state}`,
        `Active branch catalog chunks: ${indexedChunks.toLocaleString()}`,
      ].join("\n"), status.data);
    },
  });
  pi.registerTool({
    name: TOOL_NAME.INDEX_CODEBASE,
    label: "Index Codebase",
    description: tools.index_codebase.description,
    parameters: noArguments,
    async execute(_id, args, signal, _onUpdate, ctx) {
      const result = indexResultSchema.safeParse(await call(TOOL_NAME.INDEX_CODEBASE, args, signal, ctx.cwd));
      if (!result.success) throw new IsolatedClientError("unknown_outcome");
      const summary = formatIndexResult(result.data);
      if (result.data.outcome === "incomplete") throw new Error(summary);
      return text(summary, result.data);
    },
  });
  pi.registerTool({
    name: TOOL_NAME.CODEBASE_SEARCH,
    label: "Codebase Search",
    description: tools.codebase_search.description,
    parameters: schema.Object({
      query: schema.String({ minLength: 1, maxLength: 2048 }),
      limit: schema.Optional(schema.Integer({ minimum: 1, maximum: 12 })),
    }, { propertyNames: schema.Union([schema.Literal("query"), schema.Literal("limit")]) }),
    async execute(_id, args, signal, _onUpdate, ctx) {
      const result = searchReply.safeParse(await call(TOOL_NAME.CODEBASE_SEARCH, args, signal, ctx.cwd));
      if (!result.success) throw new Error("Isolated service returned an invalid search response.");
      const hits = result.data.results;
      const rendered = hits.map(({ name, filePath, startLine, endLine, score, content }, index) =>
        `[${index + 1}] ${name ? `"${name}" in ` : ""}${filePath}:${startLine}-${endLine} (similarity: ${(score * 100).toFixed(1)}%)\n\`\`\`\n${content}\n\`\`\``);
      return text(rendered.join("\n\n") || "No matching code found. Try a different query or run index_codebase first.", hits);
    },
  });

  pi.on("session_shutdown", async () => { lifecycle.abort(); });
  return {
    async prepare(cwd) {
      assertWorkspace(cwd);
      return GUIDANCE;
    },
    async switchSession() {
      lifecycle.abort();
      lifecycle = new AbortController();
    },
  };
}
