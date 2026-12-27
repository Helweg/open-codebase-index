# Isolated Linux service: MCP, direct CLI and native Pi/omp

The opt-in route uses one local Unix socket per project and only `index_status`, `index_codebase`, and `codebase_search`. It does not initialize an index on the client, load repository OCBI configuration, start a watcher, retry interrupted requests, or fall back to standalone execution. Status reports the stored catalog, not source freshness; index explicitly after publishing source edits.

This route targets Linux x64. Local fixture evidence on emulated Debian Linux x64 does not establish support on native hardware, other distributions or runtime versions, OpenCode native plugins, or the complete isolation/rollback matrix in #575.

## Administrator provisioning

- Use a pinned package and Node executable installed at administrator-owned locations, with a clean environment and a dedicated non-login UID. Do not execute a download, an `npx` resolution, or a program from the checkout when starting the service. Start it as its service UID, not root. Configure the service supervisor to capture its stderr into administrator-protected storage. No client should be able to launch or administer the service.
- Prepare a canonical, root-owned checkout, including all ancestors. Neither the service nor the clients may write the source or Git metadata. There must be no symbolic links, hard-linked files, nested repositories, special files, or unapproved mounts. For locally cloned repositories use `git clone --no-hardlinks`. Supply the actual ordinary `.git` directory or the linked checkout's actual common `.git`, including `.git/worktrees/<name>` with reciprocal `gitdir` and `commondir` metadata. Do not repoint links, replace roots, mount content into the selection, or change source while an operation is active. For replacement or maintenance, stop the endpoint, publish the approved source and metadata, and start it again. Administrators are trusted not to rename or remount approved paths during service operation.
- Store and scratch are precreated, disjoint directories owned by the service UID, mode `0700`, under root-owned parents. Without enrollment, use a dedicated empty store or an already provisioned schema-9 shared store; never point the service at user-writable legacy stores. Shared projects use the same service UID and embedding identity, disjoint approved source roots, and separate sockets. Protect all backing artifacts and do not co-locate other applications under the service UID.
- Create a dedicated runtime directory under administrator-controlled parents. The service UID owns it, with no group/other writes; use a setgid directory and a dedicated socket group where appropriate. The service binds one filesystem socket and sets mode `0660`. Grant directory traversal and socket group access only where necessary. Socket permissions are additional restrictions; the service checks Linux `SO_PEERCRED` and a separate administrator allowlist for each request. Policy changes may close in-flight connections; they do not prove cancellation of an already accepted write.
- Store the policy in a root-owned regular file with no other bits and no group writes (for example `root:<private service group>` mode `0640`). Use a private policy read group separate from the socket access group when the provider uses credentials. Keep the UID allowlist in a separate root-owned, non-symlink file under root-owned directories, e.g. `[21002,21004]`. Replace that file atomically for grants or revocation; an unreadable or invalid list denies access. Authorized UIDs must be entitled to all content in their approved project.

Example policy (replace paths and the provider, and protect any `apiKey`):

```json
{
  "serviceUid": 21001,
  "projectRoot": "/srv/ocbi-source/project",
  "gitCommonDir": "/srv/ocbi-source/project/.git",
  "store": "/var/lib/ocbi/isolated-store",
  "scratch": "/var/lib/ocbi/isolated-scratch",
  "socket": "/run/ocbi/project/index.sock",
  "allowedPeers": "/etc/ocbi/project-peers.json",
  "provider": { "baseUrl": "http://127.0.0.1:8080/v1", "model": "operator-model", "dimensions": 768 }
}
```

As service UID, using the package's installed executable:

```sh
/opt/ocbi/bin/open-codebase-index-mcp isolated-service --policy /etc/ocbi/project.json
```

The `open-codebase-index` package also accepts the `opencode-codebase-index-mcp` executable name. Run a single listener per endpoint. Restart on changes to the fixed service policy; after an abnormal exit, the administrator must verify no listener owns a stale socket before removing it. Service receipts distinguish peer denial, malformed requests, layout rejection, and dispatched outcomes. Relay stderr distinguishes endpoint outage from a rejected request without exposing policy or credentials. A lost response after submitting indexing may mean an unknown outcome, not a cancellation or a safe retry.

## Enroll a separate schema-10 store

Leave `enrollment` absent for the existing schema-9 route. To opt in, first drain the legacy writer and verify a quiesced backup of the schema-9 catalog and its backing, including retry and hash sidecars. Keep the original and the verified backup unchanged. Do not copy any of those files into the new store.

