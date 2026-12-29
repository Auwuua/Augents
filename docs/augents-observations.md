# Augents Observations

This local module reads aTimeLogger directly. The standalone CLI and the
programmatic API use the same provider. The provider uses the standard
Node fetch API and does not depend on the NanoClaw Host or a model.

## Query locally

Use Node 22 or newer and the checkout's pnpm. Set the deployment root to
the directory containing its private `.env` file.

```sh
pnpm --silent run observations current --deployment-root "$DEPLOYMENT_ROOT"
pnpm --silent run observations latest --deployment-root "$DEPLOYMENT_ROOT"
pnpm --silent run observations current --deployment-root "$DEPLOYMENT_ROOT" --summary
```

Without that flag, the CLI honors `NANOCLAW_DEPLOYMENT_ROOT` or uses its
working directory. `ATL_TOKEN` may come from the process environment or the
deployment `.env`. The timezone is the first valid value from process
`TZ`, the deployment's `TZ`, and the Mac timezone, with UTC as the final
fallback. The CLI counts available results, including idle or empty, as
success. An unavailable or stale result exits with code 1. Bad usage
exits with code 2. `--summary` omits timer and interval details.

## Provider contract

Import `getATLCurrentState()` and `getATLLatestActivity()` from
`src/observations/index.ts` or its built JavaScript equivalent.
Use `createATLProvider` to give an instance explicit configuration.

Current returns `running`, `paused`, `idle` or `unknown`. A running
timer takes precedence in the summary, and every running or paused timer
is returned with its own ID, category ID and available event time. A
reported running start is the current segment's start. A paused timer's
latest closed segment end is used when available. Category names are
enriched through a separate lookup and the category ID remains available
if that lookup fails. The current query reads current timers and, when
needed, categories.

Latest returns `found`, `empty` or `unknown`. History is requested on
demand. It reads the current and preceding calendar days in the deployment
timezone, with at most two pages. The chosen interval has the latest
saved end time in that window. The history window rolls over at local
midnight. The server's POST on `/api/intervals` is a read query.

Each result includes its source and availability. On success `observedAt`
is when the API response was read. A fresh in-memory result keeps that
timestamp when served from cache. It describes the cloud reading time.
Device sync time is outside the observed API contract. An expired sample
with a failed refresh returns `unknown`, `stale`, the old observation
time and the refresh failure. Failures without a sample distinguish
missing credentials, request failure and invalid response. HTTP failures
may include the status and an interpreted `Retry-After` time.

Current and latest each default to a 60-second freshness period, separate
from the scheduling interval. Concurrent queries for the same
sample share the request. Deployment-level getters reuse the provider for
the life of the process. Separate one-shot CLI invocations start fresh
processes. Cache stays in memory. Request failure bodies and credentials
are excluded from diagnostics.

## Run the ATL scheduler

The scheduler yields one JSON decision per evaluation with `skip`, `defer`, or
`wake`, a `nextQueryAt` time, and individual check reasons. A wake contains a
target Augent ID, an opportunity ID, evidence with source and timestamps, and
uncertainty flags. It is a record on stdout for the simulated delivery path.

```sh
pnpm --silent run observations:schedule replay --fixture docs/fixtures/atl-schedule.json
pnpm --silent run observations:schedule once --config "$SCHEDULE_CONFIG" --deployment-root "$DEPLOYMENT_ROOT"
pnpm --silent run observations:schedule watch --config "$SCHEDULE_CONFIG" --deployment-root "$DEPLOYMENT_ROOT"
```

`replay` reads a fixed clock and synthetic ATL HTTP responses from its fixture.
It runs without credentials, network, Host, or a model. `once` evaluates once
with the selected deployment's read-only ATL provider. `watch` waits for each
`nextQueryAt` and retains scheduling and deduplication state in the running
process. Starting a new process begins a new schedule. The deployment provider
refreshes observations at each due check in `once` and `watch`.

Pass the timetable as JSON. `timezone` and `sleepTypeIds` are required. Map
category IDs using `sleepTypeIds` and `workTypeIds`. The IDs, target, and
calendar below are illustrative.

