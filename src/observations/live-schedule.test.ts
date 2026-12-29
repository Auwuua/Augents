import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ATLCurrentState, ATLLatestActivity } from './atl.js';
import { checkObservations, liveWindow, type LiveScheduleState } from './live-schedule.js';
import { validObservation, type ObservationEvent } from './event.js';
import { createStatusFormatter } from './status.js';
import { codexQuotaDecision } from './quota.js';
import { loadObservationSettings, readObservationPreferences } from './preferences.js';

const settings = { timezone: 'America/Los_Angeles', sleepTypeIds: ['sleep'] };

it('migrates the selected timezone and hot-loads valid overrides with a Los Angeles fallback', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'observations-migration-'));
  const file = path.join(folder, 'observations-settings.json');
  const legacy = path.join(folder, 'observation-settings.json');
  const invalid = vi.fn();
  const previous =
    '{"morningStart":"08:30","dayEnd":"22:00","bedtimeStart":"22:45","graceRecheckDelayMinutes":5,"prompts":{"routineAwaken":"Keep the wording"}}';
  try {
    expect(() => loadObservationSettings(folder)).toThrow('Missing Observations settings file');
    fs.writeFileSync(legacy, previous);
    const read = loadObservationSettings(folder, { legacyTimezone: 'Asia/Tokyo' }, invalid);
    expect(read()).toMatchObject({
      timezone: 'Asia/Tokyo',
      morningStart: '08:30',
      dayEnd: '22:00',
      bedtimeStart: '22:45',
      prompts: { routineAwaken: 'Keep the wording' },
    });
    expect(fs.readFileSync(legacy, 'utf8')).toBe(previous);
    const migrated = fs.readFileSync(file, 'utf8');
    for (const timezone of ['Not/AZone', '+08:00', undefined]) {
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(migrated), timezone, graceMinutes: 20 }));
      expect(read()).toMatchObject({ timezone: 'America/Los_Angeles' });
      expect(loadObservationSettings(folder, { legacyTimezone: 'UTC' })().timezone).toBe('America/Los_Angeles');
    }
    expect(invalid).not.toHaveBeenCalled();
    fs.writeFileSync(file, migrated.replace('Asia/Tokyo', 'Europe/Paris'));
    expect(read().timezone).toBe('Europe/Paris');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

