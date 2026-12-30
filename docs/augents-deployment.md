# Installing and configuring Augents

Augents uses one assembled NanoClaw Host and a separately isolated session
for each enabled Augent. The public launcher compiles two user settings
files and private session bindings into Host routing and permissions.
The setup command below enrolls those sessions before launch. Neither setup
nor the launcher creates Slack accounts/apps or sends an automated welcome. A disabled
Augent does not need a binding or tokens, will have no active Slack route or
Augents tools, and retains its private files and state.

## First installation

Use a fresh Augents deployment. The one-time NanoClaw v1-to-v2 migration
is not supported by this project; keep any legacy NanoClaw v1 installation
and its state separate. The later in-place migration section applies to
existing Augents deployments only.

Requirements: a Git checkout of Framework, Node 24, the pnpm version declared
in `package.json`, Docker running, and a Bash-compatible terminal. This release uses Codex via
OneCLI and Slack Socket Mode. Calendar is optional (macOS 14+). No Codex
Desktop or existing Codex CLI installation is required.

### 1. Create the private deployment and build

Once the Augents repository contains the release, clone it into a new directory
and enter the checkout:

```sh
git clone https://github.com/Auwuua/Augents.git Framework
cd Framework
```

Use an account with repository access if the repository is still private. For
a reproducible installation, select the desired release before continuing.

The commands below create a **new, nonexistent** Deployment directory beside
the Framework checkout. Choose a different path if that directory already exists:

```sh
FRAMEWORK="$(pwd -P)"
DEPLOYMENT="$(cd .. && pwd -P)/Deployment"
node scripts/augents/setup.mjs init --deployment "$DEPLOYMENT"
git clone --no-hardlinks "$FRAMEWORK" "$DEPLOYMENT/runtime/framework"
node scripts/augents/setup.mjs link --deployment "$DEPLOYMENT"
cd "$DEPLOYMENT/runtime/framework"
export NANOCLAW_DEPLOYMENT_ROOT="$(cd "$DEPLOYMENT/state/runtime" && pwd -P)"
pnpm run augents:build
```

