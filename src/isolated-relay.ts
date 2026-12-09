import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { MCP_SERVER_CURRENT_NAME } from "./identity-catalog.js";
import { IsolatedClient, IsolatedClientError } from "./isolated/client.js";
import { formatIndexResult, indexResultSchema, requestSchema, tools } from "./isolated/protocol.js";
import { getPackageVersion } from "./package-metadata.js";

export async function run(args: string[]): Promise<void> {
  const [socketFlag, socket, projectFlag, project] = args;
  if (args.length !== 4 || socketFlag !== "--socket" || projectFlag !== "--project" || !socket || !project) {
    throw new Error("Usage: isolated-relay --socket /absolute/socket --project /absolute/project");
  }
  const client = new IsolatedClient(socket, project);
  const server = new Server({ name: MCP_SERVER_CURRENT_NAME, version: getPackageVersion() }, {
    capabilities: { tools: {} },
    instructions: "Use index_status for stored catalog status (not freshness), index_codebase explicitly after edits, and codebase_search within this project. No local execution or fallback.",
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, { description, input }]) => ({
      name, description, inputSchema: { ...z.toJSONSchema(input, { target: "draft-7" }), type: "object" },
    })),
  }));
  const shutdown = new AbortController();
  server.onclose = () => shutdown.abort();
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const request = requestSchema.safeParse({ version: 1, project, tool: params.name, arguments: params.arguments ?? {} });
    if (!request.success) return { isError: true, content: [{ type: "text", text: "Unsupported isolated tool or arguments." }] };
    try {
      const result = await client.call(request.data.tool, request.data.arguments, AbortSignal.any([signal, shutdown.signal]));
      if (request.data.tool === "index_codebase") {
        const index = indexResultSchema.safeParse(result);
        if (!index.success) throw new IsolatedClientError("unknown_outcome");
        if (index.data.outcome === "incomplete") {
          return {
            isError: true,
            content: [{ type: "text", text: formatIndexResult(index.data) }],
            structuredContent: index.data,
          };
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      const failure = error instanceof IsolatedClientError ? error : new IsolatedClientError("rejected");
      console.error(JSON.stringify({ event: "isolated_relay_error", tool: request.data.tool, code: failure.code }));
      return { isError: true, content: [{ type: "text", text: failure.message }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
