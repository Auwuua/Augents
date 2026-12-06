import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

import type { InboundEvent } from '../../channels/adapter.js';

const tests = vi.hoisted(() => ({
  root: '',
  readQuota: vi.fn(),
  current: vi.fn(),
  latest: vi.fn(),
  wake: vi.fn(),
  replay: vi.fn(),
  write: vi.fn(),
}));
const target = {
  augentId: 'ag-example',
  sessionId: 'sess-example',
  messagingGroupId: 'mg-example',
  ownerUserId: 'slack:UTEST',
  platformId: 'slack:DTEST',
  instance: 'slack-example',
};
const session = {
  id: target.sessionId,
  agent_group_id: target.augentId,
  messaging_group_id: target.messagingGroupId,
  thread_id: null,
  agent_provider: 'codex',
  status: 'active' as const,
  container_status: 'idle' as const,
  last_active: null,
  created_at: '',
};

vi.mock('../../config.js', async (load) => {
  tests.root = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-obs-wiring-'));
  return { ...(await load<Record<string, unknown>>()), DATA_DIR: tests.root };
});
vi.mock('../../db/container-configs.js', () => ({ getContainerConfig: async () => ({ provider: 'codex' }) }));
vi.mock('../../db/messaging-groups.js', () => ({
  getMessagingGroup: async () => ({
    id: target.messagingGroupId,
    platform_id: 'slack:DTEST',
    instance: 'slack-example',
    channel_type: 'slack',
    is_group: 0,
  }),
  getMessagingGroupAgents: async () => [{ agent_group_id: target.augentId, session_mode: 'shared', threads: 0 }],
}));
vi.mock('../../db/sessions.js', () => ({ getSession: async () => session }));
vi.mock('../../delivery.js', () => ({ registerDeliveryAction: vi.fn(), registerPostDeliveryHook: vi.fn() }));
vi.mock('../../gateway-providers/index.js', () => ({
  getGatewayProvider: () => ({ readCodexQuota: tests.readQuota }),
  resetGatewayProvider: vi.fn(),
}));
vi.mock('../../observations/index.js', () => ({
  createDeploymentATLProvider: () => ({ getATLCurrentState: tests.current, getATLLatestActivity: tests.latest }),
}));
vi.mock('../../request-wake.js', () => ({ requestWake: tests.wake }));
vi.mock('../../router.js', () => ({ registerMessageInterceptor: vi.fn(), routeInbound: tests.replay }));
vi.mock('../../session-manager.js', () => ({ sessionDir: () => tests.root, writeSessionMessage: tests.write }));

import { startObservationHost } from './host.js';
import { openObservationStore } from './store.js';
import { loadObservationSettings } from '../../observations/preferences.js';

it('uses the original DM and restores a protected private message only after a fresh quota read', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T04:00:00Z'));
  const store = openObservationStore(path.join(tests.root, 'observations.sqlite'));
  store.saveCheck({ morningComplete: '2026-12-03' });
  store.close();

  const inbound = new Database(path.join(tests.root, 'inbound.db'));
  inbound.exec('CREATE TABLE messages_in (id TEXT PRIMARY KEY)');
  tests.write.mockImplementation(async (_group, _session, message: { id: string }) => {
    inbound.prepare('INSERT INTO messages_in VALUES (?)').run(message.id);
  });
  tests.replay.mockImplementation(async (event: InboundEvent) => {
    inbound.prepare('INSERT INTO messages_in VALUES (?)').run(event.message.id + ':' + target.augentId);
  });
  const fetchTime = () => new Date().toISOString();
  tests.current.mockImplementation(async () => ({
    source: 'atimelogger-cloud',
    status: 'idle',
    availability: 'available',
    observedAt: new Date(Date.now() - 15_000).toISOString(),
    timers: [],
  }));
  tests.latest.mockImplementation(async () => ({
    source: 'atimelogger-cloud',
    status: 'found',
    availability: 'available',
    observedAt: fetchTime(),
    activity: {
      category: { id: 'different-category' },
      startedAt: '2026-12-04T02:00:00Z',
      endedAt: '2026-12-04T03:00:00Z',
    },
  }));
  tests.wake.mockResolvedValue(true);
  const reset = Date.now() + 20_000;
  let used = 0;
  tests.readQuota.mockImplementation(async () => ({
    usedPercent: used,
    resetsAt: used ? reset : Date.now() + 3600_000,
  }));
  const deliver = vi.fn(async () => 'offline-dm-receipt');
  const preferencesFile = path.join(tests.root, 'observations-settings.json');
  fs.writeFileSync(preferencesFile, '{"timezone":"America/Los_Angeles","prompts":{"day":"Synthetic daytime wording"}}');
  const runtime = startObservationHost(
    {
      target,
      sleepTypeIds: ['sleep'],
      readSettings: loadObservationSettings(tests.root),
      quota: { minimumRemainingPercent: 2 },
    },
    { deliver },
    new AbortController().signal,
  );
  try {
    await vi.advanceTimersByTimeAsync(1000);
    const message = tests.write.mock.calls[0]?.[2];
    expect(message).toMatchObject({ kind: 'webhook', platformId: 'slack:DTEST', channelType: 'slack' });
    expect(tests.write.mock.calls[0]?.slice(0, 2)).toEqual([target.augentId, target.sessionId]);
    expect(tests.wake).toHaveBeenCalledWith(session, 'inbound-message');
    const contact = JSON.parse(message.content);
    expect(contact.reminderPrompt).toBe('Synthetic daytime wording');
    expect(contact.submittedAt).toBe('2026-12-04T04:00:01.000Z');
    expect(contact.contact).toEqual({
      source: 'augents-observations',
      event: 'contact',
      eventType: 'daytimeCheckIn',
      eventTime: '2026-12-03T20:00:01',
      timezone: 'America/Los_Angeles',
      payload: {
        aTimeLogger: { status: 'idle', checkedAt: '12-03 19:59', lastActivityEndedAt: '12-03 19:00' },
        appleCalendar: { status: 'unavailable' },
      },
    });
    const id = contact.payload.opportunityId;
    const reply = { kind: 'chat', platformId: 'slack:DTEST', channelType: 'slack', threadId: null };
    const text = { observationDecision: 'send', text: 'Synthetic greeting' };
    expect(await runtime.authorize(id, { ...reply, platformId: 'slack:DOTHER' }, text, session)).toBe(false);
    expect(await runtime.authorize(id, reply, text, session)).toBe(true);
    expect(await runtime.authorize(id, reply, text, session)).toBe(false);
    runtime.finish(id, session, 'posted');
    used = 100;
    const event: InboundEvent = {
      channelType: 'slack',
      platformId: 'slack:DTEST',
      instance: 'slack-example',
      threadId: null,
      message: {
        id: 'synthetic-original',
        kind: 'chat-sdk',
        content: '{"senderId":"UTEST","text":"Question"}',
        timestamp: fetchTime(),
        isGroup: false,
      },
    };
    expect(await runtime.defer(event)).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]).toEqual(expect.arrayContaining(['slack:DTEST', 'slack-example']));
    used = 0;
    await vi.advanceTimersByTimeAsync(78_000);
    expect(tests.replay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(tests.replay).toHaveBeenCalledExactlyOnceWith(event);
    expect(tests.current).toHaveBeenCalledTimes(1);
  } finally {
    await runtime.stop();
    inbound.close();
    vi.useRealTimers();
    fs.rmSync(tests.root, { recursive: true, force: true });
  }
});
