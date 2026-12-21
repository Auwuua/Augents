import { expect, it, vi } from 'vitest';
import { checkObservations, checkPeriodicRoutine, MINUTE, type LiveScheduleState } from './live-schedule.js';
import { parseRoutineWindow } from './preferences.js';
import { observationContact } from './contact.js';
import { validObservation, type ObservationEvent } from './event.js';
import type { ATLCurrentState, ATLLatestActivity } from './atl.js';

const zone = 'America/Los_Angeles';
const date = (s: string) => Date.parse('2026-12-03T' + s + '-08:00');
const iso = (n: number) => new Date(n).toISOString();
const settings = { timezone: zone, sleepTypeIds: ['Sleep'] };
function focus() {
  let now = date('11:00:00'),
    start = date('10:00:01'),
    name = 'Work';
  const state: LiveScheduleState = { morningComplete: '2026-12-03' };
  const current = vi.fn(async (): Promise<ATLCurrentState> => ({
    availability: 'available',
    source: 'atimelogger-cloud',
    readFrom: 'cloud',
    status: 'running',
    observedAt: iso(now),
    timers: [
      { id: 'id', status: 'running', eventAt: iso(start), eventKind: 'segment_started', category: { id: name, name } },
    ],
  }));
  const latest = vi.fn<() => Promise<ATLLatestActivity>>(async () => {
    throw new Error('history read for running state');
  });
  const admit = vi.fn(async (_e: ObservationEvent) => 'wake_enqueued' as const);
  return {
    state,
    current,
    latest,
    admit,
    at: (s: string) => (now = date(s)),
    timer: (s: string, n = 'Work') => {
      start = date(s);
      name = n;
    },
    check: (snapshot = state) =>
      checkObservations(settings, snapshot, { current, latest, latestSleep: latest }, admit, () => now),
  };
}
it('skips under an hour and allows each later check of the same segment even across restart', async () => {
  const t = focus();
  expect(await t.check()).toMatchObject({ outcome: 'focus_under_threshold' });
  t.at('11:30:00');
  t.timer('10:30:00');
  expect(await t.check()).toMatchObject({ outcome: 'wake_enqueued' });
  const snapshot = JSON.parse(JSON.stringify(t.state));
  const event = t.admit.mock.calls[0]![0];
  expect(validObservation(event)).toBe(true);
  const packet = observationContact(event, date('11:30:00'), zone);
  expect(packet).toMatchObject({
    source: 'augents-observations',
    event: 'routineAwaken',
    eventTime: '12-03 11:30',
    nextCheckAt: '12-03 12:00',
    payload: {
      aTimeLogger: {
        status: 'running',
        activeTimers: [{ activityType: 'Focus-Work', startedAt: '12-03 10:30', elapsedMinutes: 60 }],
      },
    },
  });
  expect(packet).not.toHaveProperty('eventType');
  expect(Object.keys(packet).at(-1)).toBe('nextCheckAt');
  expect(await t.check(snapshot)).toBeUndefined();
  for (const [time, elapsedMinutes] of [
    ['12:00:00', 90],
    ['12:30:00', 120],
    ['13:00:00', 150],
    ['13:30:00', 180],
  ] as const) {
    t.at(time);
    expect(await t.check(snapshot)).toMatchObject({ outcome: 'wake_enqueued' });
    expect(t.admit.mock.lastCall![0].activeTimers?.[0].elapsedMinutes).toBe(elapsedMinutes);
    expect(await t.check(snapshot)).toBeUndefined();
  }
  expect(new Set(t.admit.mock.calls.map(([e]) => e.opportunityId)).size).toBe(5);
  t.at('14:00:00');
  t.timer('13:00:00', 'Study');
  expect(await t.check(snapshot)).toMatchObject({ outcome: 'wake_enqueued' });
  for (const name of ['Sleep', 'Exercise', 'Unknown']) {
    t.at('14:30:00');
    t.timer('10:00:00', name);
    snapshot.nextAt = 0;
    expect(await t.check(snapshot)).toMatchObject({ outcome: 'atl_running' });
  }
  expect(t.admit).toHaveBeenCalledTimes(6);
  expect(t.latest).not.toHaveBeenCalled();
});
it.each(['idle', 'paused'] as const)('allows fresh %s even when last activity is unavailable', async (status) => {
  const t = focus();
  t.current.mockResolvedValue({
    status,
    timers: [],
    source: 'atimelogger-cloud',
    availability: 'available',
    observedAt: iso(date('11:00:00')),
    readFrom: 'cloud',
  });
  t.latest.mockResolvedValue({
    source: 'atimelogger-cloud',
    readFrom: null,
    observedAt: null,
    availability: 'unavailable',
    status: 'unknown',
    activity: null,
    reason: 'request_failed',
  });
  expect(await t.check()).toMatchObject({ outcome: 'wake_enqueued' });
  expect(t.admit.mock.calls[0]![0]).not.toHaveProperty('endedAt');
  expect(validObservation(t.admit.mock.calls[0]![0])).toBe(true);
});
it('does not sample any source or replay missed fixed-window slots; default cadence three hours', async () => {
  const state: LiveScheduleState = {},
    packets: ObservationEvent[] = [];
  const rule = parseRoutineWindow({ windowStart: '19:00', windowEnd: '23:00' });
  const check = (time: string, s = state) =>
    checkPeriodicRoutine(
      zone,
      rule,
      s,
      async (e) => {
        packets.push(e);
        return 'wake_enqueued';
      },
      () => date(time),
    );
  expect(await check('18:50:00')).toBeUndefined();
  expect(state.nextAt).toBe(date('19:00:00'));
  await check('19:00:01');
  expect(packets).toHaveLength(1);
  expect(observationContact(packets[0]!, date('19:00:01'), zone)).toEqual({
    source: 'augents-observations',
    event: 'routineAwaken',
    eventTime: '12-03 19:00',
    timezone: zone,
    payload: {},
    nextCheckAt: '12-03 22:00',
  });
  expect(await check('21:00:00', JSON.parse(JSON.stringify(state)))).toBeUndefined();
  await check('22:12:00');
  expect(packets).toHaveLength(1);
  expect(state.nextAt).toBe(Date.parse('2026-12-04T19:00:00-08:00'));
  const fresh: LiveScheduleState = {};
  await check('19:45:00', fresh);
  expect(fresh.nextAt).toBe(date('22:00:00'));
  await check('22:00:00', fresh);
  expect(packets).toHaveLength(2);
  expect(validObservation(packets[1]!)).toBe(true);
  expect(await check('23:00:00', {})).toBeUndefined();
});
