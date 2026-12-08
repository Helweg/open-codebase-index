import type { IsolatedRequest } from "./protocol.js";

import { lstatSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { once } from "node:events";
import * as path from "node:path";
import {
  assertLinuxX64, canonicalPathSyntax, encodeFrame, MAX_REPLY_BYTES, MAX_REQUEST_BYTES,
  OPERATION_TIMEOUT_MS, readFrame, replySchema, requestSchema,
} from "./protocol.js";

export class IsolatedClientError extends Error {
  constructor(readonly code: "outage" | "rejected" | "busy" | "unavailable" | "unknown_outcome") {
    super(code === "unknown_outcome"
      ? "Isolated indexing outcome is unknown. Check catalog status before deciding whether to index again."
      : code === "busy" ? "Isolated service is busy."
        : "Isolated service request unavailable or rejected.");
  }
}

export class IsolatedClient {
  private active = false;

  constructor(private readonly socketPath: string, private readonly project: string) {
    assertLinuxX64();
    if (!canonicalPathSyntax(socketPath) || Buffer.byteLength(socketPath) > 107 ||
        !canonicalPathSyntax(project) || realpathSync(project) !== project || realpathSync(process.cwd()) !== project) {
      throw new Error("Isolated relay requires a canonical socket and the explicitly registered project as cwd.");
    }
  }

  async call(tool: IsolatedRequest["tool"], args: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const request = requestSchema.parse({ version: 1, project: this.project, tool, arguments: args });
    if (this.active) throw new IsolatedClientError("busy");
    if (realpathSync(process.cwd()) !== this.project) throw new IsolatedClientError("rejected");
    signal.throwIfAborted();
    // Reject redirects without requiring the endpoint itself to exist during startup.
    let ancestor = path.dirname(this.socketPath);
    try {
      while (ancestor !== "/") {
        const info = lstatSync(ancestor);
        if (!info.isDirectory() || (info.mode & 0o022) !== 0 || info.uid === process.getuid?.()) {
          throw new IsolatedClientError("rejected");
        }
        ancestor = path.dirname(ancestor);
      }
      if (!lstatSync(this.socketPath).isSocket()) throw new IsolatedClientError("rejected");
    } catch (error) {
      if (error instanceof IsolatedClientError) throw error;
      throw new IsolatedClientError("outage");
    }

    this.active = true;
    const socket = createConnection(this.socketPath);
    socket.on("error", () => { socket.destroy(); });
    const connected = once(socket, "connect", { signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]) });
    const cancel = (): void => { socket.destroy(); };
    let submitted = false;
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await connected;
      signal.throwIfAborted();
      socket.setTimeout(3_000, cancel);
      const greeting = await readFrame(socket, MAX_REPLY_BYTES);
      if (typeof greeting !== "object" || greeting === null || !("ready" in greeting) || greeting.ready !== true) {
        const denied = replySchema.safeParse(greeting);
        if (denied.success && !denied.data.ok) throw new IsolatedClientError(denied.data.error);
        throw new IsolatedClientError("outage");
      }
      socket.setTimeout(OPERATION_TIMEOUT_MS + 5_000);
      const frame = encodeFrame(request, MAX_REQUEST_BYTES);
      const reply = readFrame(socket, MAX_REPLY_BYTES);
      submitted = true;
      socket.write(frame);
      const response = replySchema.parse(await reply);
      if (!response.ok) throw new IsolatedClientError(response.error);
      return response.result;
    } catch (error) {
      if (error instanceof IsolatedClientError) throw error;
      throw new IsolatedClientError(submitted && tool === "index_codebase" ? "unknown_outcome" : "outage");
    } finally {
      signal.removeEventListener("abort", cancel);
      socket.destroy();
      this.active = false;
    }
  }
}
