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
import type { ICloudCalendarReader } from '../../observations/calendar.js';
import { observationsConfig } from './config.js';

it('keeps the original DM and quota scheduling when the Calendar file is malformed', async () => {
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
      category: { id: 'different-category', name: 'Work' },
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
  fs.writeFileSync(
    preferencesFile,
    '{"timezone":"America/Los_Angeles","prompts":{"daytimeCheckIn":"Synthetic daytime wording"}}',
  );
  vi.stubEnv('NANOCLAW_DEPLOYMENT_ROOT', tests.root);
  vi.stubEnv('NANOCLAW_OBSERVATIONS_CONFIG', 'observations-live.json');
  vi.stubEnv('OBSERVATIONS_SLACK_WEBHOOK', '');
  fs.writeFileSync(path.join(tests.root, '.env'), '');
  fs.writeFileSync(path.join(tests.root, 'bad-calendar.json'), '{');
  fs.writeFileSync(
    path.join(tests.root, 'observations-live.json'),
    JSON.stringify({
      target,
      sleepTypeIds: ['sleep'],
      quota: { minimumRemainingPercent: 2 },
      calendarFile: 'bad-calendar.json',
    }),
  );
  const config = observationsConfig()!;
  expect(config.calendar).toBeUndefined();
  const runtime = startObservationHost(config, { deliver }, new AbortController().signal);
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
        aTimeLogger: {
          status: 'idle',
          checkedAt: '12-03 19:59',
          lastActivityEndedAt: '12-03 19:00',
          lastActivityType: 'Focus-Work',
        },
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
    vi.unstubAllEnvs();
    inbound.close();
    vi.useRealTimers();
    fs.rmSync(tests.root, { recursive: true, force: true });
  }
});

it('reads Calendar only for admitted candidates and keeps the same schedule and wake IDs', async () => {
  vi.useFakeTimers();
  const observationsFile = path.join(tests.root, 'observations.sqlite');
  const run = async (calendar: ICloudCalendarReader) => {
    fs.mkdirSync(tests.root, { recursive: true });
    fs.writeFileSync(path.join(tests.root, 'observations-settings.json'), '{"timezone":"America/Los_Angeles"}');
    const store = openObservationStore(observationsFile);
    store.saveCheck({ morningComplete: '2026-12-03' });
    store.close();
    vi.setSystemTime(new Date('2026-12-03T20:00:00Z'));
    tests.write.mockReset().mockResolvedValue(undefined);
    tests.wake.mockClear().mockResolvedValue(true);
    let running = true;
    tests.current.mockImplementation(async () => ({
      source: 'atimelogger-cloud',
      status: running ? 'running' : 'idle',
      availability: 'available',
      observedAt: new Date().toISOString(),
      timers: running ? [{ id: 'fixture', status: 'running', category: { id: 'work' } }] : [],
    }));
    tests.latest.mockImplementation(async () => ({
      source: 'atimelogger-cloud',
      status: 'found',
      availability: 'available',
      observedAt: new Date().toISOString(),
      activity: { category: { id: 'other' }, startedAt: '2026-12-03T17:00:00Z', endedAt: '2026-12-03T18:00:00Z' },
    }));
    const config = { target, sleepTypeIds: ['sleep'], readSettings: loadObservationSettings(tests.root) };
    const delivery = { deliver: vi.fn() };
    const reader = vi.fn(calendar);
    const start = () => startObservationHost(config, delivery, new AbortController().signal, reader);
    const checkpoint = () => {
      const current = openObservationStore(observationsFile);
      try {
        return current.readSchedule();
      } finally {
        current.close();
      }
    };
    let runtime = start();
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.write).not.toHaveBeenCalled();
      expect(reader).not.toHaveBeenCalled();
      running = false;
      vi.setSystemTime(new Date('2026-12-03T20:30:00Z'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(reader).toHaveBeenCalledTimes(1);
      expect(tests.wake).toHaveBeenCalledTimes(1);
      const packet = JSON.parse(tests.write.mock.calls[0]?.[2].content);
      const nextAt = checkpoint().nextAt;
      await runtime.stop();
      runtime = start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.wake).toHaveBeenCalledTimes(1);
      expect(reader).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2026-12-04T08:15:00Z'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.wake).toHaveBeenCalledTimes(2);
      expect(reader).toHaveBeenCalledTimes(1);
      const bedtime = JSON.parse(tests.write.mock.calls[1]?.[2].content);
      expect(bedtime.contact.eventType).toBe('bedtimeCheckIn');
      expect(bedtime.contact.payload).not.toHaveProperty('appleCalendar');
      tests.latest.mockImplementation(async () => ({
        source: 'atimelogger-cloud',
        status: 'found',
        availability: 'available',
        observedAt: new Date().toISOString(),
        activity: { category: { id: 'sleep' }, startedAt: '2026-12-04T08:55:00Z', endedAt: '2026-12-04T15:20:00Z' },
      }));
      const notePath = path.join(tests.root, 'working-note.json');
      fs.writeFileSync(notePath, JSON.stringify({ text: 'Current weekend deadline', updatedAt: '2026-12-04T15:29:00Z' }));
      vi.stubEnv('NANOCLAW_AUGENT_NOTES_FILE', notePath);
      vi.stubEnv('NANOCLAW_AUGENT_NOTES_GROUP_ID', target.augentId);
      vi.stubEnv('NANOCLAW_AUGENT_NOTES_SESSION_ID', target.sessionId);
      vi.setSystemTime(new Date('2026-12-04T15:30:00Z'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.wake).toHaveBeenCalledTimes(3);
      expect(reader).toHaveBeenCalledTimes(2);
      const morning = JSON.parse(tests.write.mock.calls[2]?.[2].content);
      expect(morning.contact.payload.workingNote).toEqual({
        text: 'Current weekend deadline', updatedAt: '2026-12-04T15:29:00Z',
      });
      expect(bedtime.contact.payload).not.toHaveProperty('workingNote');
      expect(packet.contact.payload).not.toHaveProperty('workingNote');
      expect(morning.contact.eventType).toBe('morningGreeting');
      expect(morning.contact.payload.appleCalendar).toHaveProperty('status');
      return {
        nextAt,
        id: packet.payload.opportunityId,
        submittedAt: packet.submittedAt,
        calendar: packet.contact.payload.appleCalendar,
      };
    } finally {
      await runtime.stop();
      fs.rmSync(tests.root, { recursive: true, force: true });
    }
  };
  try {
    const busy = await run(async () => ({
      status: 'available',
      events: [
        { kind: 'timed', availability: 'busy', startsAt: '2026-12-03T20:00:00Z', endsAt: '2026-12-03T20:55:00Z' },
      ],
    }));
    const unavailable = await run(async () => ({ status: 'unavailable' }));
    expect(busy.calendar).toMatchObject({ status: 'busy' });
    expect(unavailable.calendar).toEqual({ status: 'unavailable' });
    expect(busy).toMatchObject({
      id: unavailable.id,
      nextAt: unavailable.nextAt,
      submittedAt: unavailable.submittedAt,
    });
  } finally {
    vi.useRealTimers();
  }
});
