import type { Stats } from "node:fs";
import type { ApprovedGitState } from "../git/index.js";

import { lstatSync, opendirSync, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { z } from "zod";

import { readApprovedGitState } from "../git/index.js";
import { canonicalPathSyntax } from "./protocol.js";

const absolutePath = z.string().max(4096).refine(canonicalPathSyntax);
const uid = z.number().int().min(1).max(0xffff_fffe);
const policySchema = z.strictObject({
  serviceUid: uid,
  projectRoot: absolutePath,
  gitCommonDir: absolutePath,
  store: absolutePath,
  scratch: absolutePath,
  socket: absolutePath.refine((value) => Buffer.byteLength(value) <= 107),
  allowedPeers: absolutePath,
  enrollment: z.literal(1).optional(),
  provider: z.strictObject({
    baseUrl: z.url().refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash &&
        (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)));
    }),
    model: z.string().min(1).max(128),
    dimensions: z.number().int().min(1).max(4096),
    apiKey: z.string().min(1).max(4096).optional(),
  }),
});
export type IsolatedPolicy = z.infer<typeof policySchema>;
const peerSchema = z.array(uid).max(256);
const MAX_ENTRIES = 25_000;
const MAX_TREE_BYTES = 2 * 1024 ** 3;

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + "/");
}

function administratorDirectory(directory: string): Stats {
  if (!canonicalPathSyntax(directory)) throw new Error("Noncanonical provisioned directory");
  if (directory !== "/") administratorDirectory(path.dirname(directory));
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
    throw new Error("Provisioned directory is not protected by an administrator");
  }
  return info;
}

function readAdministratorFile(file: string, maxBytes: number, privateFile = false): string {
  administratorDirectory(path.dirname(file));
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== 0 || (info.mode & (privateFile ? 0o027 : 0o022)) !== 0 || info.size > maxBytes) {
    throw new Error("Invalid administrator policy file");
  }
  return readFileSync(file, "utf8");
}

export function loadPolicy(file: string): IsolatedPolicy {
  if (!canonicalPathSyntax(file)) throw new Error("Expected a canonical absolute service policy file");
  const policy = policySchema.parse(JSON.parse(readAdministratorFile(file, 16_384, true)));
  if (process.getuid?.() !== policy.serviceUid || process.geteuid?.() !== policy.serviceUid) {
    throw new Error("Run only as the provisioned unprivileged service UID");
  }
  if (policy.enrollment === 1) {
    for (const executable of [process.execPath, process.argv[1]]) {
      if (!executable) throw new Error("Missing enrolled service executable");
      administratorDirectory(path.dirname(executable));
      const target = realpathSync(executable);
      administratorDirectory(path.dirname(target));
      const info = lstatSync(target);
      if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o022) !== 0) {
        throw new Error("Enrolled service executable is not administrator-controlled");
      }
    }
  }
  const runtime = path.dirname(policy.socket);
  const protectedRoots = [policy.projectRoot, policy.gitCommonDir];
  const writableRoots = [policy.store, policy.scratch, runtime];
  for (const [i, directory] of writableRoots.entries()) {
    administratorDirectory(path.dirname(directory));
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== policy.serviceUid || (info.mode & (directory === runtime ? 0o022 : 0o077)) !== 0) {
      throw new Error("Invalid isolated service directory owner or permissions");
    }
    if ([...protectedRoots, ...writableRoots.slice(i + 1)].some((root) => within(directory, root) || within(root, directory))) {
      throw new Error("Source, metadata, runtime, store and scratch overlap");
    }
  }
  return policy;
}

export function readAllowedPeers(policy: IsolatedPolicy): Set<number> {
  const peers = peerSchema.parse(JSON.parse(readAdministratorFile(policy.allowedPeers, 4_096)));
  if (peers.includes(policy.serviceUid)) throw new Error("Peer policy must exclude the service UID");
  return new Set(peers);
}

export class ApprovedSource {
  private readonly rootIdentity: string;
  private readonly gitIdentity: string;
  private worktreeGitDir: { path: string; identity: string } | undefined;

  constructor(private readonly policy: IsolatedPolicy) {
    const root = administratorDirectory(policy.projectRoot);
    const git = administratorDirectory(policy.gitCommonDir);
    if (policy.projectRoot === "/" || path.basename(policy.gitCommonDir) !== ".git") throw new Error("Invalid Git source layout");
    this.rootIdentity = `${root.dev}:${root.ino}`;
    this.gitIdentity = `${git.dev}:${git.ino}`;
  }

