# Augent runtime features

See the [Augent settings example](fixtures/augents-settings.example.json) for
the deployment-facing configuration shape. The example is not a Host
configuration file: the deployment launcher translates settings and private
session bindings into Host configuration.

| Feature | Default | Behavior |
| --- | --- | --- |
| `schedule_checkin` | Deployment choice | Allow [Observations](augents-observations.md) check-ins. |
| `augent_notes` | On | Enable one Markdown working note per Augent. |
| `self_awaken` | On | Enable one-time wakes for the configured private session. |
| `nanoclaw_memory` | Off | Enable the separate, scoped NanoClaw structured-memory tools. |
| `web_search` | `provider` | Use provider search; `off` disables search, and `nanoclaw` uses an already configured Tavily MCP instead of Codex search. It does not install Tavily or grant access. |

The Augents tools use the separate local stdio MCP server `augents`. NanoClaw
tools, including optional structured memory, stay on `nanoclaw`. Each Augents
feature exposes its own tool set; if both are disabled there is no `augents`
server. Codex qualifies the tool names with `mcp__augents__`.

- Working notes: `working_note_read` returns the note and its Host-maintained
  `updatedAt`. `working_note_patch` takes a Codex-style patch scoped to
  `working-note.md`. A stale or ambiguous match fails without a partial write.
- Self-awaken: `schedule_wake` takes `scheduledFor`, `content` and optional
  `expiresAt`. Use ISO 8601 with an explicit offset or `Z`; omitting
  `expiresAt` means no expiry. List pending wakes with `list_wakes`, and
  cancel one by ID with `cancel_wake`. The Host persists the queue and
  dispatches eligible wakes to the original private session. The event has
  `source: "augents-scheduler"` and `event: "self-awaken"`; its purpose is
  described in the content, not an `eventType` field.

The deployment may select a Codex model, reasoning effort, and context window
via `model_params` without changing the provider's compaction threshold.
A deployment can combine `persona.md` and `augent-instructions.md` into
`instructions.prepend.md`. When the combined text starts with `# Persona`
and includes a top-level `# Augent Instructions`, both headings are kept
before the NanoClaw runtime contract, without another wrapper. Older
standing instructions still receive the `# Augent Instructions` wrapper.
Edit the deployment's source files, not the generated `AGENTS.md`; the Host
rebuilds it at runner startup. Feature-specific tool instructions load separately.
Keep live credentials, bindings, notes, and transcripts out of the Framework
checkout.