Use a pinned release checkout; clone the same release. The existing build
recipe installs locked dependencies, assembles the upstream OneCLI, Codex
and Slack skills (Slack's payload may be fetched), compiles Host and builds
the deployment's runner image. Use the same canonical runtime path for image
build and Host launch; do not reuse another install's `NANOCLAW_INSTALL_ID`.
By default the install ID and image name derive from the private runtime path.

`init` refuses an existing destination, and `link` is repeatable but never
replaces another directory or file. The runtime and the private assembled
checkout both use the one `settings/.env` and runtime's data/groups through
links; this keeps upstream credential enrollment records where the Host reads
them. Assistant is initially enabled with Observations off, the Friend profile is
initially disabled, neither has ATL or Calendar. The default model is left
unspecified so the provider account can choose. Edit the two JSON settings
and each private persona as desired.

### 2. Connect the model provider

In the **private assembled checkout**, run the upstream gateway and Codex
steps (the previous step already assembled the skills):

```sh
pnpm exec tsx .claude/skills/add-onecli/scripts/setup.ts
pnpm exec tsx setup/index.ts --step provider-auth codex
```

OneCLI's native installer/connection setup writes the gateway address into
`.env`. Choose ChatGPT sign-in or an OpenAI API key in the native Codex auth
flow. The model credential is stored in the gateway, never in Augents JSON
or a model-readable container; Codex uses a dedicated temporary login home.
OneCLI is a machine-level service and its stock installer may reuse an
existing gateway. On a machine with another agent installation, deliberately
select a separate authorized gateway/project (see the upstream OneCLI remote
setup instructions), or explicitly choose to share one. A separate private
runtime isolates Host state and runner images; it does not create a new
OneCLI vault or subscription allowance. Never blindly run its installer
against another active deployment. The user must complete any real sign-in.

### 3. Enroll your Slack apps

Create and install a separate app per Augent at the [Slack app console](https://api.slack.com/apps):

1. Enable Socket Mode and create an app-level token with `connections:write`
   (starts with `xapp-`).
2. Under OAuth & Permissions add bot scopes `chat:write`, `im:write`,
   `im:history`, `im:read`, `users:read`, `reactions:write`, `files:read`,
   `files:write`. No public/group chat scope is needed for this original-DM route.
3. Enable App Home's Messages Tab and sending messages, enable Event
   Subscriptions with the `message.im` bot event, then install/reinstall the
   app. Copy the Bot User OAuth Token (starts with `xoxb-`).
4. Save the two tokens in private `settings/.env`: suffix `A` for `slack-a`,
   suffix `B` for `slack-b`. Copy **your own** Slack member ID from your
   profile (starts with `U`). Never put tokens in command arguments or chats.

Return to the original Framework checkout. Keep the Host stopped while enrolling:

```sh
cd "$FRAMEWORK"
node scripts/augents/setup.mjs enroll --deployment "$DEPLOYMENT" \
  --augent AugentA --instance slack-a --owner YOUR_SLACK_MEMBER_ID
# Optional second profile, after configuring its distinct app tokens:
node scripts/augents/setup.mjs enroll --deployment "$DEPLOYMENT" \
  --augent AugentB --instance slack-b --owner YOUR_SLACK_MEMBER_ID
```

The command verifies the installed bot using Slack `auth.test`, requests the
private conversation with the explicitly supplied member via
`conversations.open`, and uses NanoClaw's database migrations, group/wiring/
membership and session APIs to create the binding and empty mailbox. It does
not send a message or call the model. Leave the Friend profile disabled until you
want it online: set its `enabled: true` in `augents-settings.json` after
successful enrollment. Re-running the same enrollment preserves the original
session. Different owner/instance/DM, overlapping credentials or incomplete
existing enrollment data are refused rather than reassigned. Preserve the
state and inspect any error; do not hand-edit the database or binding.
Completing enrollment is not yet proof of the app-level Socket Mode login.
To add another profile later, add its stable ID and own `instructions_dir`
and persona, choose `periodic` or `none`, add a window for enabled periodic
checks, then enroll its distinct Slack instance and credential suffix while
the Host is stopped. The ID is not the user-visible name.

### 4. Check and run

```sh
node scripts/augents/setup.mjs check --deployment "$DEPLOYMENT"
node scripts/augents/start-framework-host.mjs --deployment "$DEPLOYMENT" \
  --framework "$DEPLOYMENT/runtime/framework"
```

`check` is offline: it validates enabled binding records, assembles the
instructions, compiles wiring, prepares the private exports and exact
read-only mount allowlist, and reports effective permissions. It does not
connect to Slack, OneCLI or the model. The Host runs in the foreground;
use one process supervisor of your choice for unattended operation, and
keep the computer awake. Once Socket Mode connects, send each enabled
Augent a normal private message yourself. Stop Host before changing bindings
or feature grants, re-run `check` and restart. Recycle a runner after revoking
tools or mounts, before reuse.

The Host uses a private home. If local Docker uses a non-default Unix
socket (for example a Docker Desktop context), capture the endpoint in your
normal terminal before launch and supply it via `DOCKER_HOST` in that terminal
or service supervisor. Check the value with
`docker context inspect --format '{{.Endpoints.docker.Host}}'`; use the
local socket, not a different machine's Docker daemon.

### Optional data sources

- **ATL-backed caretaker:** put your own `ATL_TOKEN` in `.env`; run
  `node scripts/augents/setup.mjs atl-types --deployment "$DEPLOYMENT"` to
  list activity names and IDs via ATL's read-only types API. Set actual sleep
  category ID(s) in `observations-settings.json` under `sleepTypeIds`. Set
  the assistant's `observations_mode` to `caretaker`, enable `schedule_checkin`
  for morning/day/bedtime checks, and enable `observations_controller` or
  `atl` only if desired (the latter controls separate on-demand ATL tools).
  If enabling `features.atl`, install its pinned bridge in the private assembly:
  `npm ci --ignore-scripts --prefix src/atl-mcp-bridge`. The current routine
  classifier recognizes Study, Work and Other as focus names; custom names
  are not silently treated as focus. Only one caretaker may use ATL. Without
  ATL, choose `none` or independent `periodic` observations regardless of persona.
- **Calendar:** follow the [read-only EventKit setup](augents-observations.md#calendar-reader-and-fixture)
  in the private assembly; build the bundle under `Deployment/tools/`,
  authorize it yourself and list the sources. In `observations-settings.json`
  set `calendars.<AugentID>` to the selected config, e.g.
  `{"application":"../tools/CalendarReader.app","sourceId":"YOUR_SOURCE_ID","share":["title"]}`.
  This explicitly permits Calendar observation context for that route; set
  `features.calendar: true` separately for its on-demand query tools. Leave
  the selection absent for agents that should not see Calendar. A periodic
  Friend may have Calendar, but never ATL.
- **Synced files:** explicitly enable `sync_files` and put only desired
  `.source` mappings under that profile's private `synced-files/` directory.
  `check` creates the exact export root and a read-only mount allowlist entry.
  See [workspace and file tools](augents-runtime.md#filesystem-and-workspace-tools).

Run `check` again after changing features, before launch. The first-run flow
leaves optional subscription quota gating unset (API-key and subscription
accounts differ); users select their own model and usage preferences.

For a developer-side offline rehearsal, build the assembled Host in a
separate checkout, then run from Framework:

```sh
AUGENTS_TEST_ASSEMBLED_FRAMEWORK="/path/to/assembled-framework" \
  node --test scripts/augents/*.test.mjs
```

The integration uses synthetic Slack replies and new temporary databases
via the real enrollment CLI, with no live Socket, model, or gateway access.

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
private conversations and periodic wakes. The fresh setup flow also supports
offline enrollment rehearsal; a real new Slack app and model authentication
still require the operator’s own credentials.