```json
{
  "timezone": "America/Los_Angeles",
  "sleepTypeIds": ["sleep"],
  "workTypeIds": ["work"],
  "assistantAugentId": "assistant",
  "regularMinutes": 30,
  "workGraceMinutes": 30,
  "recheckMinutes": 15,
  "maxObservationAgeMinutes": 1,
  "busy": [{"start": "2026-12-03T00:10:00-08:00", "end": "2026-12-03T00:40:00-08:00"}],
  "bedtimeRecheckAt": "2026-12-03T00:58:00-08:00",
  "morningOverride": {"date": "2026-12-03", "time": "08:05"}
}
```

- The regular check skips a running or paused timer. Fresh idle can read recent
  history. When the latest work interval is within its grace period, the next
  regular check moves to the end of that period. Unavailable or expired evidence
  yields a quiet retry. ATL `Retry-After` can defer reads across all checks. An
  authorization failure pauses reads and yields `nextQueryAt: null`.
- Bedtime starts at local 00:15. Fresh current state with no sleep timer can
  simulate a wake even during a running work timer. A paused sleep timer defers
  the check. A confirmed running sleep timer ends bedtime checks for that night.
  A configured future `bedtimeRecheckAt` replaces the next bedtime retry after a
  simulated bedtime wake in the same night. Otherwise bedtime retries use
  `recheckMinutes`.
- Morning starts at local 07:30 or at the override for that specific local date.
  A running sleep timer postpones the check. A morning wake requires fresh idle
  and the most recent saved interval to be sleep for the current night. The
  prototype accepts sleep starting from local noon the previous day until the
  earlier of the current day's default or overridden morning check, and ending
  on the current local date. A successful simulated wake closes that morning's
  opportunity. The default morning window ends at local noon. An explicit
  override at or after noon gets one retry interval before expiry, within the
  selected local date.
- A synthetic busy interval defers a due check to the end of the busy block.
  An evaluation after a block requires an ATL observation taken at or after its
  end. Checks due together share one current read and, if needed, one history
  read. `nextQueryAt` is the earliest eligible check across the three schedules.

Programmatic consumers can call `createATLScheduler(config, provider, now)`
from `src/observations/index.ts`. `now` returns epoch milliseconds and `tick()`
evaluates whatever is due at that instant.

## Verify the isolated Host handoff

Use the integration test to boot the real Host twice against one temporary
deployment and replay the same ATL timeline. The preload installs an offline
session driver, an offline gateway and the simulation command in those Host
processes. The integration cleans up its temporary deployment and drivers on
exit. The replay is entirely local and uses zero model calls or external messages.

```sh
run_dir=$(mktemp -d /tmp/augents-obs-host.XXXXXX)
AUGENTS_OBSERVATIONS_EVIDENCE="$run_dir/evidence.json" \
  pnpm exec vitest run src/modules/observations-simulation/host.test.ts
cat "$run_dir/evidence.json"
```

The fixture writes the selected `agent_groups.id` into its deployment-local
`observations-simulation.json` under `assistantAugentId`. The simulated Host
accepts each scheduler decision through its operator-only command `ncl
observations apply --stdin-json`, as `{"decision": ...}` using the scheduler
JSON object. The handler verifies the configured group and scheduler target
before resolving the group's `system:observations` session. A skipped or
deferred decision returns before session resolution. The mailbox prompt is
JSON data with purpose, wake reason, evidence source and timestamps, observed
status and uncertainty. The Host drops raw payloads, category IDs and extra
fields when forming this summary.

The Host uses the scheduler's opportunity ID as the basis for a deterministic
task ID in the session's inbound mailbox. Row uniqueness and the regular Host
reconcile path handle duplicate handoffs and a wake hint lost after the write.
The offline assistant commits one processing receipt and a system result
together in its outbound mailbox. The Host delivery loop validates the result
against the configured group's session and task, then stores `silent` or
`would_send` under a unique group and task key in the deployment's central DB.

