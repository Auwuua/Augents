import { morningAugentNote, type AugentNote } from '../../augent-notes.js';
import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import type { InboundEvent } from '../../channels/adapter.js';
import { DATA_DIR } from '../../config.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { getMessagingGroup, getMessagingGroupAgents } from '../../db/messaging-groups.js';
import { getSession } from '../../db/sessions.js';
import { registerDeliveryAction, registerPostDeliveryHook, type ChannelDeliveryAdapter } from '../../delivery.js';
import { getGatewayProvider } from '../../gateway-providers/index.js';
import { unguarded } from '../../guard/index.js';
import { onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import {
  observationId,
  observationText,
  opportunityFromId,
  validObservation,
  type ObservationEvent,
  OBSERVATIONS_SOURCE,
} from '../../observations/event.js';
import { createDeploymentATLProvider } from '../../observations/index.js';
import { checkObservations, checkPeriodicRoutine, liveWindow, MINUTE } from '../../observations/live-schedule.js';
import { observationContact } from '../../observations/contact.js';
import { readCalendarContact, type ICloudCalendarReader } from '../../observations/calendar.js';
import { createEventKitCalendarReader } from '../../observations/eventkit-calendar.js';
import { observationEventTypes, routinePrompt, type RoutineWindow } from '../../observations/preferences.js';
import { codexQuotaDecision, quotaNotice } from '../../observations/quota.js';
import { createStatusFormatter, type StatusLabels } from '../../observations/status.js';
import { requestWake } from '../../request-wake.js';
import { registerMessageInterceptor, routeInbound } from '../../router.js';
import { sessionDir, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';

import { observationRoutes, type ObservationsConfig } from './config.js';
import { setObservationDeliveryPolicy } from './delivery-policy.js';
import { effectiveRoutine, prepareObservationsController } from './controller.js';
import { openObservationStore } from './store.js';

export async function originalDM(target: ObservationsConfig['target'], requireCodex = true) {
  const group = await getMessagingGroup(target.messagingGroupId);
  const session = await getSession(target.sessionId);
  if (
    !group ||
    group.is_group ||
    group.channel_type !== 'slack' ||
    group.platform_id !== target.platformId ||
    (group.instance ?? 'slack') !== target.instance ||
    group.detached_at ||
    group.denied_at ||
    !session ||
    session.status !== 'active' ||
    session.agent_group_id !== target.augentId ||
    session.messaging_group_id !== group.id ||
    session.thread_id !== null
  )
    return;
  const wirings = await getMessagingGroupAgents(group.id);
  if (
    wirings.length !== 1 ||
    wirings[0].agent_group_id !== target.augentId ||
    // The original DM stays one shared session even when Slack sub-threads are enabled.
    wirings[0].session_mode !== 'shared'
  )
    return;
  if (requireCodex) {
    const provider = await getContainerConfig(target.augentId);
    if ((provider?.provider ?? session.agent_provider) !== 'codex') return;
  }
  return { session, group, instance: group.instance ?? 'slack' };
}

function inboundHas(session: Session, id: string) {
  const file = path.join(sessionDir(session.agent_group_id, session.id), 'inbound.db');
  if (!fs.existsSync(file)) return false;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return !!db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(id);
  } finally {
    db.close();
  }
}

function isOwnerDM(event: InboundEvent, address: NonNullable<Awaited<ReturnType<typeof originalDM>>>, owner: string) {
  if (
    event.channelType !== 'slack' ||
    (event.instance ?? 'slack') !== address.instance ||
    event.platformId !== address.group.platform_id ||
    event.message.kind !== 'chat-sdk' ||
    event.message.isGroup
  )
    return false;
  try {
    const content = JSON.parse(event.message.content);
    return (
      typeof content.senderId === 'string' &&
      'slack:' + content.senderId === owner &&
      !content.author?.isBot &&
      !content.author?.isMe
    );
  } catch {
    return false;
  }
}

export function startObservationHost(
  config: ObservationsConfig,
  delivery: ChannelDeliveryAdapter,
  signal: AbortSignal,
  calendarReader?: ICloudCalendarReader,
) {
  const { target, ruleId } = config;
  const role = ruleId ?? 'Assistant';
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const store = openObservationStore(
    path.join(
      DATA_DIR,
      ruleId
        ? 'observations-routine-' + ruleId + '~' + encodeURIComponent(target.augentId) + '.sqlite'
        : 'observations.sqlite',
    ),
  );
  const scope = JSON.stringify([target.augentId, ruleId ?? null]);
  let state = store.readSchedule(scope);
  let overrides = store.readOverrides(scope);
  let scanInFlight = false;
  let preferences = config.readSettings();
  function atlReaders(timezone: string) {
    const provider = createDeploymentATLProvider(undefined, { timezone, freshnessMs: 0 });
    const sleepProvider = createDeploymentATLProvider(undefined, {
      timezone,
      freshnessMs: 0,
      historyTypeIds: config.sleepTypeIds,
    });
    return {
      current: provider.getATLCurrentState,
      latest: provider.getATLLatestActivity,
      latestSleep: sleepProvider.getATLLatestActivity,
    };
  }
  let readers = ruleId ? undefined : atlReaders(preferences.timezone);
  let settingsChecked = false;
  const readQuota = async () => {
    if (!config.quota) return { status: 'available' as const };
    const gateway = getGatewayProvider();
    let window;
    try {
      window = await gateway.readCodexQuota?.(target.augentId, config.quota.proxyHost);
    } catch {
      /* Treat a provider failure as unknown. */
    }
    return codexQuotaDecision(window, Date.now(), config.quota.minimumRemainingPercent);
  };
  const replaying = new WeakSet<InboundEvent>();
  let checkAt = 0;
  let slackAfter = 0;
  const running = new Set<Promise<void>>();
  let closing = false;

  function interval(name: string, action: () => Promise<void>, ms: number) {
    let busy = false;
    return setInterval(() => {
      if (busy || closing || signal.aborted) return;
      busy = true;
      const pending = action().catch(() => {
        log.warn('Observations operation failed', { operation: name });
      });
      running.add(pending);
      void pending.finally(() => {
        busy = false;
        running.delete(pending);
      });
    }, ms).unref();
  }

  function eventActive(event: ObservationEvent, now = Date.now()) {
    return (
      validObservation(event) &&
      now >= Date.parse(event.observedAt) &&
      now < Date.parse(event.expiresAt) &&
      (event.phase === 'morning' || !(Date.parse(state.sleepObservedAt ?? '') >= Date.parse(event.observedAt)))
    );
  }

  const timers =
    config.scheduleEnabled === false
      ? []
      : [
          interval(
            'schedule',
            async () => {
              const now = Date.now();
              const edited = config.readSettings();
              const routine = effectiveRoutine(edited, ruleId, overrides);
              const zoneChanged = edited.timezone !== preferences.timezone;
              if (!ruleId && zoneChanged) readers = atlReaders(edited.timezone);
              if (
                !settingsChecked ||
                zoneChanged ||
                edited.morningStart !== preferences.morningStart ||
                edited.dayEnd !== preferences.dayEnd ||
                edited.bedtimeStart !== preferences.bedtimeStart
              ) {
                const window = !ruleId && liveWindow(now, edited.timezone, state, edited, routine);
                if (
                  window &&
                  window.phase === state.phase &&
                  window.phase !== 'quiet' &&
                  (state.nextAt ?? 0) >= window.boundary
                ) {
                  state.nextAt = window.phase === 'bedtime' ? window.nextMorning : window.bedtime;
                }
                checkAt = 0;
              }
              if (ruleId && preferences.routineWindows?.[ruleId] !== edited.routineWindows?.[ruleId]) checkAt = 0;
              preferences = edited;
              settingsChecked = true;
              if (now < checkAt) return;
              const admit: Parameters<typeof checkObservations>[3] = async (event) => {
                const reminderPrompt =
                  edited.prompts?.[observationEventTypes[event.phase]] ??
                  (event.phase === 'day' ? routinePrompt : undefined);
                const quota = await readQuota();
                if (quota.status !== 'available') {
                  return {
                    retryAt: quota.retryAt,
                    reason: quota.status === 'low' ? 'wake_deferred_quota_reset' : 'wake_deferred_quota_unknown',
                  };
                }
                const address = await originalDM(target);
                if (!address) return 'wake_pending_host';
                if (signal.aborted || !eventActive(event)) return 'wake_rejected_stale';
                const current = store.wake(event.opportunityId);
                if (current?.admission === 'admitted') return 'duplicate_opportunity';
                const id = observationId(event.opportunityId);
                if (!inboundHas(address.session, id)) {
                  const calendar =
                    ruleId && !config.calendarAuthorized
                      ? undefined
                      : await readCalendarContact(
                          calendarReader,
                          event.phase,
                          Date.now(),
                          edited.timezone,
                          calendarReader && AbortSignal.any([signal, AbortSignal.timeout(1000)]),
                        );
                  if (calendarReader && calendar?.status === 'unavailable' && !signal.aborted) {
                    log.warn('Observations Calendar read unavailable');
                  }
                  if (signal.aborted || !eventActive(event)) return 'wake_rejected_stale';
                  store.reserve(event, address.session.id);
                  const submittedAt = Date.now();
                  let workingNote: AugentNote | undefined;
                  try {
                    if (event.phase === 'morning')
                      workingNote = morningAugentNote(event.phase, address.session.agent_group_id, address.session.id);
                  } catch {
                    log.warn('Observations working note unavailable');
                  }
                  await writeSessionMessage(target.augentId, address.session.id, {
                    id,
                    kind: 'webhook',
                    timestamp: event.observedAt,
                    platformId: address.group.platform_id,
                    channelType: 'slack',
                    content: JSON.stringify({
                      source: OBSERVATIONS_SOURCE,
                      event: event.phase === 'day' ? 'routineAwaken' : 'contact',
                      payload: event,
                      submittedAt: new Date(submittedAt).toISOString(),
                      contact: observationContact(event, submittedAt, edited.timezone, calendar, workingNote),
                      reminderPrompt,
                    }),
                  });
                }
                store.admit(event.opportunityId);
                void requestWake(address.session, 'inbound-message').catch(() => {});
                return 'wake_enqueued';
              };
              const rule = ruleId && (routine as RoutineWindow | undefined);
              // Missing window leaves an otherwise wired periodic target dormant.
              if (ruleId && !rule) return;
              const previousDue = state.nextAt;
              const previousPlan = state.routinePlan;
              scanInFlight = true;
              try {
                const result = rule
                  ? await checkPeriodicRoutine(edited.timezone, rule, state, admit)
                  : await checkObservations(
                      { ...edited, routine, sleepTypeIds: config.sleepTypeIds },
                      state,
                      readers!,
                      admit,
                    );
                if (result || state.nextAt !== previousDue || state.routinePlan !== previousPlan)
                  store.saveCheck(state, result && { ...result, type: 'check', role });
                checkAt = result ? (result.nextAt ? Date.parse(result.nextAt) : Infinity) : (state.nextAt ?? 0);
              } finally {
                scanInFlight = false;
              }
            },
            1000,
          ),
        ];

  async function notify(id: string, address: NonNullable<Awaited<ReturnType<typeof originalDM>>>, reset: number) {
    if (!store.claimNotice(id)) return;
    await delivery.deliver(
      'slack',
      address.group.platform_id,
      null,
      'chat',
      JSON.stringify({ text: quotaNotice(reset, preferences.timezone) }),
      undefined,
      address.instance,
    );
  }

  if (config.quota)
    timers.push(
      interval(
        'quota replay',
        async () => {
          const row = store.due(Date.now());
          if (!row?.payload) return;
          const address = await originalDM(target);
          if (!address || row.session !== address.session.id) {
            store.reschedule(row.id, Date.now() + MINUTE);
            return;
          }
          if (inboundHas(address.session, row.id)) {
            store.clearDeferred(row.id);
            return;
          }
          const quota = await readQuota();
          if (quota.status !== 'available') {
            store.reschedule(row.id, quota.retryAt);
            if (quota.status === 'low') await notify(row.id, address, quota.resetsAt);
            return;
          }
          const event = JSON.parse(row.payload) as InboundEvent;
          const current = await originalDM(target);
          if (!current || current.session.id !== row.session || !isOwnerDM(event, current, target.ownerUserId)) {
            store.reschedule(row.id, Date.now() + MINUTE);
            return;
          }
          replaying.add(event);
          // Save before routing so an interrupted callback can reconcile the native receipt.
          store.reschedule(row.id, Date.now() + 15_000);
          await routeInbound(event);
          if (inboundHas(address.session, row.id)) store.clearDeferred(row.id);
        },
        1000,
      ),
    );

  if (config.slack) {
    const { webhook, labelsFile } = config.slack;
    store.initializeStatusCursor();
    timers.push(
      interval(
        'Slack status feed',
        async () => {
          if (Date.now() < slackAfter) return;
          const cursor = store.statusCursor();
          const row = store.nextStatus(cursor);
          if (!row) return;
          let labels: StatusLabels | undefined;
          if (labelsFile) {
            try {
              labels = JSON.parse(fs.readFileSync(labelsFile, 'utf8'));
            } catch {
              /* A partial edit uses the defaults. */
            }
          }
          const text = createStatusFormatter(preferences.timezone)(row.entry, labels);
          store.markStatus(row.id);
          const response = await fetch(webhook, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, mrkdwn: false, unfurl_links: false, unfurl_media: false }),
          });
          if (!response.ok || (await response.text()).trim() !== 'ok') {
            if (response.status >= 400 && response.status < 500) store.markStatus(cursor);
            slackAfter = Date.now() + MINUTE;
            log.warn('Observations Slack response not confirmed', { status: response.status });
          }
        },
        2000,
      ),
    );
  }

  return {
    async control(caller: Session, name: unknown, args: unknown) {
      // Caller identity is supplied by the Host outbox, never by tool arguments.
      if (
        !config.controllerEnabled ||
        config.scheduleEnabled === false ||
        closing ||
        signal.aborted ||
        caller.id !== target.sessionId ||
        caller.agent_group_id !== target.augentId ||
        caller.messaging_group_id !== target.messagingGroupId ||
        caller.thread_id !== null ||
        !(await originalDM(target, false)) ||
        closing ||
        signal.aborted
      )
        return { error: 'unavailable', message: 'No authorized observations-controller route for this session.' };
      // No awaits after the gate: updates serialize on the Node event loop. Scans own the
      // checkpoint while awaiting readers/admission; editing it then could race their save.
      if (scanInFlight)
        return {
          error: 'busy',
          message: 'An Observations check is in progress. Read the settings again after it finishes.',
        };
      const suspended = checkAt === Infinity;
      if (suspended && name === 'update_obs_settings')
        return { error: 'unavailable', message: 'Routine checks are paused by the Host; edits cannot resume them.' };
      const img = suspended ? { ...state, nextAt: undefined } : state;
      const result = prepareObservationsController(
        name,
        args,
        {
          now: Date.now(),
          prefs: config.readSettings(),
          ruleId,
          state: img,
          overrides,
        },
        (updated, schedule) => {
          const checkpoint = suspended ? state : schedule;
          store.saveControls(scope, updated, checkpoint);
          overrides = updated;
          state = checkpoint;
          if (!suspended) checkAt = 0;
        },
      );
      return result;
    },
    async defer(event: InboundEvent) {
      if (!config.quota || closing || replaying.has(event) || event.channelType !== 'slack') return false;
      const address = await originalDM(target);
      if (!address || !isOwnerDM(event, address, target.ownerUserId)) return false;
      const id = event.message.id + ':' + target.augentId;
      if (store.deferred(id) || inboundHas(address.session, id)) return true;
      const quota = await readQuota();
      if (quota.status === 'available') return false;
      store.defer(id, address.session.id, event, quota.retryAt);
      if (quota.status === 'low') {
        await notify(id, address, quota.resetsAt).catch(() => {
          log.warn('Observations quota notice not confirmed');
        });
      }
      return true;
    },
    authorize: async (
      id: string,
      message: { kind: string; platformId: string | null; channelType: string | null; threadId: string | null },
      content: unknown,
      session: Session,
    ) => {
      const address = await originalDM(target);
      const row = store.wake(id);
      if (
        !address ||
        address.session.id !== session.id ||
        session.agent_group_id !== target.augentId ||
        row?.session !== session.id ||
        !eventActive(JSON.parse(row.payload)) ||
        message.channelType !== 'slack' ||
        message.platformId !== address.group.platform_id ||
        message.threadId !== null ||
        message.kind !== 'chat'
      )
        return false;
      const result = content as {
        observationDecision?: string;
        text?: string;
        files?: unknown;
        type?: unknown;
        operation?: unknown;
      } | null;
      return (
        !!result &&
        result.observationDecision === 'send' &&
        typeof result.text === 'string' &&
        observationText(result.text) === result.text &&
        !result.files &&
        !result.type &&
        !result.operation &&
        store.claim(id)
      );
    },
    finish(id: string, session: Session, outcome: 'posted' | 'skipped') {
      if (
        session.id !== target.sessionId ||
        session.agent_group_id !== target.augentId ||
        store.wake(id)?.session !== session.id
      )
        return;
      store.finish(id, outcome, { type: 'response', role, at: new Date().toISOString(), outcome });
    },
    async stop() {
      closing = true;
      timers.forEach(clearInterval);
      await Promise.allSettled(running);
      store.close();
    },
  };
}

