import { afterEach, beforeEach, expect, test } from 'bun:test';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { selfAwakenPrompt } from './self-awaken.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent, QueryInput } from './providers/types.js';

beforeEach(initTestSessionDb);
afterEach(closeSessionDb);

test('uses the same continuation, isolates scheduled turns, sends only an explicit reply, and skips expired wakes', async () => {
  const old = process.env.NANOCLAW_SELF_WAKE;
  process.env.NANOCLAW_SELF_WAKE = '1';
  const now = Date.now();
  const iso = (n: number) => new Date(n).toISOString();
  const pending = getInboundDb().prepare(`
    INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, content)
    VALUES (?, ?, ?, ?, 'pending', 1, 'slack:D_FIXTURE', 'slack', ?)
  `);
  const addWake = (tail: string, seq: number, expiresAt?: string) => {
    const id = 'wake-277cf402-6aca-44c9-b671-956cb6987bf' + tail;
    const packet = {
      source: 'augent-scheduler',
      event: 'self-awaken',
      eventTime: '2026-12-08T17:00:00',
      timezone: 'America/Los_Angeles',
      payload: {
        id,
        scheduledFor: iso(now - 5000),
        ...(expiresAt && { expiresAt }),
        content: 'Synthetic event ' + tail,
      },
    };
    pending.run('augents-self-awaken:' + id, seq, 'webhook', iso(now), JSON.stringify(packet));
    return packet;
  };
  pending.run('before', 2, 'chat-sdk', iso(now), JSON.stringify({ sender: 'owner', text: 'Earlier chat.' }));
  const notify = addWake('0', 4);
  const silent = addWake('1', 6);
  const expired = addWake('2', 8, iso(now - 1));
  pending.run('after', 10, 'chat-sdk', iso(now), JSON.stringify({ sender: 'owner', text: 'Later chat.' }));
  const calls: QueryInput[] = [];
  const controller = new AbortController();
  const provider = {
    query(input: QueryInput) {
      const index = calls.push(input);
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: 'same-chat' };
        if (index === 2) yield { type: 'text', text: '<message to="owner">Not the final reply</message>' };
        yield {
          type: 'result',
          text: index === 2 ? '{"action":"send","text":"Your reminder."}' : index === 3 ? '{"action":"skip"}' : '',
        };
        if (index === 4) controller.abort();
      }
      return {
        events: events(),
        end() {},
        abort() {},
        push() {
          throw new Error('Unexpected batched input');
        },
      };
    },
  } as unknown as AgentProvider;
  try {
    await runPollLoop({
      provider,
      providerName: 'codex',
      providerContract: {
        textDelivery: 'mid-turn-complete',
        commands: {
          formatting: 'native',
        },
      } as never,
      cwd: '/',
      signal: controller.signal,
    });
    expect(calls).toHaveLength(4);
    expect(calls[0]?.prompt).toContain('Earlier chat.');
    expect(calls[1]?.continuation).toBe('same-chat');
    expect(JSON.parse(calls[1]!.prompt)).toEqual(notify);
    expect(calls[1]?.systemContext?.instructions).toContain('not a new user message');
    expect(JSON.parse(calls[2]!.prompt)).toEqual(silent);
    expect(calls[3]?.prompt).toContain('Later chat.');
    expect(
      getOutboundDb()
        .prepare('SELECT status FROM processing_ack WHERE message_id=?')
        .get('augents-self-awaken:' + expired.payload.id),
    ).toEqual({ status: 'completed' });
    expect(getOutboundDb().prepare('SELECT in_reply_to, platform_id, content FROM messages_out').all()).toEqual([
      {
        in_reply_to: 'augents-self-awaken:' + notify.payload.id,
        platform_id: 'slack:D_FIXTURE',
        content: JSON.stringify({ text: 'Your reminder.' }),
      },
    ]);
  } finally {
    if (old === undefined) delete process.env.NANOCLAW_SELF_WAKE;
    else process.env.NANOCLAW_SELF_WAKE = old;
  }
}, 5_000);

test('normalizes an old persisted packet without accepting an unrelated source', () => {
  const now = Date.now();
  const id = 'wake-277cf402-6aca-44c9-b671-956cb6987bf7';
  const packet = {
    source: 'augents-scheduler', event: 'self-awaken',
    eventTime: new Date(now).toISOString(), timezone: 'UTC',
    payload: { id, content: 'Scheduled before rollout', scheduledFor: new Date(now - 1000).toISOString() },
  };
  const row = { id: 'augents-self-awaken:' + id, kind: 'webhook', content: JSON.stringify(packet) };
  expect(JSON.parse(selfAwakenPrompt(row, now)!)).toEqual({ ...packet, source: 'augent-scheduler' });
  expect(selfAwakenPrompt({ ...row, content: JSON.stringify({ ...packet, source: 'unexpected' }) }, now)).toBeUndefined();
});
