import { describe, expect, it, vi } from 'vitest';

import type { ATLCurrentState, ATLLatestActivity } from './atl.js';
import { createATLScheduler, type ATLScheduleConfig } from './scheduler.js';

const config = { timezone: 'America/Los_Angeles', sleepTypeIds: ['sleep'], workTypeIds: ['work'] };
const source = 'atimelogger-cloud' as const;

function scenario(start: string, options: Partial<ATLScheduleConfig> = {}) {
  let time = Date.parse(start);
  const sample = () => ({
    source,
    availability: 'available' as const,
    observedAt: new Date(time).toISOString(),
    readFrom: 'cloud' as const,
  });
  const current = vi.fn<() => Promise<ATLCurrentState>>();
  const latest = vi.fn<() => Promise<ATLLatestActivity>>();
  function idle() {
    current.mockImplementation(async () => ({ ...sample(), status: 'idle', timers: [] }));
  }
  function timer(category: string, status: 'running' | 'paused' = 'running') {
    current.mockImplementation(async () => ({
      ...sample(),
      status,
      timers: [{ id: 'timer', category: { id: category }, status, eventAt: null, eventKind: null }],
    }));
  }
  function history(category: string, startedAt: string, endedAt: string) {
    latest.mockImplementation(async () => ({
      ...sample(),
      status: 'found',
      activity: { id: 'record', category: { id: category }, startedAt, endedAt },
    }));
  }
  idle();
  latest.mockImplementation(async () => ({ ...sample(), status: 'empty', activity: null }));
  const { tick } = createATLScheduler(
    { ...config, ...options },
    {
      getATLCurrentState: current,
      getATLLatestActivity: latest,
    },
    () => time,
  );
  const at = (stamp: string) => {
    time = Date.parse(stamp);
    return tick();
  };
  return { at, tick, current, latest, idle, timer, history };
}