The test preserves the same active system session and mailbox across an ordinary
restart. It also removes the first delivery acknowledgement after the local
result commit to exercise retry across those two writes. The replay produces
one local `silent` result at 00:25 after the calendar gate and one `would_send`
result at the distinct 00:40 check. The test covers a same-named control group,
an assistant rename and invalid targets. Guarantees here cover a single Host
and the offline assistant using the retained SQLite deployment. Deleting the
session or its mailbox resets its inbound deduplication history. Recovery of
real inference and delivery requires its own verification.

## Verify with synthetic data

```sh
pnpm exec vitest run src/observations src/env.test.ts
pnpm --silent run observations:schedule replay --fixture docs/fixtures/atl-schedule.json
pnpm exec tsc --noEmit
```

The tests exercise the actual CLI in child processes with synthetic
HTTP and a temporary deployment. Provider fixtures use a fixed clock
and include a history interval that started before local midnight and
finished after it. The scheduler replay covers two local nights, with fourteen
evaluations and four simulated wakes. One morning uses an 08:05 override and
the next returns to 07:30.

## Enable live observations in an assembled Host

The production integration is opt-in. Use the standard assembly to install
Slack, Codex and OneCLI. Keep the deployment root separate from the checkout.
Configure the existing Slack DM and Codex group using the usual `ncl` commands.
See the [example configuration](fixtures/observations-live.example.json).

Set `NANOCLAW_OBSERVATIONS_CONFIG` in the private deployment environment to
the configuration path, relative to the deployment root or absolute. Supply
the stable group, messaging-group and active session IDs, the exact Slack
adapter instance and DM address, and the authorized owner's namespaced Slack
user ID. The Host checks that the session is the group's existing top-level
Slack DM with one shared wiring. Choose the model and effort in the existing group
configuration. `leanCodex` applies the slim Codex launch flags to that session
on its next container start, leaving its stored thread available. For an
already running container, use the normal group restart command.

The caretaker route preserves its morning and bedtime rules. Morning requires a
qualifying completed sleep interval. On admission (not on user-visible delivery)
it starts the daytime routine: first scan 30 minutes later, then every 30
minutes by default. A still-running sleep timer at bedtime puts the route into
quiet mode until morning. Daytime ends at midnight by default; bedtime begins
at 00:15. A failed/stale current ATL read never becomes an idle observation.

At a daytime scan a fresh idle or paused state can wake the Augent immediately;
the latest saved activity is optional context, not a gate. For running timers,
all currently running segments must be known focus categories (Study, Work,
or Other) with a valid start time. There is no minimum focus duration. Each
eligible scheduled check can wake the Augent again during the same segment,
even if it just began. This does not change the check interval, trigger
an immediate wake when a timer starts, or require the Augent to send a
message. Duplicate admission of one check is still prevented.
Exercise, Sleep, unknown categories, and uncertain start times do not qualify.
Running scans
use the current-state response and never fetch interval history. Calendar
context is added for eligible checks and never vetoes one. See the separate
CLI section above for the historical offline simulation policy.

**Window-only routes** are opt-in. The [generic deployment launcher](augents-deployment.md) generates their wiring from stable Augent IDs. In the lower-level Host configuration, add an entry to `routineTargets`: `{"ruleId":"friend","target":{...}}`,
using a different Augent, existing DM and session. Omit the top-level caretaker
`target` and `sleepTypeIds` for a window-only installation. Set
`routineWindows.friend` in `observations-settings.json` to
`{"windowStart":"19:00","windowEnd":"22:00","intervalMinutes":30}`.
The clock is local to the settings timezone; the window is half-open, including
its start but not its end. The first slot is at the start, subsequent slots
use the configured interval (default 30 minutes for every route). With these example
hours, checks run 19:00 through 21:30 unless the agent adjusts its schedule. An overnight window may cross midnight.
Old slots are never replayed after downtime. A window spec alone does not create
or enable an account. Each target has an independent optional `scheduleEnabled` flag. A wired window-only rule without a matching window is dormant.

With the generic launcher, the rule ID and the `routineWindows` key are the same stable Augent ID, for example `AugentB`.

