# Augents memory and work documents

The local Host stores durable group state in its central SQLite database. It takes the group ID from the session whose mailbox sent the request. The same ID is retained across renames and restore, including IDs issued by older bootstrap scripts. Both write grants start disabled. The local operator CLI connects over the owner-only Host socket.

## Manage access

Set `NANOCLAW_DEPLOYMENT_ROOT` to the private deployment before invoking `bin/ncl` from the assembled Framework.

```sh
"$FRAMEWORK/bin/ncl" groups list
"$FRAMEWORK/bin/ncl" state grant --group "$GROUP_ID" --kind memory
"$FRAMEWORK/bin/ncl" state grant --group "$GROUP_ID" --kind work_document
"$FRAMEWORK/bin/ncl" state revoke --group "$GROUP_ID" --kind memory
```

The session CLI supports `state sources`, `list`, `get`, `put` and `delete`. Read commands select the caller's group. Write commands require the matching grant and an eligible message or result ID. Messages must be registered by the Host in the current session. Task result references can come from other sessions in the same group after the Host records the result. Source references identify where the information came from. Agent-authored memory remains agent-authored.

Inside the runner, use the latest appropriate source returned by `ncl state sources --json`.

```sh
ncl state put --kind memory --key preferred-units --category semantic \
  --expected-revision 0 --body 'The user prefers metric units.' \
  --source-kind message --source-id "$SOURCE_ID" --request-key units-initial
ncl state get --kind memory --key preferred-units
ncl state list --kind work_document
```

Use revision 0 for a new key and the current revision for edits or deletion. Retry the same input with the same request key. A version conflict requires reading the current entry before submitting a new request. Session callers supply no group or session override. The operator can read a prior version with `state get --group "$GROUP_ID" --revision N` and record that body as a new revision. Operator writes record an operator source.

Body text is available through the read command. The startup hook provides retrieval instructions and keeps document bodies out of runtime instructions. The audit table records the caller, source, decision, grant revision, and the object versions before and after a change. It omits bodies. Deletion creates a new revision and hides the current object from session reads. Keep older revisions and backups under the same private data controls.

## Upgrade an existing deployment

Stop the previous Host and its runners before updating. Back up the deployment using its current tooling, assemble the target Framework and initialize the upgrade marker for that checkout. The new Host applies the managed-state SQLite migration on startup. A surviving container from the earlier workspace layout must stop before the Host can reuse its session.

The whole group mount at `/workspace/agent` is read-only. Existing `memory/` files stay available for reference in that mount. Writable session files live in `/workspace/work`, backed by the session directory. Mailbox, heartbeat, provider and installed plugin data keep their existing writable mounts or subdirectories. Standing instructions and permission configuration belong to the operator.

## Cold backup and restore

Use the same Framework commit that the deployment upgrade marker records. Stop the Host, then use that deployment's install ID to check that all its runners have stopped. Start the new copy on its own before resuming any delivery to external services. Check routing, saved grants and pending work before enabling those services. Gateway credentials and backing volumes have their own lifecycle.

```sh
docker ps --filter "label=nanoclaw-install=$INSTALL_ID" --filter label=nanoclaw-role=agent
python3 "$FRAMEWORK/scripts/managed-state-snapshot.py" backup \
  "$FRAMEWORK" "$NANOCLAW_DEPLOYMENT_ROOT" "$SNAPSHOT"
python3 "$FRAMEWORK/scripts/managed-state-snapshot.py" restore \
  "$FRAMEWORK" "$SNAPSHOT" "$NEW_DEPLOYMENT_ROOT"
```

Both output paths must be unused. The tool stages the copy and checks the SQLite schema, integrity, foreign keys and stored group mapping before publishing it. It preserves the central database, session files, group directories, store and deployment `.env`. Keep the snapshot in private storage since it includes user data and local configuration. On this Mac, the original Phase 0 OneCLI vault uses separate named volumes.
