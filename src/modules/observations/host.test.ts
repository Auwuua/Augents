import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

import type { InboundEvent } from '../../channels/adapter.js';

const tests = vi.hoisted(() => ({
  root: '',
  readQuota: vi.fn(),
  provider: vi.fn(),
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
const friend = {
  ...target,
  augentId: 'ag-friend',
  sessionId: 'sess-friend',
  messagingGroupId: 'mg-friend',
  platformId: 'slack:DFRIEND',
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
  getMessagingGroup: async (id: string) => ({
    id,
    platform_id: (id === friend.messagingGroupId ? friend : target).platformId,
    instance: 'slack-example',
    channel_type: 'slack',
    is_group: 0,
  }),
  getMessagingGroupAgents: async (id: string) => [
    { agent_group_id: (id === friend.messagingGroupId ? friend : target).augentId, session_mode: 'shared', threads: 1 },
  ],
}));
vi.mock('../../db/sessions.js', () => ({
  getSession: async (id: string) =>
    id === friend.sessionId
      ? { ...session, id, agent_group_id: friend.augentId, messaging_group_id: friend.messagingGroupId }
      : session,
}));
vi.mock('../../delivery.js', () => ({ registerDeliveryAction: vi.fn(), registerPostDeliveryHook: vi.fn() }));
vi.mock('../../gateway-providers/index.js', () => ({
  getGatewayProvider: () => ({ readCodexQuota: tests.readQuota }),
  resetGatewayProvider: vi.fn(),
}));
vi.mock('../../observations/index.js', () => ({
  createDeploymentATLProvider: () => {
    tests.provider();
    return { getATLCurrentState: tests.current, getATLLatestActivity: tests.latest };
  },
}));
vi.mock('../../request-wake.js', () => ({ requestWake: tests.wake }));
vi.mock('../../router.js', () => ({ registerMessageInterceptor: vi.fn(), routeInbound: tests.replay }));
vi.mock('../../session-manager.js', () => ({ sessionDir: () => tests.root, writeSessionMessage: tests.write }));

import { startObservationHost } from './host.js';
import { openObservationStore } from './store.js';
import { loadObservationSettings, routinePrompt } from '../../observations/preferences.js';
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
    expect(contact.reminderPrompt).toBe(
      "This is a routine wake from the Observations module. Use this time as you see fit, guided by your persona, interests, responsibilities, and the available context. You may explore something, work on a task, contact the user, or simply remain silent. See nextCheckAt for the next routine check.",
    );
    expect(contact.submittedAt).toBe('2026-12-04T04:00:01.000Z');
    expect(contact.contact).toEqual({
      source: 'augents-observations',
      event: 'routineAwaken',
      eventTime: '12-03 20:00',
      nextCheckAt: '12-03 20:30',
      timezone: 'America/Los_Angeles',
      payload: {
        aTimeLogger: {
          status: 'idle',
          checkedAt: '12-03 19:59',
          lastActivity: { endedAt: '12-03 19:00', activityType: 'Focus-Work' },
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
      fs.writeFileSync(
        notePath,
        JSON.stringify({ text: 'Current weekend deadline', updatedAt: '2026-12-04T15:29:00Z' }),
      );
      vi.stubEnv('NANOCLAW_AUGENT_NOTES_FILE', notePath);
      vi.stubEnv('NANOCLAW_AUGENT_NOTES_GROUP_ID', target.augentId);
      vi.stubEnv('NANOCLAW_AUGENT_NOTES_SESSION_ID', target.sessionId);
      vi.setSystemTime(new Date('2026-12-04T15:30:00Z'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.wake).toHaveBeenCalledTimes(3);
      expect(reader).toHaveBeenCalledTimes(2);
      const morning = JSON.parse(tests.write.mock.calls[2]?.[2].content);
      expect(morning.contact.payload.workingNote).toEqual({
        text: 'Current weekend deadline',
        updatedAt: '2026-12-04T15:29:00Z',
      });
      expect(bedtime.contact.payload).not.toHaveProperty('workingNote');
      expect(packet.contact.payload).not.toHaveProperty('workingNote');
      expect(morning.contact.eventType).toBe('morningGreeting');
      expect(morning.contact).not.toHaveProperty('nextCheckAt');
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

it.each([false, true])(
  'keeps caretaker/periodic sources and original DMs separate even on overlapping ticks (friend calendar %s)',
  async (authorized) => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.setSystemTime(new Date('2026-12-04T03:00:00Z'));
    fs.mkdirSync(tests.root, { recursive: true });
    const file = path.join(tests.root, 'observations-settings.json');
    const initial = {
      timezone: 'America/Los_Angeles',
      routineWindows: { friend: { windowStart: '19:00', windowEnd: '22:00' } },
      prompts: { routineAwaken: 'Previous custom routine wording' },
    };
    fs.writeFileSync(file, JSON.stringify(initial));
    const settings = loadObservationSettings(tests.root);
    const store = openObservationStore(path.join(tests.root, 'observations.sqlite'));
    store.saveCheck({ morningComplete: '2026-12-03' });
    store.close();
    const status = () => ({
      source: 'atimelogger-cloud',
      availability: 'available',
      readFrom: 'cloud',
      observedAt: new Date().toISOString(),
    });
    tests.current.mockImplementation(async () => ({ ...status(), status: 'idle', timers: [] }));
    tests.latest.mockImplementation(async () => ({ ...status(), status: 'empty', activity: null }));
    const cal = vi.fn<ICloudCalendarReader>(async () => ({ status: 'available', events: [] }));
    const wire = { deliver: vi.fn(async () => 'offline') };
    const signal = new AbortController();
    const periodic = startObservationHost(
      { ruleId: 'friend', target: friend, sleepTypeIds: [], readSettings: settings, calendarAuthorized: authorized },
      wire,
      signal.signal,
      cal,
    );
    expect(tests.provider).not.toHaveBeenCalled();
    const caretaker = startObservationHost(
      { target, sleepTypeIds: ['sleep'], readSettings: settings },
      wire,
      signal.signal,
    );
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.current).toHaveBeenCalledTimes(1);
      expect(tests.latest).toHaveBeenCalledTimes(1);
      expect(cal).toHaveBeenCalledTimes(authorized ? 1 : 0);
      expect(tests.write).toHaveBeenCalledTimes(2);
      const packets = tests.write.mock.calls.map(([group, s, msg]) => ({
        group,
        s,
        p: JSON.parse(msg.content),
        dm: msg.platformId,
      }));
      const a = packets.find((x) => x.group === target.augentId)!;
      const b = packets.find((x) => x.group === friend.augentId)!;
      expect(a).toMatchObject({
        s: target.sessionId,
        dm: target.platformId,
        p: { event: 'routineAwaken', contact: { payload: { aTimeLogger: { status: 'idle' } } } },
      });
      expect(b).toMatchObject({
        s: friend.sessionId,
        dm: friend.platformId,
        p: { event: 'routineAwaken', contact: { nextCheckAt: '12-03 19:30' } },
      });
      expect(b.p.contact.payload).toEqual(authorized ? { appleCalendar: { status: 'noActiveEvent' } } : {});
      expect(JSON.stringify(b.p)).not.toContain('atimelogger-cloud');
      expect(a.p.reminderPrompt).toBe(initial.prompts.routineAwaken);
      expect(b.p.reminderPrompt).toBe(initial.prompts.routineAwaken);
      const message = { kind: 'chat', platformId: target.platformId, channelType: 'slack', threadId: null };
      const text = { observationDecision: 'send', text: 'Fixture reply' };
      expect(await periodic.authorize(b.p.payload.opportunityId, message, text, session)).toBe(false);
      expect(await caretaker.authorize(a.p.payload.opportunityId, message, text, session)).toBe(true);
      expect(
        await periodic.authorize(b.p.payload.opportunityId, { ...message, platformId: friend.platformId }, text, {
          ...session,
          id: friend.sessionId,
          agent_group_id: friend.augentId,
          messaging_group_id: friend.messagingGroupId,
        }),
      ).toBe(true);

      // Update the shared user setting mid-run, preserving both independent
      // clocks. Neither running Host timer should require a restart.
      const replacement = file + '.new';
      fs.writeFileSync(replacement, JSON.stringify({ ...initial, prompts: { routineAwaken: routinePrompt } }));
      fs.renameSync(replacement, file);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tests.write).toHaveBeenCalledTimes(2);
      vi.setSystemTime(new Date('2026-12-04T03:30:01Z'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tests.write).toHaveBeenCalledTimes(4);
      for (const [group, sessionId, msg] of tests.write.mock.calls.slice(2)) {
        expect(sessionId).toBe(group === friend.augentId ? friend.sessionId : target.sessionId);
        const packet = JSON.parse(msg.content);
        expect(packet.reminderPrompt).toBe(routinePrompt);
        expect(packet.contact.nextCheckAt).toBe('12-03 20:00');
        if (group === friend.augentId) expect(packet.contact.payload).not.toHaveProperty('aTimeLogger');
      }
    } finally {
      await Promise.all([periodic.stop(), caretaker.stop()]);
      vi.useRealTimers();
      fs.rmSync(tests.root, { recursive: true, force: true });
    }
  },
);

it.each([30, 45])(
  'binds controller to original session, persists the new time, and runs the %i-minute cadence',
  async (interval) => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    const now = (s: string) => new Date('2026-12-03T' + s + ':00-08:00');
    vi.setSystemTime(now('19:45'));
    fs.mkdirSync(tests.root, { recursive: true });
    const file = path.join(tests.root, 'observations-settings.json');
    const settingsBody = JSON.stringify({
      timezone: 'America/Los_Angeles',
      routineWindows: { friend: { windowStart: '19:00', windowEnd: '22:00' } },
    });
    fs.writeFileSync(file, settingsBody);
    const readSettings = loadObservationSettings(tests.root);
    const store = openObservationStore(path.join(tests.root, 'observations.sqlite'));
    store.saveCheck({
      phase: 'day',
      morningComplete: '2026-12-03',
      lastRoutineAt: +now('19:30'),
      nextAt: +now('20:00'),
    });
    store.close();
    const caretaker = { target, sleepTypeIds: ['sleep'], readSettings, controllerEnabled: true };
    const wire = { deliver: vi.fn(async () => 'offline') };
    const signal = new AbortController().signal;
    let a = startObservationHost(caretaker, wire, signal);
    const b = startObservationHost(
      { ruleId: 'friend', target: friend, sleepTypeIds: [], readSettings, controllerEnabled: true },
      wire,
      signal,
    );
    const bSession = {
      ...session,
      id: friend.sessionId,
      agent_group_id: friend.augentId,
      messaging_group_id: friend.messagingGroupId,
    };
    const sample = () => ({
      source: 'atimelogger-cloud',
      availability: 'available',
      readFrom: 'cloud',
      observedAt: new Date().toISOString(),
    });
    tests.current.mockImplementation(async () => ({ ...sample(), status: 'idle', timers: [] }));
    tests.latest.mockImplementation(async () => ({ ...sample(), status: 'empty', activity: null }));
    tests.write.mockReset().mockResolvedValue(undefined);
    try {
      const get = () => a.control(session, 'get_obs_settings', {});
      const update = (v: object) => a.control(session, 'update_obs_settings', v);
      expect(await a.control(bSession, 'get_obs_settings', {})).toHaveProperty('error', 'unavailable');
      expect(
        await a.control({ ...session, messaging_group_id: friend.messagingGroupId }, 'get_obs_settings', {}),
      ).toHaveProperty('error', 'unavailable');
      expect(await a.control({ ...session, thread_id: 'different' }, 'get_obs_settings', {})).toHaveProperty(
        'error',
        'unavailable',
      );
      expect(await update({ target: friend.augentId, intervalMinutes: 90 })).toHaveProperty('error', 'invalid');
      expect(await b.control(bSession, 'update_obs_settings', { intervalMinutes: 60 })).toMatchObject({
        intervalMinutes: 60,
        nextCheckAt: '2026-12-03 20:00',
      });
      expect(await b.control(bSession, 'update_obs_settings', { nextCheckAt: '2026-12-03 20:10' })).toHaveProperty(
        'error',
        'not_editable',
      );
      expect(
        await update({ ...(interval === 45 && { intervalMinutes: interval }), nextCheckAt: '2026-12-03 20:10' }),
      ).toMatchObject({
        intervalMinutes: interval,
        previousNextCheckAt: '2026-12-03 20:00',
        nextCheckAt: '2026-12-03 20:10',
      });
      await a.stop();
      a = startObservationHost(caretaker, wire, signal);
      expect(await get()).toMatchObject({ intervalMinutes: interval, nextCheckAt: '2026-12-03 20:10' });
      expect(await update({ nextCheckAt: '2026-12-03 20:10' })).toMatchObject({ nextCheckAt: '2026-12-03 20:10' });
      vi.setSystemTime(now('20:00'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.current).not.toHaveBeenCalled();
      vi.setSystemTime(now('20:10'));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      tests.current.mockImplementationOnce(async () => {
        await gate;
        return { ...sample(), status: 'idle', timers: [] };
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await update({ nextCheckAt: '2026-12-03 20:15' })).toHaveProperty('error', 'busy');
      release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(tests.current).toHaveBeenCalledTimes(1);
      const nextClock = interval === 45 ? '20:55' : '20:40';
      expect(await get()).toMatchObject({ nextCheckAt: '2026-12-03 ' + nextClock });
      const packet = tests.write.mock.calls.find((c) => c[0] === target.augentId);
      expect(JSON.parse(packet![2].content).contact.nextCheckAt).toBe('12-03 ' + nextClock);
      expect(fs.readFileSync(file, 'utf8')).toBe(settingsBody);
      await a.stop();
      a = startObservationHost({ ...caretaker, controllerEnabled: false }, wire, signal);
      expect(await get()).toHaveProperty('error', 'unavailable');
    } finally {
      await Promise.all([a.stop(), b.stop()]);
      vi.useRealTimers();
      fs.rmSync(tests.root, { recursive: true, force: true });
    }
  },
);

it('hands off a fresh short-focus check to the original DM and keeps its 25-minute cadence', async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  const at = Date.parse('2026-12-04T03:00:00Z'); // 19:00 in the fixture timezone.
  vi.setSystemTime(at);
  fs.mkdirSync(tests.root, { recursive: true });
  const store = openObservationStore(path.join(tests.root, 'observations.sqlite'));
  store.saveCheck({ phase: 'day', morningComplete: '2026-12-03', nextAt: at });
  store.close();
  tests.current.mockImplementation(async () => ({
    source: 'atimelogger-cloud',
    status: 'running',
    availability: 'available',
    observedAt: new Date().toISOString(),
    timers: [
      {
        id: 'short-focus',
        category: { id: 'work', name: 'Work' },
        status: 'running',
        eventKind: 'segment_started',
        eventAt: new Date(at - 30_000).toISOString(),
      },
    ],
  }));
  tests.latest.mockReset();
  tests.write.mockReset().mockResolvedValue(undefined);
  const calendar = vi.fn<ICloudCalendarReader>(async () => ({
    status: 'available',
    events: [{ kind: 'timed', availability: 'busy', startsAt: '2026-12-04T02:45:00Z', endsAt: '2026-12-04T03:45:00Z' }],
  }));
  const runtime = startObservationHost(
    {
      target,
      sleepTypeIds: ['sleep'],
      readSettings: () => ({
        timezone: 'America/Los_Angeles',
        morningStart: '07:30',
        dayEnd: '00:00',
        bedtimeStart: '00:15',
        morningIntervalMinutes: 15,
        dayIntervalMinutes: 25,
        bedtimeIntervalMinutes: 15,
      }),
    },
    { deliver: vi.fn(async () => 'offline') },
    new AbortController().signal,
    calendar,
  );
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tests.write).toHaveBeenCalledTimes(1);
    const [groupId, sessionId, message] = tests.write.mock.calls[0]!;
    expect([groupId, sessionId]).toEqual([target.augentId, target.sessionId]);
    expect(tests.wake).toHaveBeenCalledExactlyOnceWith(session, 'inbound-message');
    const event = JSON.parse(message.content);
    expect(event.contact).toMatchObject({
      event: 'routineAwaken',
      payload: {
        aTimeLogger: { status: 'running', activeTimers: [{ activityType: 'Focus-Work', elapsedMinutes: 0 }] },
        appleCalendar: { status: 'busy' },
      },
      nextCheckAt: '12-03 19:25',
    });
    // Delivery has a second Host validator, independent of scheduling.
    expect(
      await runtime.authorize(
        event.payload.opportunityId,
        { kind: 'chat', platformId: target.platformId, channelType: 'slack', threadId: null },
        { observationDecision: 'send', text: 'Offline reply fixture' },
        session,
      ),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(25 * 60_000 - 1_000);
    expect(tests.write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tests.write).toHaveBeenCalledTimes(2);
    expect(JSON.parse(tests.write.mock.calls[1]![2].content).contact.payload.aTimeLogger.activeTimers[0]).toMatchObject(
      {
        activityType: 'Focus-Work',
        elapsedMinutes: 25,
      },
    );
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(tests.latest).not.toHaveBeenCalled();
  } finally {
    await runtime.stop();
    vi.useRealTimers();
    fs.rmSync(tests.root, { recursive: true, force: true });
  }
});