it('reloads valid settings and keeps the last valid edit through a partial save', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'observations-settings-'));
  const file = path.join(folder, 'observation-settings.json');
  const invalid = vi.fn();
  try {
    const prompts = { morningGreeting: 'Morning', routineAwaken: 'Daytime', bedtimeCheckIn: 'Bedtime' };
    fs.writeFileSync(file, JSON.stringify({ morningStart: '08:00', graceMinutes: 20, prompts }));
    const read = readObservationPreferences(file, { morningStart: '07:30' }, invalid);
    const first = read();
    expect(first).toMatchObject({
      timezone: 'America/Los_Angeles',
      morningStart: '08:00',
      dayEnd: '00:00',
      bedtimeStart: '00:15',
      prompts,
    });
    fs.writeFileSync(file, '{"morningStart":');
    expect(read()).toBe(first);
    expect(read()).toBe(first);
    expect(invalid).toHaveBeenCalledTimes(1);
    fs.writeFileSync(
      file,
      '{"morningStart":"08:15","dayEnd":"22:30","bedtimeStart":"23:15","graceMinutes":10,"prompts":{"routineAwaken":"Updated"},"timezone":"Asia/Tokyo"}',
    );
    const revised = read();
    expect(revised).toMatchObject({
      timezone: 'Asia/Tokyo',
      morningStart: '08:15',
      dayEnd: '22:30',
      bedtimeStart: '23:15',
      prompts: { routineAwaken: 'Updated' },
    });
    fs.writeFileSync(file, '{"morningStart":"08:15","dayEnd":"00:30","bedtimeStart":"23:15"}');
    expect(read()).toBe(revised);
    expect(invalid).toHaveBeenCalledTimes(2);
    fs.writeFileSync(file, '{"prompts":{"day":"Old key"}}');
    expect(read()).toBe(revised);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

function timeline(initial: string, overrides = {}) {
  let now = Date.parse(initial);
  let timer: 'running' | 'paused' | undefined;
  let category = 'other';
  let available = true;
  let ended = new Date(now - 30 * 60_000).toISOString();
  let started = new Date(now - 60 * 60_000).toISOString();
  const latest = (id: string): ATLLatestActivity => ({
    source: 'atimelogger-cloud',
    status: 'found',
    availability: 'available',
    readFrom: 'cloud',
    observedAt: new Date(now).toISOString(),
    activity: {
      id: 'synthetic',
      category: { id, name: id === 'sleep' ? 'Sleep' : 'Other' },
      startedAt: started,
      endedAt: ended,
    },
  });
  const readers = {
    current: vi.fn(async (): Promise<ATLCurrentState> =>
      available
        ? {
            source: 'atimelogger-cloud',
            observedAt: new Date(now).toISOString(),
            availability: 'available',
            readFrom: 'cloud',
            status: timer ?? 'idle',
            timers: timer
              ? [{ id: 'synthetic-timer', status: timer, category: { id: category }, eventAt: null, eventKind: null }]
              : [],
          }
        : {
            source: 'atimelogger-cloud',
            observedAt: null,
            readFrom: null,
            availability: 'unavailable',
            status: 'unknown',
            timers: [],
            reason: 'request_failed',
          },
    ),
    latest: vi.fn(async () => latest('other')),
    latestSleep: vi.fn(async () => latest('sleep')),
  };
  const admitted: ObservationEvent[] = [];
  const admit = vi.fn(async (event: ObservationEvent) => {
    admitted.push(event);
    return 'wake_enqueued' as const;
  });
  return {
    now: () => now,
    check: (state: LiveScheduleState) =>
      checkObservations({ ...settings, ...overrides }, state, readers, admit, () => now),
    readers,
    admitted,
    admit,
    at: (time: string) => {
      now = Date.parse(time);
    },
    interval: (start: string, end: string) => {
      started = start;
      ended = end;
    },
    timer: (value: typeof timer, id = 'other') => {
      timer = value;
      category = id;
    },
    unavailable: () => {
      available = false;
    },
  };
}

it('uses the configured evening boundaries and keeps a bedtime confirmed before midnight across midnight', async () => {
  const timing = { morningStart: '08:30', dayEnd: '22:30', bedtimeStart: '23:15' };
  const t = timeline('2026-12-05T22:15:00-08:00', timing);
  const state: LiveScheduleState = { morningComplete: '2026-12-05' };
  t.timer('running', 'sleep');
  expect(await t.check(state)).toMatchObject({
    phase: 'day',
    outcome: 'atl_running',
    nextAt: '2026-12-06T07:15:00.000Z',
  });
  t.at('2026-12-05T22:30:00-08:00');
  expect(await t.check(state)).toBeUndefined();
  expect(t.readers.current).toHaveBeenCalledTimes(1);
  t.at('2026-12-05T23:15:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'bedtime', outcome: 'sleep_confirmed_quiet' });
  expect(state.sleepNight).toBe('2026-12-06');
  t.at('2026-12-06T00:01:00-08:00');
  expect(await t.check(state)).toBeUndefined();
  expect(t.readers.current).toHaveBeenCalledTimes(2);
  t.at('2026-12-06T08:30:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'morning', outcome: 'sleep_running' });
});

it('keeps checking in the prior daytime cycle past midnight if its cutoff is later', () => {
  const timing = { morningStart: '08:00', dayEnd: '01:00', bedtimeStart: '01:00' };
  const state: LiveScheduleState = { morningComplete: '2026-12-05' };
  const phaseAt = (time: string) => liveWindow(Date.parse(time), settings.timezone, state, timing);
  expect(phaseAt('2026-12-06T00:55:00-08:00')).toMatchObject({ phase: 'day', day: '2026-12-05' });
  expect(phaseAt('2026-12-06T01:00:00-08:00')).toMatchObject({ phase: 'bedtime', night: '2026-12-06' });
});

it('uses the local morning time after the spring clock change', () => {
  const timing = { morningStart: '08:00', dayEnd: '02:30', bedtimeStart: '03:00' };
  const state: LiveScheduleState = {};
  const night = liveWindow(Date.parse('2026-03-08T03:15:00-07:00'), settings.timezone, state, timing);
  expect(night.bedtime).toBe(night.dayEnd);
  expect(liveWindow(Date.parse('2026-03-08T08:00:00-07:00'), settings.timezone, state, timing).phase).toBe('morning');
});

it('admits immediately on fresh idle and keeps independent 30-minute slots after restart', async () => {
  const t = timeline('2026-12-03T20:00:00-08:00');
  const state: LiveScheduleState = { morningComplete: '2026-12-03' };

  expect(await t.check(state)).toMatchObject({ outcome: 'wake_enqueued' });
  const afterRestart = JSON.parse(JSON.stringify(state)) as LiveScheduleState;
  expect(await t.check(afterRestart)).toBeUndefined();
  t.at('2026-12-03T20:30:00-08:00');
  expect(await t.check(afterRestart)).toMatchObject({ outcome: 'wake_enqueued' });
  expect(t.admitted).toHaveLength(2);
  expect(t.admitted[0].endedAt).toBe(t.admitted[1].endedAt);
  expect(t.admitted[0].opportunityId).not.toBe(t.admitted[1].opportunityId);
});

it('uses configured first checks and per-phase intervals without an activity-end delay', async () => {
  const t = timeline('2026-12-04T00:15:00-08:00', {
    morningStart: '08:00',
    bedtimeStart: '00:25',
    dayIntervalMinutes: 25,
    morningIntervalMinutes: 12,
    bedtimeIntervalMinutes: 10,
    graceMinutes: 20,
    graceRecheckDelayMinutes: 3,
  });
  const state: LiveScheduleState = {};
  expect(await t.check(state)).toBeUndefined();
  expect(state.nextAt).toBe(Date.parse('2026-12-04T00:25:00-08:00'));
  t.at('2026-12-04T00:25:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'bedtime', nextAt: '2026-12-04T08:35:00.000Z' });
  t.at('2026-12-04T00:35:00-08:00');
  t.timer('running', 'sleep');
  expect(await t.check(state)).toMatchObject({ outcome: 'sleep_confirmed_quiet' });
  t.at('2026-12-04T07:30:00-08:00');
  expect(await t.check(state)).toBeUndefined();
  expect(state.nextAt).toBe(Date.parse('2026-12-04T08:00:00-08:00'));
  expect(t.readers.current).toHaveBeenCalledTimes(2);
  t.at('2026-12-04T08:00:00-08:00');
  expect(await t.check(state)).toMatchObject({ outcome: 'sleep_running', nextAt: '2026-12-04T16:12:00.000Z' });
  t.at('2026-12-04T08:12:00-08:00');
  t.timer(undefined);
  t.interval('2026-12-04T00:15:00-08:00', '2026-12-04T08:11:00-08:00');
  expect(await t.check(state)).toMatchObject({
    phase: 'morning',
    outcome: 'wake_enqueued',
    nextAt: '2026-12-04T16:37:00.000Z',
  });
  t.at('2026-12-04T08:37:00-08:00');
  t.interval('2026-12-04T08:15:00-08:00', '2026-12-04T08:30:00-08:00');
  expect(await t.check(state)).toMatchObject({
    phase: 'day',
    outcome: 'wake_enqueued',
    nextAt: '2026-12-04T17:02:00.000Z',
  });
  t.at('2026-12-04T09:02:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'day', outcome: 'wake_enqueued' });
});

it('handles all daytime timers by status, even with an old quiet checkpoint', async () => {
  const t = timeline('2026-12-05T11:30:00-08:00');
  const state: LiveScheduleState = {
    phase: 'quiet',
    morningComplete: '2026-12-05',
    sleepNight: '2026-12-06',
    sleepObservedAt: '2026-12-05T19:00:00.000Z',
    nextAt: Date.parse('2026-12-06T08:00:00-08:00'),
  };
  t.timer('running', 'sleep');
  expect(await t.check(state)).toMatchObject({
    phase: 'day',
    outcome: 'atl_running',
    nextAt: '2026-12-05T20:00:00.000Z',
  });
  expect(t.admitted).toHaveLength(0);
  t.at('2026-12-05T12:00:00-08:00');
  t.timer('running', 'other');
  expect(await t.check(state)).toMatchObject({ phase: 'day', outcome: 'atl_running' });
  expect(t.readers.latest).not.toHaveBeenCalled();
  expect(t.readers.latestSleep).not.toHaveBeenCalled();
  expect(t.admitted).toHaveLength(0);
  t.at('2026-12-05T12:30:00-08:00');
  t.timer(undefined);
  t.interval('2026-12-05T11:00:00-08:00', '2026-12-05T11:20:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'day', outcome: 'wake_enqueued' });
  expect(liveWindow(Date.parse('2026-12-06T00:15:00-08:00'), settings.timezone, state).phase).toBe('bedtime');
});

it('admits a paused daytime timer on the scan and retains the observed status', async () => {
  const t = timeline('2026-12-05T11:30:00-08:00', { graceMinutes: 20 });
  const state: LiveScheduleState = { morningComplete: '2026-12-05' };
  t.timer('paused', 'sleep');
  t.interval('2026-12-05T10:40:00-08:00', '2026-12-05T11:12:00-08:00');
  expect(await t.check(state)).toMatchObject({
    phase: 'day',
    status: 'paused',
    outcome: 'wake_enqueued',
    nextAt: '2026-12-05T20:00:00.000Z',
  });
  expect(t.admitted).toHaveLength(1);
  expect(t.admitted[0]).toMatchObject({
    reason: 'routine_awaken',
    status: 'paused',
    lastActivityType: 'Focus-Other',
    endedAt: '2026-12-05T11:12:00-08:00',
  });
  expect(validObservation(t.admitted[0]!)).toBe(true);
  expect(t.readers.latest).toHaveBeenCalledTimes(1);
  expect(t.readers.latestSleep).not.toHaveBeenCalled();
});

it('waits for bedtime to confirm quiet, then resumes one morning opportunity', async () => {
  const t = timeline('2026-12-03T23:45:00-08:00');
  const state: LiveScheduleState = { morningComplete: '2026-12-03' };
  t.timer('running', 'sleep');
  expect(await t.check(state)).toMatchObject({ outcome: 'atl_running', nextAt: '2026-12-04T08:15:00.000Z' });
  expect(state.sleepNight).toBeUndefined();
  t.at('2026-12-04T00:00:00-08:00');
  expect(await t.check(state)).toBeUndefined();
  expect(t.readers.current).toHaveBeenCalledTimes(1);
  t.at('2026-12-04T00:15:00-08:00');
  expect(await t.check(state)).toMatchObject({ outcome: 'sleep_confirmed_quiet', nextAt: '2026-12-04T15:30:00.000Z' });
  t.at('2026-12-04T00:30:00-08:00');
  expect(await t.check({ ...state })).toBeUndefined();
  expect(t.readers.current).toHaveBeenCalledTimes(2);
  t.at('2026-12-04T07:30:00-08:00');
  t.timer('paused', 'sleep');
  expect(await t.check(state)).toMatchObject({ outcome: 'sleep_paused' });
  t.at('2026-12-04T07:45:00-08:00');
  t.timer('running', 'other');
  t.interval('2026-12-04T06:00:00-08:00', '2026-12-04T07:44:00-08:00');
  expect(await t.check(state)).toMatchObject({ outcome: 'wake_enqueued', phase: 'morning' });
  expect(t.readers.latestSleep).toHaveBeenCalledTimes(1);
  expect(t.readers.latest).not.toHaveBeenCalled();
  t.at('2026-12-04T08:15:00-08:00');
  expect(await t.check(state)).toMatchObject({ outcome: 'atl_running', phase: 'day' });
  expect(t.admitted.map((event) => event.opportunityId)).toEqual(['morning-2026-12-04']);
  expect(liveWindow(Date.parse('2026-12-05T00:00:00-08:00'), settings.timezone, state).phase).toBe('quiet');
});

it('does not wake on unknown readings and re-observes at quota reset plus one minute', async () => {
  const t = timeline('2026-12-03T20:00:00-08:00');
  const state: LiveScheduleState = { morningComplete: '2026-12-03' };
  t.interval('2026-12-03T18:00:00-08:00', '2026-12-03T18:05:00-08:00');
  const reset = t.now() + 18 * 60_000;
  const quota = codexQuotaDecision({ usedPercent: 99, resetsAt: reset }, t.now());
  expect(quota).toEqual({ status: 'low', resetsAt: reset, retryAt: reset + 60_000 });
  const deferred = await checkObservations(
    settings,
    state,
    t.readers,
    async () => ({ retryAt: reset + 60_000, reason: 'wake_deferred_quota_reset' }),
    t.now,
  );
  expect(deferred).toMatchObject({ outcome: 'wake_deferred_quota_reset' });
  t.at('2026-12-03T20:19:00-08:00');
  t.unavailable();
  expect(await t.check(state)).toMatchObject({ outcome: 'atl_current_unknown' });
  expect(t.admitted).toHaveLength(0);
  expect(t.readers.current).toHaveBeenCalledTimes(2);
  expect(codexQuotaDecision({ usedPercent: 98, resetsAt: reset }, reset - 1000)).toEqual({ status: 'available' });
});

it('uses compact, configurable channel labels and excludes the source details', () => {
  const format = createStatusFormatter(settings.timezone);
  expect(
    format(
      {
        type: 'check',
        at: '2026-12-04T07:28:30Z',
        phase: 'day',
        status: 'idle',
        role: 'Assistant',
        outcome: 'wake_enqueued',
        nextAt: '2026-12-04T07:58:30Z',
      },
      { outcomes: { wake_enqueued: '交给 {role}' } },
    ),
  ).toBe('12/3 11:28 PM · 日间 · 空闲 · 交给 Assistant · 下次查询 11:58 PM');
  expect(format({ type: 'response', at: '2026-12-04T08:15:00Z', role: 'Assistant', outcome: 'skipped' })).toBe(
    '12/4 12:15 AM · Assistant · 判断跳过本次发送',
  );
});

it('preserves morning admission and bedtime ownership with an edited caretaker routine window', async () => {
  const t = timeline('2026-12-03T08:15:00-08:00', {
    routine: { windowStart: '09:15', windowEnd: '10:50', intervalMinutes: 30 },
    bedtimeStart: '23:30',
    dayEnd: '22:00',
  });
  t.interval('2026-12-02T23:55:00-08:00', '2026-12-03T08:14:00-08:00');
  const state: LiveScheduleState = {};
  expect(await t.check(state)).toMatchObject({ phase: 'morning', outcome: 'wake_enqueued' });
  expect(state.morningCompletedAt).toBe(Date.parse('2026-12-03T08:15:00-08:00'));
  expect(state.nextAt).toBe(Date.parse('2026-12-03T09:15:00-08:00'));
  const moved = Date.parse('2026-12-03T09:25:00-08:00');
  state.nextAt = moved;
  t.at('2026-12-03T08:45:00-08:00');
  expect(await t.check(state)).toBeUndefined();
  expect(state.nextAt).toBe(moved);
  t.at('2026-12-03T09:15:00-08:00');
  expect(await t.check(state)).toBeUndefined();
  t.at('2026-12-03T09:25:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'day' });
  expect(state.lastRoutineAt).toBe(moved);
  expect(state.nextAt).toBe(Date.parse('2026-12-03T09:55:00-08:00'));
  t.at('2026-12-03T10:50:00-08:00');
  expect(await t.check(state)).toBeUndefined();
  expect(state.nextAt).toBe(Date.parse('2026-12-03T23:30:00-08:00'));
  t.at('2026-12-03T23:30:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'bedtime' });
});

it('does not skip the protected morning if the routine window already closed', async () => {
  const t = timeline('2026-12-03T11:00:00-08:00', {
    routine: { windowStart: '08:00', windowEnd: '10:00', intervalMinutes: 30 },
  });
  const state: LiveScheduleState = {};
  t.interval('2026-12-02T23:55:00-08:00', '2026-12-03T10:59:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'morning', outcome: 'wake_enqueued' });
  expect(state.nextAt).toBe(Date.parse('2026-12-04T00:15:00-08:00'));
});

it('allows extending caretaker routine past the morning cutoff, but never past configured bedtime', async () => {
  const t = timeline('2026-12-03T22:15:00-08:00', {
    routine: { windowStart: null, windowEnd: '23:45', intervalMinutes: 30 },
    dayEnd: '22:00',
    bedtimeStart: '23:00',
  });
  const state: LiveScheduleState = { morningComplete: '2026-12-03' };
  expect(await t.check(state)).toMatchObject({ phase: 'day' });
  t.at('2026-12-03T22:45:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'day' });
  expect(state.nextAt).toBe(Date.parse('2026-12-03T23:00:00-08:00'));
  t.at('2026-12-03T23:00:00-08:00');
  expect(await t.check(state)).toMatchObject({ phase: 'bedtime' });
});