The window-only path does not initialize or call the ATL provider, obtain
working notes, or share the caretaker's Calendar reader. Explicitly give that
route its own authorized `calendarFile` to include selected Calendar context;
otherwise its payload is empty. This does not grant calendar/ATL query tools.
Each window-only route has its own durable next-check and receipts, keyed by rule
and target, and verifies its exact DM at admission and delivery. The default
caretaker keeps its original store. These Host-owned checks do not modify or
schedule entries in the separate one-time `augent-scheduler`.

### Optional observations-controller tools

Set `controllerEnabled: true` on the caretaker wiring, or on an individual
entry in `routineTargets`. An absent/false grant or disabled schedule denies
access. The Host binds calls to the active original DM, Augent and session.
This feature neither creates a route nor grants ATL, Calendar or other access.

`get_obs_settings({})` returns the local timezone, effective interval and
window, next scheduled **routine check** (or null), and an `editable` object.
`update_obs_settings` accepts a partial update and returns the same fields
plus `previousNextCheckAt`. Overlapping/invalid changes are rejected as one
unit. Agent overrides and pending-check state are persisted together, scoped
to the route and Augent; user settings JSON is not rewritten. There is no
reset tool or target ID. Both routes can set a 15–90 minute interval and
window boundaries. Only the caretaker can set an unstarted routine check
directly with `nextCheckAt`. Both returned check times use local
`YYYY-MM-DD HH:mm` (or `null`); the timezone remains read-only, and wake
packets keep their compact time format. The new time must be future, inside
the routine window, and at most one effective interval away from the
currently scheduled check. Repeating the same value leaves the time unchanged.
If the interval is also edited, the requested time sets the next check and
future checks continue at the new cadence. Morning/bedtime, filters, source
policy, and quota rules are protected. See
[the English tool instructions](../container/agent-runner/src/mcp-tools/observations-controller.instructions.md)
for input examples, time semantics and failure handling.

The Host stores the schedule checkpoint and admission, delivery, and skip
receipts in private `data/observations.sqlite`. It enqueues an observation
with its source, status, reason, observation time, optional end time and a
short expiry. A waking observation runs as its own turn on the original
Codex continuation. Save [the settings example](fixtures/observations-settings.example.json)
as `observations-settings.json` in the deployment root. An optional IANA
`timezone` overrides `America/Los_Angeles`. A missing or invalid timezone
uses Los Angeles while other valid settings in the file still apply.
The existing `preferencesFile` option can point to a separate settings
directory. If that directory has a legacy settings file, the Host copies
its values into the new filename and uses the explicit legacy deployment
timezone when it is valid and the old file did not provide one. Keep the old file for rollback.
For a deployment using the Augents directory layout, the settings file is
`Deployment/settings/observations-settings.json` outside the Git checkout.
Set `preferencesFile` to that file when configuring its assembled Host.
Installers and launch services start the regular Host with its deployment
root. No settings filename needs to be embedded in the service definition.
Set `morningStart`, `dayEnd` and `bedtimeStart` in local 24-hour time.
Starting from the morning check, the daytime cutoff must occur before or
at bedtime, which must occur before the following morning. Either evening
boundary can be before or after midnight. The scheduler stays quiet between
the cutoff and the first bedtime check. Set
`dayIntervalMinutes`, `morningIntervalMinutes` and `bedtimeIntervalMinutes`
for regular checks in each phase. The previous grace parameters and
`daytimeCheckIn` prompt are no longer used. `prompts` accepts
`morningGreeting`, `routineAwaken`, and `bedtimeCheckIn`. Valid settings are
reloaded without restarting; partial edits keep the last valid values.
Morning always requests a message. The shared `routineAwaken` prompt gives
each Augent time to explore, work on a task, contact the user, or stay silent,
guided by its own persona, interests, responsibilities, and available context.
It does not grant additional tool permissions or change eligibility or timing.
Bedtime can also skip. The older `reminderPolicy` remains a bedtime fallback.
The Host records an Augent skip as such and records a send after Slack confirms
delivery. It validates the route and freshness at delivery.

