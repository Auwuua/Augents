import { expect, it, vi } from 'vitest';
import type { ATLCurrentState, ATLLatestActivity } from './atl.js';
import { checkObservations, liveWindow, type LiveScheduleState } from './live-schedule.js';
import type { ObservationEvent } from './event.js';
import { createStatusFormatter } from './status.js';
import { codexQuotaDecision } from './quota.js';

const settings = { timezone: 'America/Los_Angeles', sleepTypeIds: ['sleep'] };

function timeline(initial: string) {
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
    activity: { id: 'synthetic', category: { id }, startedAt: started, endedAt: ended },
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
    check: (state: LiveScheduleState) => checkObservations(settings, state, readers, admit, () => now),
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

it('rechecks one minute after any-category grace and allows independent day slots for unchanged ATL', async () => {
  const t = timeline('2026-12-03T20:00:00-08:00');
  const state: LiveScheduleState = { morningComplete: '2026-12-03' };
  expect(await t.check(state)).toMatchObject({ outcome: 'activity_grace_period', nextAt: '2026-12-04T04:01:00.000Z' });
  t.at('2026-12-03T20:01:00-08:00');
  expect(await t.check(state)).toMatchObject({ outcome: 'wake_enqueued' });
  const afterRestart = JSON.parse(JSON.stringify(state)) as LiveScheduleState;
  expect(await t.check(afterRestart)).toBeUndefined();
  t.at('2026-12-03T20:31:00-08:00');
  expect(await t.check(afterRestart)).toMatchObject({ outcome: 'wake_enqueued' });
  expect(t.admitted).toHaveLength(2);
  expect(t.admitted[0].endedAt).toBe(t.admitted[1].endedAt);
  expect(t.admitted[0].opportunityId).not.toBe(t.admitted[1].opportunityId);
});

it('ends day checks at midnight, holds when sleeping, and resumes one morning opportunity', async () => {
  const t = timeline('2026-12-03T23:45:00-08:00');
  const state: LiveScheduleState = { morningComplete: '2026-12-03' };
  t.timer('running', 'sleep');
  expect(await t.check(state)).toMatchObject({ outcome: 'sleep_confirmed_quiet', nextAt: '2026-12-04T15:30:00.000Z' });
  t.at('2026-12-04T00:15:00-08:00');
  expect(await t.check({ ...state })).toBeUndefined();
  expect(t.readers.current).toHaveBeenCalledTimes(1);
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
