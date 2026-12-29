# Configuring multiple Augents

Augents uses one assembled NanoClaw Host and a separately isolated session
for each enabled Augent. The public launcher compiles two user settings
files and existing private session bindings into Host routing and permissions.
It does not create accounts, sessions, or Slack credentials. A disabled
Augent does not need a binding or tokens, will have no active Slack route or
Augents tools, and retains its private files and state.

## Layout and configuration

Use Node 24 (22+ for the Host), an assembled Framework checkout with the
Slack and chosen gateway/provider skills, and an existing NanoClaw runtime
in `Deployment/state/runtime/`. Keep `Deployment/` outside the formal
Framework checkout. The public launcher expects:

- `settings/augents-settings.json`: each top-level key is a stable Augent
  ID such as `AugentA` (not the editable display name). Set `enabled`,
  `provider` (currently Codex for this integration), `model_params`,
  independent feature permissions, and `instructions_dir` relative to
  `settings/`. Use `observations_mode: "caretaker" | "periodic" | "none"`.
  The role determines the routine policy while `schedule_checkin`
  determines whether it runs. This release supports one caretaker with ATL,
  plus other agents with fixed-window routines or no automatic checks.
- `settings/observations-settings.json`: shared timezone, caretaker
  morning/bedtime times and scan defaults, prompt text, and periodic windows
  under `routineWindows.<AugentID>`. For the caretaker, supply the explicit
  ATL sleep category IDs. To permit Calendar readings, configure the selected
  reader under `calendars.<AugentID>` and enable the `calendar` feature for
  on-demand queries. The caretaker's existing top-level `calendar` is also
  accepted. Calendar permission and routine scheduling are independent.
- `settings/<instructions_dir>/persona.md`: the Augent's user-authored
  identity and duties. Starts with `# Persona`. The common English
  `# Augent Instructions` section comes from the framework's
  [shared document](../templates/augents/augent-instructions.md); no per-agent
  copy of it is needed. A legacy personal copy may be retained during migration.
- `settings/.env`: the operator's credentials. For a route bound to Slack
  instance `slack-a`, use `SLACK_BOT_TOKEN_A` and `SLACK_APP_TOKEN_A`; for
  `slack-b`, use the corresponding `_B` values. Each enabled route must
  have its own named instance and tokens. The caretaker's ATL credential
  stays on the Host. The runtime's `.env` must resolve to this same file.
- `state/augent-bindings.json`: internal enrollment state. Each enabled ID
  maps to its existing NanoClaw group, existing original DM, active top-level
  session, authorized owner, Slack instance, and group folder. The credential-key
  suffix is derived from the instance name (an explicit suffix must match). The launcher verifies the existing central database record before
  generating any configuration or composing the persona. This file is not
  an additional routine user-editable settings file.

See the synthetic examples:
[Augent settings](fixtures/augents-settings.example.json),
[Observations settings](fixtures/observations-settings.example.json),
[internal bindings](fixtures/augent-bindings.example.json), and
[Calendar reader](fixtures/observations-calendar.example.json).
Replace placeholder enrollment/category IDs through an authorized setup flow.
The example's friend is disabled; do not enable it until its own original DM,
session, group, persona and credentials are enrolled. To give the friend
Calendar tools, configure its selected Calendar reader and set its calendar
feature true. Non-caretaker routes never receive ATL access in this release.

## Compile and start

Use the normal NanoClaw provider/gateway setup, assembled Slack skill and
runner image. Build the assembled checkout before launching. Provision the
exact read-only generated sync export in the NanoClaw additional-mount
allowlist for each intended group; never authorize the entire user's vault.
The generic launcher starts only enabled Slack instances and scopes each to
its original DM and session.

```sh
node Framework/scripts/augents/start-framework-host.mjs \
  --deployment /path/to/Deployment \
  --framework /path/to/assembled-framework \
  --install-id EXISTING_NANOCLAW_INSTALL_ID
```

The explicit `--install-id` preserves the installation ID already used by
the runtime, runner image and containers (omit when an already established
environment supplies the correct one). The shared instruction template must
also be present in the assembled checkout. Use its normal service supervisor
to run this one launcher, rather than starting multiple Hosts.

The launcher verifies routes against the existing database read-only; writes
credential-free `state/generated/augents-host.json`,
`observations-live.json`, and any route-specific Calendar reader config;
composes each enabled group's instructions; and prepares its own synced
export. The Host consumes the generated route manifest as the source of
permissions. It does not fall back to legacy grants for a missing route
when a manifest is present. Do not edit the generated files manually. Enabled routes and feature grants are compiled when the Host is launched. Stop affected runner instances before restarting the Host to apply changes to enabled profiles, tool grants, or mount permissions; an already running runner can otherwise retain its previous model-side tool catalog or mounts.

## In-place migration from the original one-caretaker deployment

Keep the existing runtime database, stable Augent ID, private notes, sync
paths, workspace, session, queue and install ID. Add explicit
`observations_mode: "caretaker"` and the existing group folder to that ID's binding. Existing one-caretaker
configurations with sleep categories are accepted as a migration bridge; the
original folder and credential suffix are resolved from enrollment and the
Slack instance name rather than a hardcoded identity. Leave the second
profile disabled.

1. Verify the compiler against the current settings and bindings without
   starting the service; confirm the old and new resolved targets, paths,
   permissions, model and quota settings match. Retain a rollback copy of
   the launch configuration and current assembled binaries.
2. At a controlled stop, assemble the new source and shared template and
   build the Host. The old and new Host must not run simultaneously.
   Ensure existing runner processes adopt the new source on restart.
3. Use the generic launcher with the original deployment and installation
   identity. Keep the existing caretaker Observations store and runtime
   overrides; the stable group/session bindings also keep its self-wake
   queue and Slack history checkpoint. Do not reinitialize the runtime.
4. Confirm the existing session, enabled original DM, routine cadence, tools,
   notes, synced-file access and shared instructions before later enrolling
   another Augent. Roll back only the launcher/generated config and binary
   changes if needed; retain durable state and the same routing identity.

The existing two-route migration has been exercised with real independent
private conversations and periodic wakes. Fresh account/Slack enrollment,
dependency assembly, the public installer experience, and full acceptance
in a clean deployment remain separate work.