`quota` enables the read-only five-hour window from the existing OneCLI
Codex grant. Configure exactly one applicable ChatGPT login. `proxyHost`
can override the proxy hostname advertised by OneCLI when the Host needs a
different address. The Host holds below-threshold owner messages in a durable
local queue, retains the native message identity and resumes the original
session after a fresh read at reset plus one minute. Unknown usage retries
quietly. When an observation is held, the next evaluation reads ATL again.
The OneCLI integration requires the local `curl` executable.

Set `logFeed: true` in the live integration configuration and
`OBSERVATIONS_SLACK_WEBHOOK` in the deployment's private environment to enable
the separate Slack status feed. Missing or false `logFeed` disables Slack
status messages without changing local records or agent reminders. Use a
webhook already approved for
the intended channel. Logs contain only short local dates, times, phase,
state, decisions, next query, and delivery or skip results. `slackLabelsFile`
is optional. It is reread at delivery time and accepts `phases`, `states`,
`outcomes` and `responses` string maps. `{role}` in an outcome expands to
`Assistant`. Configuration, webhook, state database, original model
context and receipts belong to the deployment.

This local integration uses the SQLite Host and runner mailboxes and existing
Slack wiring. Restarting the Host during an uncertain external send preserves
the at-most-one attempt boundary. A send whose acknowledgement was lost is
not reported as delivered.

## Model-facing contact contract

The Host projects this contract for new observations at the original DM
handoff. A row already queued by an older Host can finish using its previous
format and expiry. The deployed Augent identity and Slack route are unchanged.

The deployment settings file is `observations-settings.json`. Its optional
IANA `timezone` provides the time zone for scheduling and message formatting.
The default is `America/Los_Angeles`. Migrate `observation-settings.json` while preserving existing
values and updating the loader, examples, installation and LaunchAgent references.
Carry the previously explicit deployment time zone into the settings file if it
was stored separately and remains valid. Missing or invalid values use the
default. Conversions use the resolved zone, including offset transitions.

Routine wakes use `event: "routineAwaken"` without an `eventType`. The last
field, `nextCheckAt`, is the default next **check**, not a guaranteed message
or model wake. Internal IDs and expiry stay on the Host. Example caretaker packet:

```json
{
  "source": "augents-observations",
  "event": "routineAwaken",
  "eventTime": "12-07 13:20",
  "timezone": "America/Los_Angeles",
  "payload": {
    "aTimeLogger": {
      "status": "idle",
      "checkedAt": "12-07 13:20",
      "lastActivity": {"activityType": "Focus-Other", "endedAt": "12-07 12:52"}
    },
    "appleCalendar": {"status": "busy", "currentBusyEvents": [{"title": "项目例会", "startsAt": "12-07 13:00", "endsAt": "12-07 13:30"}]}
  },
  "nextCheckAt": "12-07 13:50"
}
```

When running, the ATL block replaces `lastActivity` with `activeTimers`,
for example `[{"activityType":"Focus-Study","startedAt":"12-07 12:05","elapsedMinutes":75}]`.
Idle/paused history may omit an unknown category or the whole last activity.
A window-only route never includes an ATL block. For routine packets both
times use `MM-DD HH:mm` local to the specified zone. Internal comparisons use
absolute instants. Morning/bedtime retain `event: "contact"`, their existing
`eventType` and full local `eventTime`, with no `nextCheckAt`.

| Event | ATL context | Calendar context |
| --- | --- | --- |
| Morning greeting | Current status and `lastSleepEndedAt` when available | Today's selected agenda; empty and unavailable are distinct |
| Routine wake | Optional as above (caretaker only) | Authorized upcoming/current events; not a veto |
| Bedtime check-in | Current status and query time | Omitted |

`aTimeLogger.status` is `running`, `paused` or `idle`. `checkedAt` is the ATL
query time. An optional history end field describes a saved ATL interval.
Omit it when there is no qualifying record. Use the saved end time as evidence
of the recorded interval, and keep wake-up and sync time separate.

`appleCalendar.status` is `busy`, `noActiveEvent` or `unavailable`. `busy` describes
an ongoing timed event explicitly marked busy in a selected calendar. All-day,
tentative and unmarked events are outside the busy rule. `noActiveEvent`
means no timed event marked busy is in progress in the selected calendars. Morning uses `today` as the agenda.
Daytime uses the current busy list and the next relevant timed event.
Until Calendar is connected, fixtures or an `unavailable` result provide
the interface for daytime and morning.