describe('ATL observations scheduling', () => {
  it('checks running and paused ATL on the regular 30-minute cadence without asking for history', async () => {
    const s = scenario('2026-12-02T15:00:00-08:00');
    s.timer('work');
    expect(await s.tick()).toMatchObject({
      outcome: 'skip',
      checks: { regular: 'atl_running' },
      nextQueryAt: '2026-12-02T23:30:00.000Z',
    });
    expect(await s.at('2026-12-02T15:29:00-08:00')).toMatchObject({ checks: { scheduler: 'not_due' } });
    s.timer('work', 'paused');
    expect(await s.at('2026-12-02T15:30:00-08:00')).toMatchObject({ checks: { regular: 'atl_paused' } });
    expect(s.current).toHaveBeenCalledTimes(2);
    expect(s.latest).not.toHaveBeenCalled();
  });

  it('rechecks a recently finished work interval at its configurable grace boundary', async () => {
    const s = scenario('2026-12-02T15:00:00-08:00', { workGraceMinutes: 20 });
    s.history('work', '2026-12-02T21:30:00Z', '2026-12-02T22:55:00Z');
    expect(await s.tick()).toMatchObject({
      outcome: 'defer',
      checks: { regular: 'work_grace_period' },
      nextQueryAt: '2026-12-02T23:15:00.000Z',
    });
    expect(await s.at('2026-12-02T15:15:00-08:00')).toMatchObject({
      outcome: 'skip',
      checks: { regular: 'idle_observe' },
      nextQueryAt: '2026-12-02T23:45:00.000Z',
    });
  });

  it('distinguishes trusted idle, fetch failure, stale cache, and over-age available data', async () => {
    const s = scenario('2026-12-03T00:15:00-08:00');
    s.current.mockResolvedValueOnce({
      source,
      status: 'unknown',
      timers: [],
      availability: 'unavailable',
      observedAt: null,
      readFrom: null,
      reason: 'request_failed',
    });
    expect(await s.tick()).toMatchObject({
      outcome: 'defer',
      checks: { bedtime: 'atl_current_unknown' },
      evidence: [{ failure: 'request_failed' }],
      nextQueryAt: '2026-12-03T08:30:00.000Z',
    });
    s.current.mockResolvedValueOnce({
      source,
      status: 'unknown',
      timers: [],
      availability: 'stale',
      observedAt: '2026-12-03T08:00:00Z',
      readFrom: 'cache',
      reason: 'cache_expired',
      refreshFailure: { reason: 'request_failed' },
    });
    expect(await s.at('2026-12-03T00:30:00-08:00')).toMatchObject({
      outcome: 'defer',
      evidence: [{ status: 'unknown', failure: 'cache_expired' }],
    });
    s.current.mockResolvedValueOnce({
      source,
      status: 'idle',
      timers: [],
      availability: 'available',
      observedAt: '2026-12-03T08:30:00Z',
      readFrom: 'cache',
    });
    expect(await s.at('2026-12-03T00:45:00-08:00')).toMatchObject({
      outcome: 'defer',
      evidence: [{ failure: 'observation_expired' }],
    });
    expect(s.latest).not.toHaveBeenCalled();
    expect(await s.at('2026-12-03T01:00:00-08:00')).toMatchObject({
      outcome: 'wake',
      wake: { reason: 'bedtime_sleep_timer_missing', evidence: [{ status: 'idle' }] },
    });
  });

  it('merges overlapping calendar gates and requires an observation taken after they end', async () => {
    const s = scenario('2026-12-03T00:15:00-08:00', {
      busy: [
        { start: '2026-12-03T00:10:00-08:00', end: '2026-12-03T00:25:00-08:00' },
        { start: '2026-12-03T00:20:00-08:00', end: '2026-12-03T00:40:00-08:00' },
      ],
    });
    expect(await s.tick()).toMatchObject({
      outcome: 'defer',
      checks: { bedtime: 'calendar_busy' },
      nextQueryAt: '2026-12-03T08:40:00.000Z',
    });
    expect(s.current).not.toHaveBeenCalled();
    s.current.mockResolvedValueOnce({
      source,
      status: 'idle',
      timers: [],
      availability: 'available',
      observedAt: '2026-12-03T08:39:45Z',
      readFrom: 'cache',
    });
    expect(await s.at('2026-12-03T00:40:00-08:00')).toMatchObject({
      outcome: 'defer',
      evidence: [{ failure: 'observation_predates_calendar_end' }],
    });
    s.timer('sleep');
    expect(await s.at('2026-12-03T00:55:00-08:00')).toMatchObject({
      outcome: 'skip',
      checks: { bedtime: 'sleep_running' },
    });
    s.idle();
    expect((await s.at('2026-12-03T01:10:00-08:00')).wake).toBeUndefined();
  });

  it('uses a bedtime recheck override once and then retries after the default 15 minutes', async () => {
    const s = scenario('2026-12-03T00:15:00-08:00', {
      regularMinutes: 60,
      bedtimeRecheckAt: '2026-12-03T00:35:00-08:00',
    });
    s.timer('work');
    expect(await s.tick()).toMatchObject({ outcome: 'wake', nextQueryAt: '2026-12-03T08:35:00.000Z' });
    expect(await s.at('2026-12-03T00:35:00-08:00')).toMatchObject({
      outcome: 'wake',
      nextQueryAt: '2026-12-03T08:50:00.000Z',
    });
    s.timer('sleep', 'paused');
    expect(await s.at('2026-12-03T00:50:00-08:00')).toMatchObject({
      outcome: 'defer',
      checks: { bedtime: 'sleep_paused' },
      nextQueryAt: '2026-12-03T09:05:00.000Z',
    });
    s.timer('sleep');
    expect(await s.at('2026-12-03T01:05:00-08:00')).toMatchObject({
      outcome: 'skip',
      checks: { bedtime: 'sleep_running' },
      nextQueryAt: '2026-12-03T09:15:00.000Z',
    });
  });

  it('requires saved sleep for the same local night and no subsequent activity', async () => {
    const s = scenario('2026-12-03T07:30:00-08:00');
    expect(await s.tick()).toMatchObject({ outcome: 'defer', checks: { morning: 'no_night_sleep_end' } });
    s.history('sleep', '2026-12-02T07:20:00Z', '2026-12-02T15:05:00Z');
    expect((await s.at('2026-12-03T07:45:00-08:00')).wake).toBeUndefined();
    s.history('work', '2026-12-03T15:00:00Z', '2026-12-03T15:10:00Z');
    expect(await s.at('2026-12-03T08:00:00-08:00')).toMatchObject({ checks: { morning: 'no_night_sleep_end' } });
    s.timer('other');
    expect(await s.at('2026-12-03T08:15:00-08:00')).toMatchObject({ checks: { morning: 'activity_already_present' } });
    s.idle();
    s.history('sleep', '2026-12-03T07:40:00Z', '2026-12-03T15:29:00Z');
    const decisions = await Promise.all([s.at('2026-12-03T08:30:00-08:00'), s.tick()]);
    expect(decisions[0]).toMatchObject({
      outcome: 'wake',
      wake: {
        opportunityId: 'morning/2026-12-03',
        evidence: [{ status: 'idle' }, { categoryId: 'sleep', eventAt: '2026-12-03T15:29:00Z' }],
      },
    });
    expect(decisions[1].wake).toBeUndefined();
    expect((await s.at('2026-12-03T09:00:00-08:00')).wake).toBeUndefined();
  });

  it('silently retries in the morning when current is idle and the history read fails', async () => {
    const s = scenario('2026-12-03T07:30:00-08:00');
    s.latest.mockResolvedValueOnce({
      source,
      availability: 'unavailable',
      status: 'unknown',
      activity: null,
      observedAt: null,
      readFrom: null,
      reason: 'request_failed',
    });
    expect(await s.tick()).toMatchObject({
      outcome: 'defer',
      checks: { regular: 'atl_history_unknown', morning: 'atl_history_unknown' },
      nextQueryAt: '2026-12-03T15:45:00.000Z',
      evidence: [{ status: 'idle' }, { failure: 'request_failed' }],
    });
    expect(s.current).toHaveBeenCalledTimes(1);
    expect(s.latest).toHaveBeenCalledTimes(1);
  });

  it('uses deployment wall time after a DST shift', async () => {
    const s = scenario('2026-03-08T07:10:00-07:00');
    s.timer('sleep');
    expect(await s.tick()).toMatchObject({
      checks: { regular: 'atl_running' },
      nextQueryAt: '2026-03-08T14:30:00.000Z',
    });
    expect(await s.at('2026-03-08T07:30:00-07:00')).toMatchObject({ checks: { morning: 'sleep_running' } });
  });

  it('honors Retry-After and pauses automatic reads when authorization fails', async () => {
    const s = scenario('2026-12-03T00:15:00-08:00');
    s.current.mockResolvedValueOnce({
      source,
      status: 'unknown',
      timers: [],
      availability: 'unavailable',
      observedAt: null,
      readFrom: null,
      reason: 'request_failed',
      httpStatus: 429,
      retryAfter: '2026-12-03T08:50:00Z',
    });
    expect(await s.tick()).toMatchObject({ outcome: 'defer', nextQueryAt: '2026-12-03T08:50:00.000Z' });
    expect(await s.at('2026-12-03T00:45:00-08:00')).toMatchObject({ checks: { scheduler: 'atl_retry_after' } });
    s.current.mockResolvedValueOnce({
      source,
      status: 'unknown',
      timers: [],
      availability: 'unavailable',
      observedAt: null,
      readFrom: null,
      reason: 'request_failed',
      httpStatus: 401,
    });
    expect(await s.at('2026-12-03T00:50:00-08:00')).toMatchObject({ outcome: 'defer', nextQueryAt: null });
    expect(await s.at('2026-12-03T01:30:00-08:00')).toMatchObject({
      checks: { scheduler: 'atl_authorization_paused' },
      nextQueryAt: null,
    });
    expect(s.current).toHaveBeenCalledTimes(2);
  });
});
