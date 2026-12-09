import type { ApprovedGitState } from "./git/index.js";
import type { IsolatedPolicy } from "./isolated/policy.js";
import type { IsolatedReply, IsolatedRequest } from "./isolated/protocol.js";

import { closeSync, chmodSync, lstatSync, unlinkSync } from "node:fs";
import { Socket } from "node:net";
import * as path from "node:path";

import { parseConfig } from "./config/schema.js";
import { Indexer } from "./indexer/index.js";
import { EnrolledPublicationError, EnrolledStore } from "./indexer/enrolled-store.js";
import { ApprovedSource, loadPolicy, readAllowedPeers } from "./isolated/policy.js";
import {
  assertLinuxX64, encodeFrame, MAX_REPLY_BYTES, MAX_REQUEST_BYTES, OPERATION_TIMEOUT_MS, readFrame, requestSchema,
} from "./isolated/protocol.js";
import { native } from "./native/binding.js";
import { Database } from "./native/database.js";

interface Credentials { pid: number; uid: number; gid: number }
interface AcceptedPeer extends Credentials { takeFd(): number }
interface Listener { accept(): Promise<AcceptedPeer | null>; stop(): void }

const MAX_SOCKETS = 8;
const FRAME_ADMISSION_MS = 3_000;
const rejected = { ok: false, error: "rejected" } as const;

function audit(event: string, peer?: Credentials, tool?: IsolatedRequest["tool"]): void {
  // stderr belongs to the service supervisor; no path, query, result or provider configuration.
  console.error(JSON.stringify({ event, ...peer, tool }));
}

function auditEnrollment(error: unknown): void {
  const reason = error instanceof EnrolledPublicationError ? error.reason : "enrolled_validation_failed";
  let action = "Use the enrolled writer only if prior backing verifies; otherwise stop the route and reprovision a separate store.";
  if (reason === "publication_changed_during_read") {
    action = "Retry the read; the store published a different verified revision while it ran.";
  } else if (reason === "unverified_publication_during_read") {
    action = "Check the catalog, fence and backing before retrying; no verified promotion was established.";
  } else if (reason === "incompatible_enrolled_contract") {
    action = "Restore the matching embedding contract or provision a separate store.";
  }
  console.error(JSON.stringify({
    event: "enrolled_publication_unavailable", reason,
    revision: error instanceof EnrolledPublicationError ? error.revision : null,
    attempt: error instanceof EnrolledPublicationError ? error.attempt : undefined,
    action,
  }));
}

function send(socket: Socket, reply: IsolatedReply): void {
  if (!socket.destroyed) socket.end(encodeFrame(reply, MAX_REPLY_BYTES), () => { socket.destroy(); });
}