Provision a new empty service-owned `0700` directory and set `"enrollment": 1` and the new `store` in the protected service policy. Keep the dedicated service UID, the trusted installed executable, the private scratch directory, the peer allowlist, and the same approved Git/source access. Verify that neither legacy nor client UIDs can read, write or create files through the provisioned path or alternate mounts. Projects sharing the enrolled store still use separate endpoints, disjoint source roots and the same embedding contract. The first ordinary index creates schema 10 and builds evidence from the selected source. Unknown enrollment versions and existing legacy or incomplete catalog formats are not upgraded.

Status still reports branch catalog readiness, not source freshness. Index normally to reconcile the selected files; this retries only that project and branch's matching work. An interrupted writer with intact prior backing may be followed by ordinary indexing under the same lease rules. If the protected diagnostic reports unverified backing, stop the route and preserve the store for inspection; do not delete the fence, repair files by hand, or run a legacy writer. Reprovision a separate store and reprocess approved source if recovery cannot establish the previous publication.

Enrolled routes also select extracted PDF inputs regardless of extension case; the schema-9 route keeps its existing selected inputs. An embedding the store cannot score at its stored precision is not published and stays that project's retryable failure.

The protected `enrolled_publication_unavailable` diagnostic with reason `incompatible_enrolled_contract` identifies the loaded committed revision; restore the matching embedding contract or provision a separate store. `publication_changed_during_read` means a different verified revision replaced the one that read loaded: retry the read. `dirty_publication` identifies an in-flight dirty fence; `unverified_publication_during_read` means final verification did not establish a safe observation. Neither establishes a verified promotion. The routed error is never a partial result.

To roll back, revoke admission, wait for the service writer to stop, and remove the isolated registration. Restore the previous standalone registration and the untouched schema-9 store or a verified writable copy of its snapshot. Check old retrieval, index a fresh file, then check its retrieval. Never copy back enrolled data, open schema 10 with a legacy executable, or share the service UID with a legacy writer.

## Codex and generic stdio registration

Register only the opted-in OCBI endpoint for this session. Disable any other MCP registration or standalone plugin for OCBI before enabling the route. Require the exact approved project as cwd and in the relay arguments; create a separate registration for a different endpoint and project. The explicit `cwd` is a registration setting, not a later workspace switch.

```toml
[mcp_servers.isolated_ocbi]
command = "/opt/ocbi/bin/open-codebase-index-mcp"
args = ["isolated-relay", "--socket", "/run/ocbi/project/index.sock", "--project", "/srv/ocbi-source/project"]
cwd = "/srv/ocbi-source/project"
required = true
```

For generic command-based MCP use the same executable, argv and cwd with newline-delimited JSON-RPC over stdio. The relay never starts the service. Do not pass standalone flags, paths, branch selectors, `force`, or `checkFreshness` to the tools. Search accepts a query and optional limit (1–12); index and status accept no options.

### Claude Code

From the exact approved project, register the endpoint explicitly in local scope:

```sh
cd /srv/ocbi-source/project
claude mcp add -s local isolated_ocbi -- /opt/ocbi/bin/open-codebase-index-mcp \
  isolated-relay --socket /run/ocbi/project/index.sock --project "$PWD"
claude mcp list
```

Verify the entry is connected in this project and absent in another. A checked-in `.mcp.json` entry that Claude reports as pending is not an approved registration; do not enable automatic project approvals or keep a duplicate entry. Review the displayed command, socket and project before approving any project-scoped registration. To opt out, run `claude mcp remove -s local isolated_ocbi` from the same project and remove or leave unapproved any project-scoped isolated entry.

### Jcode

In the intended Jcode profile (`~/.jcode/mcp.json` or `$JCODE_HOME/mcp.json`), merge a separate, non-shared registration for each approved project. Do not derive `--project` or `--socket` from the session cwd.

```json
{
  "servers": {
    "project_isolated_ocbi": {
      "type": "stdio",
      "command": "/opt/ocbi/bin/open-codebase-index-mcp",
      "args": ["isolated-relay", "--socket", "/run/ocbi/project/index.sock", "--project", "/srv/ocbi-source/project"],
      "shared": false
    }
  }
}
```

Use `JCODE_DISABLE_CLAUDE_MCP=1` in the isolated profile if Claude MCP imports would duplicate OCBI. Restart Jcode in the approved root and check `jcode mcp list --json`. A registration for another project may be listed, but must not connect there. To opt out, remove the fixed registrations, restore any previous import settings and restart Jcode.

### omp MCP

