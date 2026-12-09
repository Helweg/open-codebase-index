import { Type } from "typebox";

import {
  registerCodebaseIndexSession,
  type CodebaseIndexExtensionAPI,
  type ExtensionSchemaBuilder,
} from "../shared/extension-core.js";

/**
 * omp (oh-my-pi) implements the pi extension contract, so this wrapper registers
 * the shared core and pi-compatible `.codebase-index/` storage. omp exposes its
 * TypeBox-style builder as the namespace `pi.typebox` (`{ Type, default }`);
 * prefer `pi.typebox.Type` so parameter schemas come from the host, falling back
 * to this package's builder when the host exposes none.
 */
export type OmpExtensionAPI = CodebaseIndexExtensionAPI & {
  typebox?: { Type?: ExtensionSchemaBuilder };
  on(event: "session_switch", handler: () => Promise<void>): void;
  on(
    event: "before_agent_start",
    handler: (event: { systemPrompt: string[] }, ctx: { cwd: string }) => Promise<{ systemPrompt: string[] }>,
  ): void;
};

export default function codebaseIndexOmpExtension(pi: OmpExtensionAPI): void {
  const session = registerCodebaseIndexSession(pi, pi.typebox?.Type ?? Type, true);
  if (!session) return;
  if (session.switchSession) pi.on("session_switch", session.switchSession);
  pi.on("before_agent_start", async (event, ctx) => {
    return { systemPrompt: [...event.systemPrompt, await session.prepare(ctx.cwd)] };
  });
}
