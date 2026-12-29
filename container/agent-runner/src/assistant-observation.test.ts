import { afterEach, beforeEach, expect, test } from 'bun:test';
import { observationId, type ObservationEvent } from './assistant-observation.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent, QueryInput } from './providers/types.js';

beforeEach(initTestSessionDb);
afterEach(closeSessionDb);

test('an observation uses the existing continuation and one raw reply to the trusted DM', async () => {
  const now = Date.now();
  const iso = (time: number) => new Date(time).toISOString();
  const pending = getInboundDb().prepare(`
    INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
    VALUES (?, ?, ?, 'pending', 1, 'slack:D_SYNTHETIC', 'slack', ?)
  `);
  pending.run(
    'before',
    'chat-sdk',
    iso(now - 2),
    JSON.stringify({ sender: 'owner', text: 'Earlier chat. Skip my next reminder.' }),
  );
  const packet: ObservationEvent = {
    opportunityId: 'morning-2026-12-04',
    phase: 'morning',
    source: 'atimelogger-cloud',
    reason: 'morning_sleep_interval_ended',
    observedAt: iso(now - 1),
    expiresAt: iso(now + 150_000),
    endedAt: iso(now - 15_000),
    status: 'idle',
  };
  const id = observationId(packet.opportunityId);
  const contact = {
    source: 'augents-observations',
    event: 'contact',
    eventType: 'morningGreeting',
    eventTime: '2026-12-04T08:30:00',
    timezone: 'America/Los_Angeles',
    payload: {
      aTimeLogger: { status: 'idle', checkedAt: '12-04 08:29', lastSleepEndedAt: '12-04 08:14' },
      appleCalendar: {
        status: 'noActiveEvent',
        today: [{ startsAt: '12-04 11:30', endsAt: '12-04 12:00', link: 'https://example.org/events/fixture' }],
      },
    },
  };
  pending.run(
    id,
    'webhook',
    packet.observedAt,
    JSON.stringify({
      source: 'augents-observations',
      event: 'contact',
      payload: packet,
      contact,
      reminderPrompt: 'Synthetic morning wording',
    }),
  );
  pending.run('after', 'chat', iso(now), JSON.stringify({ sender: 'owner', text: 'What was the observation?' }));
  const calls: QueryInput[] = [];
  const controller = new AbortController();
  const provider = {
    query(input: QueryInput) {
      calls.push(input);
      const index = calls.length;
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: 'original-codex-thread' };
        yield {
          type: 'result',
          text: index === 2 ? '{"action":"skip","text":"早安，今天感觉怎么样？"}' : '',
        };
        if (index === 3) controller.abort();
      }
      return {
        events: events(),
        end() {},
        abort() {},
        push() {
          throw new Error('Observation unexpectedly steered a turn');
        },
      };
    },
  } as AgentProvider;

  await runPollLoop({ provider, providerName: 'codex', cwd: '/', signal: controller.signal });
  expect(calls).toHaveLength(3);
  expect(calls[0]?.prompt).toContain('Earlier chat.');
  expect(calls[1]?.continuation).toBe('original-codex-thread');
  expect(JSON.parse(calls[1]!.prompt)).toEqual(contact);
  expect(calls[1]?.prompt).not.toContain('What was the observation?');
  expect(calls[1]?.systemContext?.instructions).toContain('Synthetic morning wording');
  expect(calls[1]?.systemContext?.instructions).toContain('for this morning greeting');
  expect(calls[1]?.systemContext?.instructions).toContain('only if the user explicitly asks');
  expect(calls[1]?.prompt).not.toContain('Synthetic morning wording');
  expect(calls[1]?.systemContext?.instructions).not.toContain('To skip');
  expect(calls[2]?.continuation).toBe('original-codex-thread');
  expect(calls[2]?.prompt).toContain('What was the observation?');
  expect(getOutboundDb().prepare('SELECT in_reply_to, platform_id, content FROM messages_out').all()).toEqual([
    {
      in_reply_to: id,
      platform_id: 'slack:D_SYNTHETIC',
      content: JSON.stringify({ text: '早安，今天感觉怎么样？', observationDecision: 'send' }),
    },
  ]);
});

