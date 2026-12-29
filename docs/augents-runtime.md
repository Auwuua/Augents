# Augent runtime features

See the [Augent settings example](fixtures/augents-settings.example.json) for
the deployment-facing configuration shape, and the [multi-Augent deployment guide](augents-deployment.md) for the launcher and migration. The launcher compiles the two user settings files and private enrollment bindings into Host routing and permissions.

| Feature | Default | Behavior |
| --- | --- | --- |
| `schedule_checkin` | Deployment choice | Allow [Observations](augents-observations.md) check-ins. |
| `observations_controller` | Off | Permit bounded edits to the Augent’s own routine settings, if its schedule is enabled. |
| `workspace` | Off | Read/write access to its own workspace. |
| `sync_files` | Off | Read-only copies of the user's selected file references. |
| `atl` | Off | Scoped ATL queries and logging; caretaker only. |
| `calendar` | Off | Scoped queries of that Augent's own authorized Calendar reader. |
| `augent_notes` | On | Enable one Markdown working note per Augent. |
| `self_awaken` | On | Enable one-time wakes for the configured private session. |
| `nanoclaw_memory` | Off | Enable the separate, scoped NanoClaw structured-memory tools. |
| `web_search` | `provider` | Use provider search; `off` disables search, and `nanoclaw` uses an already configured Tavily MCP instead of Codex search. It does not install Tavily or grant access. |

The Augents tools use the separate local stdio MCP server `augents`. NanoClaw
tools, including optional structured memory, stay on `nanoclaw`. Each Augents
feature exposes its own tool set; if none is enabled there is no `augents`
server. Codex qualifies the tool names with `mcp__augents__`.

- Working notes: `working_note_read` returns the note and its Host-maintained
  `updatedAt`. `working_note_patch` takes a Codex-style patch scoped to
  `working-note.md`. A stale or ambiguous match fails without a partial write.
- Self-awaken: `schedule_wake` takes `scheduledFor`, `content` and optional
  `expiresAt`. Use ISO 8601 with an explicit offset or `Z`; omitting
  `expiresAt` means no expiry. List pending wakes with `list_wakes`, and
  cancel one by ID with `cancel_wake`. The Host persists the queue and
  dispatches eligible wakes to the original private session. The event has
  `source: "augent-scheduler"` and `event: "self-awaken"`; its purpose is
  described in the content, not an `eventType` field.

The deployment may select a Codex model, reasoning effort, and context window
via `model_params` without changing the provider's compaction threshold.
The generic launcher combines each Augent's private `persona.md` and the shared English [`augent-instructions.md`](../templates/augents/augent-instructions.md) into
`instructions.prepend.md`. When the combined text starts with `# Persona`
and includes a top-level `# Augent Instructions`, both headings are kept
before the NanoClaw runtime contract, without another wrapper. Older
standing instructions still receive the `# Augent Instructions` wrapper.
Edit the Augent's own persona, not the generated `AGENTS.md`; the Host
rebuilds it at runner startup. Feature-specific tool instructions load separately.
Keep live credentials, bindings, notes, and transcripts out of the Framework
checkout.

## Filesystem and workspace tools

The Augents container build installs the pinned stdio server from its lockfile.
Rebuild the agent image to include it. For an existing image that cannot be
rebuilt yet, install the same dependency in the assembled runner source:
`npm ci --ignore-scripts --prefix container/agent-runner/src/filesystem-mcp`.
The Host derives `NANOCLAW_AUGENT_WORKSPACE` and
`NANOCLAW_AUGENT_SYNC_FILES` for each runner from its exact configured
group/session. Both are off unless explicitly enabled by the deployment.

- `workspace` exposes the session's existing `/workspace/work/` as writable.
- `sync_files` publishes explicitly mapped Markdown references. Each
  operator-owned `.source` file contains one absolute source path; its
  relative location under the manifest determines the published `.md` path.
  The Host refreshes the dedicated export before delivering model input,
  without file watching. It removes revoked or unavailable references and
  does not follow symlinks or expand note embeds. Only the export directory,
  not the source or manifest, goes on the read-only mount under
  `/workspace/extra/synced-files/`. Add just that export to the Host's
  read-only additional-mount allowlist.

Filesystem MCP stays registered. It is confined to the enabled roots,
and serves a private empty read-only directory when neither root is enabled.
Disabling `workspace` revokes its MCP root and both workspace deletion tools.
Disabling `sync_files` stops publishing, omits the mount on runner restart, and
clears only generated export data. Enabling sync creates the settings manifest
directory if absent. Revocation does not remove previously read chat content.

With `workspace` enabled, Augents MCP `workspace_delete(path)` immediately
moves one file or folder from a relative workspace path into private Host
storage. It returns `deletionId` and `expiresAt`. `workspace_recover(deletionId)`
can restore it immediately or during the seven-day hold, without overwriting
a replacement. Host maintenance purges expired entries without following
symlink targets. The queue persists across restarts; no shell, visible Trash,
or model-callable permanent-delete tool is exposed.

## Optional Augent aTimeLogger tools

Install the pinned Host bridge with `npm ci --ignore-scripts --prefix src/atl-mcp-bridge`.
The caretaker's route explicitly opts in for its own stable group/session. The Host uses
`ATL_TOKEN` from the deployment environment file; the runner and model never
receive the credential. The Augents MCP exposes four upstream read tools and
`log_interval`, the only write tool. The Host rechecks the list and original
private session and claims write request IDs before forwarding so delivery
retries cannot repeat a write. No scheduled ATL checks are added by this feature.

`get_goal_progress` adds a read-only Host call on the same MCP. It defaults to
`this_week` and also accepts `last_week`. Monday–Sunday is computed in the
deployment timezone; historical statistics use current goal definitions.
Unsupported goal filters and unavailable statistics are not replaced with zeros.