type Runtime = ReturnType<typeof startObservationHost>;
const runtimes = new Map<string, Runtime>();
export async function runObservationsController(caller: Session, name: unknown, args: unknown) {
  const runtime = runtimes.get(caller.id);
  if (!runtime) return { error: 'unavailable', message: 'No active Observations route for this session.' };
  return runtime.control(caller, name, args);
}
registerMessageInterceptor(async (event) => {
  for (const runtime of runtimes.values()) if (await runtime.defer(event)) return true;
  return false;
});
registerDeliveryAction(
  'augents_observation_skip',
  async (content, session) => {
    const id = typeof content.observationId === 'string' && opportunityFromId(content.observationId);
    if (id) runtimes.get(session.id)?.finish(id, session, 'skipped');
  },
  unguarded('local Observations receipt scoped to an already admitted original DM'),
);
registerPostDeliveryHook((message, session) => {
  const id = opportunityFromId(message.inReplyTo);
  if (id) runtimes.get(session.id)?.finish(id, session, 'posted');
});
onHostStart(({ deliveryAdapter, signal }) => {
  for (const config of observationRoutes()) {
    const calendar =
      config.calendar && process.platform === 'darwin' ? createEventKitCalendarReader(config.calendar) : undefined;
    runtimes.set(config.target.sessionId, startObservationHost(config, deliveryAdapter, signal, calendar));
  }
  setObservationDeliveryPolicy(
    (id, message, content, session) =>
      runtimes.get(session.id)?.authorize(id, message, content, session) ?? Promise.resolve(false),
  );
});
onHostShutdown(async () => {
  const previous = [...runtimes.values()];
  runtimes.clear();
  setObservationDeliveryPolicy(undefined);
  await Promise.all(previous.map((runtime) => runtime.stop()));
});