Merge the following into the chosen `.omp/mcp.json` (project) or `~/.omp/agent/mcp.json` (user). Disable any other OCBI MCP entry for the session, including automatically imported portable registrations.

```json
{
  "mcpServers": {
    "isolated_ocbi": {
      "command": "/opt/ocbi/bin/open-codebase-index-mcp",
      "args": ["isolated-relay", "--socket", "/run/ocbi/project/index.sock", "--project", "/srv/ocbi-source/project"]
    }
  }
}
```

Start omp from the approved root with `OCBI_ISOLATED_MODE=mcp` and neither native selector set. To opt out, remove this registration, restore the previous MCP settings, unset `OCBI_ISOLATED_MODE` and restart.

## Direct CLI

Both `ocbi` and `cbi` from either package identity accept the same explicit selectors. Pass the administrator-approved canonical absolute project and socket paths. Run each command from the exact project root, not a subdirectory or a neighboring checkout.

```sh
cd /srv/ocbi-source/project
ocbi status --isolated-project "$PWD" --isolated-socket /run/ocbi/project/index.sock --json
ocbi index --isolated-project "$PWD" --isolated-socket /run/ocbi/project/index.sock
cbi search 'retry logic' --limit 5 --isolated-project "$PWD" --isolated-socket /run/ocbi/project/index.sock
```

Status supports text and JSON: `indexed`, `branchReadiness` (`state`, `activeCatalogChunkCount`, `registeredCatalog`), `state`, `indexedChunks`, `branch`, `currentBranch` (the same validated branch as `branch`), and `freshness: "not_checked"`. It does not disclose standalone provider or storage details. Index and search retain text output. Search takes one query and an optional limit of 1–12 (default 5), and returns project-relative locations. The client rejects local selectors (`--project`, `--host`, `--config`), freshness checks, force, estimate/dry-run, verbose indexing and other commands in isolated mode.

An invalid route or failed request exits nonzero and writes the error to stderr, not an empty or successful result to stdout. Indexing is never automatically retried; if the response is lost after submission, check catalog status before deciding whether to index again.

A healthy search with no hits is successful; a required embedding request that fails returns unavailability, not a keyword-only or empty result. An index that returns with failed embeddings, unreadable source files, or parse or document extraction failures is **incomplete**, not an unknown outcome. The CLI exits nonzero, native and MCP tools report an error, and all report processed files and new, unchanged, removed and failed-to-embed chunk counts. Read, parse and extraction failures can produce an incomplete result even when zero chunks failed to embed. Some writes may have been committed.

## Native Pi and omp

Install the normal Pi or omp extension from either package identity. From the exact approved project root, launch the host with an administrator-approved endpoint in the trusted launch environment:

```sh
OCBI_ISOLATED_MODE=native \
OCBI_ISOLATED_PROJECT=/srv/ocbi-source/project \
OCBI_ISOLATED_SOCKET=/run/ocbi/project/index.sock \
pi
```

Use the same environment with `omp` for native tools. Do not configure a second OCBI MCP registration in that launch. The extension exposes only `index_status`, `index_codebase`, and `codebase_search`. Status and index accept no options. Search takes a nonempty query (up to 2048 characters) and an optional limit of 1–12. Index explicitly after edits; the route provides final results rather than partial indexing updates. Cancellation or disconnect after submitting an index can report an unknown outcome; check catalog status before deciding whether to index again.

To use the isolated MCP registration in omp instead, launch with `OCBI_ISOLATED_MODE=mcp` and omit `OCBI_ISOLATED_PROJECT` and `OCBI_ISOLATED_SOCKET`. This explicit choice leaves the native extension installed but registers no native OCBI tools or hooks; keep exactly one OCBI MCP registration for the session. With none of these environment variables set, both native hosts keep their standalone behavior. Do not switch a running routed host to a different project; launch again with the matching registration.

## Opt out

For Codex, remove `[mcp_servers.isolated_ocbi]` from the launch profile and start a new session. For generic stdio clients, remove the matching command registration; for Claude Code, Jcode and omp MCP, follow the host-specific steps above. For direct CLI, stop passing both isolated selectors; for native Pi/omp, unset all three route variables and restart. Revoke the allowed UIDs and stop the service. Restore the original client configuration and a verified untouched or restored writable schema-9 standalone store. Do not copy service-only changes back into the legacy store or grant clients raw access. The packaged MCP seam fixture in `tests/isolated-packaged.py` uses separate UIDs, a pinned Codex executable and a deterministic loopback provider in a network-disabled Linux container; it does not exercise released older writers.