  validate(scanSource: boolean): ApprovedGitState {
    const { projectRoot, gitCommonDir } = this.policy;
    const root = administratorDirectory(projectRoot);
    const git = administratorDirectory(gitCommonDir);
    if (`${root.dev}:${root.ino}` !== this.rootIdentity || `${git.dev}:${git.ino}` !== this.gitIdentity) {
      throw new Error("Approved source or Git directory was replaced; stop and reprovision the endpoint");
    }
    let entries = 0;
    let bytes = 0;
    function check(candidate: string, dev: number): Stats {
      const info = lstatSync(candidate);
      if (++entries > MAX_ENTRIES || info.dev !== dev || info.uid !== 0 || (info.mode & 0o022) !== 0 ||
          !(info.isDirectory() || (info.isFile() && info.nlink === 1)) ||
          (info.isFile() && (bytes += info.size) > MAX_TREE_BYTES)) {
        throw new Error("Unapproved type, owner, link, mount or size in source or Git metadata");
      }
      return info;
    }
    function walk(directory: string, dev: number, source: boolean, depth = 0): void {
      if (depth > 64) throw new Error("Approved tree is too deep");
      const dir = opendirSync(directory);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          if (source && entry.name === ".git") {
            if (depth !== 0) throw new Error("Nested Git source is not part of this approval");
            continue;
          }
          if (!canonicalPathSyntax(path.join(directory, entry.name))) throw new Error("Invalid source filename");
          const candidate = path.join(directory, entry.name);
          if (check(candidate, dev).isDirectory()) walk(candidate, dev, source, depth + 1);
        }
      } finally {
        dir.closeSync();
      }
    }
    function pointer(file: string, dev: number): string {
      const info = check(file, dev);
      if (!info.isFile() || info.size > 4096) throw new Error("Invalid Git pointer");
      return readFileSync(file, "utf8").trim();
    }
    const marker = path.join(projectRoot, ".git");
    const markerInfo = check(marker, root.dev);
    let gitDir = gitCommonDir;
    if (markerInfo.isDirectory()) {
      if (marker !== gitCommonDir) throw new Error("Ordinary Git metadata does not match approval");
      // An ordinary checkout must not be redirected by Git's commondir file.
      try {
        lstatSync(path.join(gitDir, "commondir"));
        throw new Error("Unexpected ordinary Git commondir");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    } else {
      const match = /^gitdir: (.+)$/u.exec(pointer(marker, root.dev));
      if (!match) throw new Error("Invalid linked Git marker");
      gitDir = path.resolve(projectRoot, match[1]);
      const registeredWorktrees = path.join(gitCommonDir, "worktrees");
      if (path.dirname(gitDir) !== registeredWorktrees || !canonicalPathSyntax(gitDir) ||
          !check(registeredWorktrees, git.dev).isDirectory() || !check(gitDir, git.dev).isDirectory() ||
          path.resolve(gitDir, pointer(path.join(gitDir, "commondir"), git.dev)) !== gitCommonDir ||
          path.resolve(gitDir, pointer(path.join(gitDir, "gitdir"), git.dev)) !== marker) {
        throw new Error("Linked Git metadata does not match approval");
      }
    }
    const metadata = check(gitDir, git.dev);
    const identity = `${metadata.dev}:${metadata.ino}`;
    if (this.worktreeGitDir && (this.worktreeGitDir.path !== gitDir || this.worktreeGitDir.identity !== identity)) {
      throw new Error("Approved worktree Git directory was replaced; stop and reprovision the endpoint");
    }
    const head = pointer(path.join(gitDir, "HEAD"), git.dev);
    const ref = /^ref: refs\/heads\/([A-Za-z0-9._/-]+)$/u.exec(head);
    if (!/^[\da-f]{40}$/iu.test(head) &&
        (!ref || ref[1].split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock") || part.includes("..")))) {
      throw new Error("Invalid Git HEAD");
    }
    walk(gitCommonDir, git.dev, false);
    if (scanSource) walk(projectRoot, root.dev, true);
    this.worktreeGitDir ??= { path: gitDir, identity };
    return readApprovedGitState(head, gitCommonDir);
  }
}