test('a short-focus wake reaches the original conversation and consecutive reminders can be skipped', async () => {
  const now = Date.now();
  const iso = (time: number) => new Date(time).toISOString();
  const inbound = getInboundDb().prepare(`
    INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, content)
    VALUES (?, ?, ?, ?, 'pending', 1, 'slack:D_SYNTHETIC', 'slack', ?)
  `);
  inbound.run(
    'owner',
    2,
    'chat-sdk',
    iso(now - 2000),
    JSON.stringify({ sender: 'owner', text: '接下来一小时不用提醒。' }),
  );
  const contacts: object[] = [];
  const routinePrompt =
    'This is a routine wake from the Observations module. Use this time as you see fit, guided by your persona, interests, responsibilities, and the available context. You may explore something, work on a task, contact the user, or simply remain silent. See nextCheckAt for the next routine check.';
  const event = (seq: number, phase = 'day') => {
    const opportunityId = phase + '-' + (now - seq);
    const id = observationId(opportunityId);
    const bedtime = phase === 'bedtime';
    const running = seq === 4;
    const startedAt = iso(now - 3 * 60_000);
    const activeTimers = [{ activityType: 'Focus-Work', startedAt, elapsedMinutes: 2 }];
    const payload = {
      opportunityId,
      phase,
      source: 'atimelogger-cloud',
      reason: bedtime ? 'bedtime_sleep_timer_missing' : 'routine_awaken',
      observedAt: iso(now - 1000),
      expiresAt: iso(now + 150_000),
      ...(!bedtime && { nextCheckAt: iso(now + 1800_000) }),
      ...(running ? { activeTimers } : !bedtime && { endedAt: iso(now - 3600_000) }),
      status: running ? 'running' : bedtime ? 'idle' : 'paused',
    };
    const contact = {
      source: 'augents-observations',
      event: bedtime ? 'contact' : 'routineAwaken',
      ...(bedtime ? { eventType: 'bedtimeCheckIn' } : { nextCheckAt: '12-04 16:00' }),
      eventTime: '2026-12-04T15:30:00',
      timezone: 'America/Los_Angeles',
      payload: {
        aTimeLogger: {
          status: payload.status,
          checkedAt: '12-04 15:29',
          ...(running
            ? { activeTimers: [{ activityType: 'Focus-Work', startedAt: '12-04 15:27', elapsedMinutes: 2 }] }
            : !bedtime && { lastActivity: { endedAt: '12-04 14:29' } }),
        },
        ...(!bedtime && { appleCalendar: { status: 'unavailable' } }),
      },
    };
    contacts.push(contact);
    inbound.run(
      id,
      seq,
      'webhook',
      payload.observedAt,
      JSON.stringify({
        source: 'augents-observations',
        event: contact.event,
        payload,
        contact,
        ...(!bedtime && { reminderPrompt: routinePrompt }),
      }),
    );
    return id;
  };
  const first = event(4);
  const next = event(6);
  const night = event(8, 'bedtime');
  const skip = { action: 'skip' };
  const controller = new AbortController();
  let calls = 0;
  const provider = {
    query(input: QueryInput) {
      const index = ++calls;
      if (index > 1) expect(JSON.parse(input.prompt)).toEqual(contacts[index - 2]);
      if (index === 2 || index === 3) {
        expect(input.systemContext?.instructions).toContain(routinePrompt);
        expect(input.systemContext?.instructions).toContain('{"action":"skip"}');
      } else {
        expect(input.systemContext?.instructions ?? '').not.toContain(routinePrompt);
      }
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: 'same-thread' };
        yield { type: 'result', text: index === 1 ? '' : JSON.stringify(skip) };
        if (index === 4) controller.abort();
      }
      return { events: events(), end() {}, abort() {}, push() {} };
    },
  } as unknown as AgentProvider;
  await runPollLoop({ provider, providerName: 'codex', cwd: '/', signal: controller.signal });
  expect(getOutboundDb().prepare('SELECT kind, in_reply_to, content FROM messages_out ORDER BY seq').all()).toEqual([
    {
      kind: 'system',
      in_reply_to: first,
      content: JSON.stringify({ action: 'augents_observation_skip', observationId: first }),
    },
    {
      kind: 'system',
      in_reply_to: next,
      content: JSON.stringify({ action: 'augents_observation_skip', observationId: next }),
    },
    {
      kind: 'system',
      in_reply_to: night,
      content: JSON.stringify({ action: 'augents_observation_skip', observationId: night }),
    },
  ]);
});