Calendar entries carry start and end values and may include a short title
approved for sharing. The EventKit integration adds these optional fields,
subject to the configured sharing scope:

| Field | Value |
| --- | --- |
| `location` | A short venue name from the first non-blank line. Remove same-line addresses and coordinates when the venue can be separated. Omit ambiguous locations. |
| `hasOnlineJoin` | `true` when the event URL or notes contain a recognized meeting join link. Omit it otherwise. |
| `link` | The first clearly relevant public HTTP(S) event information link in the notes. Use only the base URL for Luma short event pages. Exclude meeting joins, redirects, cancellation, rescheduling, login, credential-bearing and clearly restricted links. Inspect the note locally without fetching linked pages. |

Show the information link to the user only on request. Keep original street
addresses, coordinates, meeting links, notes, attendees, recurrence rules and
alarms on the calendar side. A venue and an online join marker can coexist.
They provide schedule context without determining attendance or travel.

Query Calendar after ATL identifies a daytime candidate, or while admitting
an actual morning wake. A busy or unavailable result reaches the model as
context with the existing eligible wake. Preserve ATL scheduling,
morning eligibility and Codex quota protection at the existing Host boundary.

If working notes are enabled and the note is nonempty, an actual morning
wake also carries `payload.workingNote` with the latest Markdown `text` and
the Host-set `updatedAt`. Daytime and bedtime wakes omit this field. A
missing, empty, or unreadable note does not block morning delivery. See
[Augent runtime features](augents-runtime.md) for the note tools.

### Calendar reader and fixture

The injected `ICloudCalendarReader` reads selected iCloud calendars for a
bounded half-open range. Timed inputs carry absolute timestamps. All-day
inputs carry source-local date strings with an exclusive end. An event can
include an optional `sharedTitle` supplied by the authorized reader. The
model's `startsAt` and `endsAt` are short local times for timed events and
`MM-DD` dates for all-day entries. Date-only `endsAt` remains exclusive.
Daytime picks the first future timed event up to and including 60 minutes
from the read. A timed event contributes to busy status if it is marked busy
and in progress. Morning reads the local day's agenda.

The macOS reader uses EventKit with read-only operations and checks the
configured iCloud source. A missing, failed or timed-out read produces
`unavailable` for the same eligible check. The Host gives a reader one second
and the bedtime path makes no Calendar request.

Build the executable bundle outside the Git checkout on macOS 14 or later.
Use the same signed bundle for operator verification and the service. The
service launches it through Launch Services under the logged-in Mac account.
Apple requires Full Access to read events. Only the operator's explicit
`authorize` call requests it. Normal reads with no grant return unavailable.
The source ID selects an iCloud account. The same `share` list applies to all
event calendars visible on that source, including calendars added later.
The reader refreshes the calendar list before each read and leaves other
sources outside the query. Existing per-calendar configurations remain scoped
to their listed calendars.

```sh
app="/absolute/private/path/Augents Calendar Reader.app"
bash scripts/build-eventkit-calendar.sh "$app"
pnpm exec tsx scripts/observations-calendar.ts authorize "$app"
pnpm exec tsx scripts/observations-calendar.ts list "$app"
pnpm exec tsx scripts/observations-calendar.ts verify "/absolute/private/path/observations-calendar.json" 2026-12-04 America/Los_Angeles
```

Use the [Calendar configuration example](fixtures/observations-calendar.example.json)
to record the operator's choices in a private file. The verify command outputs
only times, availability and field-presence checks. Set `calendarFile` to
that file's path in the formal Host integration JSON when enabling the reader.
Relative bundle paths resolve from the Calendar config directory. The
file-based process exchange uses an owner-only temporary directory and
removes the request and response after reading. A missing or invalid Calendar
config emits a diagnostic and allows the Host to start with ATL observations.

```sh
pnpm exec vitest run src/observations/calendar.test.ts src/observations/eventkit-calendar.test.ts \
  src/observations/contact.test.ts src/modules/observations/host.test.ts
```
