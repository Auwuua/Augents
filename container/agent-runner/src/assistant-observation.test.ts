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
  pending.run(
    id,
    'webhook',
    packet.observedAt,
    JSON.stringify({
      source: 'augents-observations',
      event: 'contact',
      payload: packet,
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
  expect(calls[1]?.prompt).toContain('source="augents-observations"');
  expect(calls[1]?.prompt).toContain(packet.endedAt!);
  expect(calls[1]?.prompt).not.toContain('What was the observation?');
  expect(calls[1]?.systemContext?.instructions).toContain('Synthetic morning wording');
  expect(calls[1]?.systemContext?.instructions).toContain('always choose send');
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

test('consecutive reminders can each be skipped based on the original conversation', async () => {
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
  const event = (seq: number) => {
    const opportunityId = 'day-' + (now - seq);
    const id = observationId(opportunityId);
    const payload = {
      opportunityId,
      phase: 'day',
      source: 'atimelogger-cloud',
      reason: 'activity_grace_elapsed',
      observedAt: iso(now - 1000),
      expiresAt: iso(now + 150_000),
      endedAt: iso(now - 3600_000),
      status: seq === 4 ? 'paused' : 'idle',
    };
    inbound.run(
      id,
      seq,
      'webhook',
      payload.observedAt,
      JSON.stringify({ source: 'augents-observations', event: 'contact', payload }),
    );
    return id;
  };
  const first = event(4);
  const next = event(6);
  const skip = { action: 'skip' };
  const controller = new AbortController();
  let calls = 0;
  const provider = {
    query() {
      const index = ++calls;
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: 'same-thread' };
        yield { type: 'result', text: index === 1 ? '' : JSON.stringify(skip) };
        if (index === 3) controller.abort();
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
  ]);
});