function validateSchema9(store: string, uid: number): void {
  function inspect(name: string): boolean {
    try {
      const info = lstatSync(path.join(store, name));
      if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
        throw new Error("Unprotected backing artifact");
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  const database = inspect("codebase.db");
  for (const artifact of ["codebase.db-wal", "codebase.db-shm", "vectors", "vectors.meta.json", "inverted-index.json"]) {
    if (inspect(artifact) && !database) throw new Error("Backing artifacts without schema-9 catalog");
  }
  if (!database) return;
  const db = Database.openReadOnly(path.join(store, "codebase.db"));
  try {
    if (db.getMetadata("schema_version") !== "9") throw new Error("Only schema-9 catalogs are supported");
  } finally {
    db.close();
  }
}

async function execute(
  policy: IsolatedPolicy,
  request: IsolatedRequest,
  isolatedGit: ApprovedGitState,
  enrolledStore: EnrolledStore | undefined,
): Promise<Record<string, unknown>> {
  const config = parseConfig({
    scope: "global",
    embeddingProvider: "custom",
    customProvider: { ...policy.provider, concurrency: 1, timeoutMs: 15_000, requestIntervalMs: 0 },
    embeddingFallback: false,
    indexing: { autoGc: false, watchFiles: false, retries: 0, maxChunksPerFile: 40 },
    search: { contextLines: 0 },
    // Match the case-insensitive PDF extension used by document preparation.
    // Only the enrolled route selects these inputs; other globs stay case-sensitive.
    ...(enrolledStore ? { additionalInclude: ["**/*.{pdf,pdF,pDf,pDF,Pdf,PdF,PDf,PDF}"] } : {}),
  });
  const indexer = new Indexer(policy.projectRoot, config, "codex", {
    indexPath: policy.store,
    isolatedGit,
    enrolledStore,
  });
  const signal = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
  try {
    switch (request.tool) {
      case "index_status": return await indexer.withEnrolledRead(async () => {
        const status = await indexer.getStatus();
        if (!status.branchReadiness || status.migrationRequired || status.compatibility?.compatible === false ||
            (status.branchReadiness.state === "ready" && !status.indexed)) {
          throw new Error("Catalog is not readable or compatible");
        }
        const { state, activeCatalogChunkCount, registeredCatalog } = status.branchReadiness;
        return {
          state,
          indexed: status.indexed,
          indexedChunks: activeCatalogChunkCount,
          branch: status.currentBranch,
          currentBranch: status.currentBranch,
          freshness: "not_checked",
          branchReadiness: { state, activeCatalogChunkCount, registeredCatalog },
        };
      });
      case "index_codebase": {
        const { totalFiles, indexedChunks, existingChunks, removedChunks, failedChunks, parseFailures, skippedFiles } =
          await indexer.index(undefined, { signal });
        const incomplete = failedChunks > 0 || parseFailures.length > 0 || skippedFiles.some(({ reason }) => reason === "unreadable");
        return { outcome: incomplete ? "incomplete" : "complete", totalFiles, indexedChunks, existingChunks, removedChunks, failedChunks };
      }
      case "codebase_search": return await indexer.withEnrolledRead(async () => {
        const results = await indexer.search(request.arguments.query, request.arguments.limit ?? 8, { signal, filterByBranch: true });
        return { results: results.map(({ filePath, startLine, endLine, score, content, name }) => ({
          filePath: path.relative(policy.projectRoot, filePath), startLine, endLine, score, name, content: content.slice(0, 2048),
        })) };
      });
    }
  } finally {
    await indexer.close();
  }
}

export async function run(args: string[]): Promise<void> {
  assertLinuxX64();
  if (args.length !== 2 || args[0] !== "--policy" || !args[1]) {
    throw new Error("Usage: isolated-service --policy /absolute/admin-policy.json");
  }
  if (typeof native.PeerSocketListener !== "function") throw new Error("Packaged Linux SO_PEERCRED listener is unavailable");
  let policy: IsolatedPolicy;
  let source: ApprovedSource;
  let enrolled: EnrolledStore | undefined;
  try {
    policy = loadPolicy(args[1]);
    readAllowedPeers(policy);
    source = new ApprovedSource(policy);
    source.validate(true);
    if (policy.enrollment === 1) {
      enrolled = new EnrolledStore(policy.store, policy.provider.dimensions, (event) => {
        console.error(JSON.stringify({ event: "enrolled_publication", ...event }));
      });
      enrolled.inspect();
    } else {
      validateSchema9(policy.store, policy.serviceUid);
    }
  } catch (error) {
    if (enrolled || error instanceof EnrolledPublicationError) auditEnrollment(error);
    throw new Error("Invalid isolated service policy, source, or store layout", { cause: error });
  }
  // Repository content is data: constrain every later Git helper to administrator-controlled
  // configuration, so repository-owned .git/config cannot supply executable drivers or hooks.
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  const gitConfigOverrides: Array<[string, string]> = [
    ["core.fsmonitor", "false"],
    ["core.hooksPath", "/dev/null"],
    ["core.attributesFile", "/dev/null"],
    ["gc.auto", "0"],
  ];
  process.env.GIT_CONFIG_COUNT = String(gitConfigOverrides.length);
  for (const [index, [key, value]] of gitConfigOverrides.entries()) {
    process.env[`GIT_CONFIG_KEY_${index}`] = key;
    process.env[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  process.umask(0o077);
  process.env.TMPDIR = policy.scratch;
  const listener: Listener = new native.PeerSocketListener(policy.socket);
  const sessions = new Map<Socket, Credentials>();
  let active: Promise<void> | undefined;
  let stopping = false;
  let revocations: NodeJS.Timeout | undefined;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    listener.stop();
    for (const socket of sessions.keys()) socket.destroy();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  function authorized(peer: Credentials): boolean {
    try {
      return readAllowedPeers(policy).has(peer.uid);
    } catch {
      audit("peer_policy_unavailable", peer);
      return false;
    }
  }

  async function handle(socket: Socket, peer: Credentials, deadline: number): Promise<void> {
    if (!authorized(peer)) {
      audit("peer_denied", peer);
      send(socket, rejected);
      return;
    }
    socket.write("{\"ready\":true}\n");
    let input: unknown;
    try {
      input = await readFrame(socket, MAX_REQUEST_BYTES, deadline);
    } catch {
      audit("frame_rejected", peer);
      socket.destroy();
      return;
    }
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success || parsed.data.project !== policy.projectRoot) {
      audit("request_rejected", peer);
      send(socket, rejected);
      return;
    }
    if (!authorized(peer)) {
      audit("peer_denied", peer);
      send(socket, rejected);
      return;
    }
    if (active) {
      send(socket, { ok: false, error: "busy" });
      return;
    }
    if (stopping || socket.destroyed) return;
    const request = parsed.data;
    let git: ApprovedGitState;
    try {
      git = source.validate(request.tool !== "index_status");
    } catch {
      audit("layout_rejected", peer, request.tool);
      send(socket, rejected);
      return;
    }
    try {
      if (enrolled) enrolled.inspect();
      else validateSchema9(policy.store, policy.serviceUid);
    } catch (error) {
      if (enrolled) auditEnrollment(error);
      audit("storage_unavailable", peer, request.tool);
      send(socket, { ok: false, error: "unavailable" });
      return;
    }
    if (!authorized(peer)) {
      audit("peer_denied", peer);
      send(socket, rejected);
      return;
    }
    socket.setTimeout(OPERATION_TIMEOUT_MS + 2_000, () => { socket.destroy(); });
    audit("dispatch", peer, request.tool);
    const work = (async (): Promise<void> => {
      let reply: IsolatedReply;
      try {
        reply = { ok: true, result: await execute(policy, request, git, enrolled) };
        audit("operation_completed", peer, request.tool);
      } catch (error) {
        if (enrolled) auditEnrollment(error);
        audit("operation_failed", peer, request.tool);
        reply = { ok: false, error: request.tool === "index_codebase" ? "unknown_outcome" : "unavailable" };
      }
      if (authorized(peer)) send(socket, reply);
      else {
        audit("peer_revoked", peer, request.tool);
        socket.destroy();
      }
    })();
    active = work;
    try {
      await work;
    } finally {
      active = undefined;
    }
  }

  try {
    chmodSync(policy.socket, 0o660);
    audit("service_ready");
    revocations = setInterval(() => {
      if (sessions.size === 0) return;
      for (const [socket, peer] of sessions) {
        if (!authorized(peer)) {
          audit("peer_revoked", peer);
          socket.destroy();
        }
      }
    }, 1_000);
    revocations.unref();
    while (!stopping) {
      const accepted = await listener.accept();
      if (!accepted) break;
      const deadline = performance.now() + FRAME_ADMISSION_MS;
      const peer: Credentials = { uid: accepted.uid, gid: accepted.gid, pid: accepted.pid };
      const fd = accepted.takeFd();
      let socket: Socket;
      try {
        socket = new Socket({ fd, readable: true, writable: true });
      } catch {
        closeSync(fd);
        audit("connection_failed", peer);
        continue;
      }
      socket.on("error", () => { socket.destroy(); });
      if (stopping || sessions.size >= MAX_SOCKETS) {
        socket.destroy();
        continue;
      }
      sessions.set(socket, peer);
      socket.once("close", () => { sessions.delete(socket); });
      void handle(socket, peer, deadline).catch(() => {
        audit("connection_failed", peer);
        socket.destroy();
      });
    }
  } finally {
    stop();
    clearInterval(revocations);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    unlinkSync(policy.socket);
    await active;
  }
}
