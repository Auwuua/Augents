The `augent-workspace` tool package is provided by the Augents MCP when workspace access is enabled.

- Call `workspace_delete` with `path`, a path relative to `/workspace/work/` (for example, `drafts/old.md`). It accepts files and folders. On success the entry immediately leaves the workspace, and the tool returns `deletionId` and `expiresAt`. The Host holds the entry privately for seven days, then permanently removes it.
- Call `workspace_recover` with that `deletionId` to restore it to its original path. You can recover immediately; do not wait until expiry. Recovery fails after expiry or if the original path is occupied. Nothing is overwritten.
