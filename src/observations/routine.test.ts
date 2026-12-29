import { expect, it, vi } from 'vitest';
import {
  checkObservations,
  checkPeriodicRoutine,
  periodicRoutinePlan,
  type LiveScheduleState,
} from './live-schedule.js';
import { parseRoutineWindow } from './preferences.js';
import { observationContact } from './contact.js';
import { validObservation, type ObservationEvent } from './event.js';
import type { ATLCurrentState, ATLLatestActivity } from './atl.js';

const zone = 'America/Los_Angeles';
const date = (s: string) => Date.parse('2026-12-03T' + s + '-08:00');
const iso = (n: number) => new Date(n).toISOString();
const settings = { timezone: zone, sleepTypeIds: ['Sleep'], dayIntervalMinutes: 25 };
function focus() {
  let now = date('11:00:00'),
    start = date('10:59:30'),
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
it.each(['Study', 'Work', 'Other'])(
  'admits Focus-%s from the first minute, including later checks of the same segment across restart',
  async (name) => {
    const t = focus();
    t.timer('10:59:30', name);
    expect(await t.check()).toMatchObject({ outcome: 'wake_enqueued' });
    const snapshot = JSON.parse(JSON.stringify(t.state));
    const event = t.admit.mock.calls[0]![0];
    expect(validObservation(event)).toBe(true);
    const packet = observationContact(event, date('11:00:00'), zone);
    expect(packet).toMatchObject({
      source: 'augents-observations',
      event: 'routineAwaken',
      eventTime: '12-03 11:00',
      nextCheckAt: '12-03 11:25',
      payload: {
        aTimeLogger: {
          status: 'running',
          activeTimers: [{ activityType: 'Focus-' + name, startedAt: '12-03 10:59', elapsedMinutes: 0 }],
        },
      },
    });
    expect(packet).not.toHaveProperty('eventType');
    expect(Object.keys(packet).at(-1)).toBe('nextCheckAt');
    expect(await t.check(snapshot)).toBeUndefined();
    t.at('11:24:59');
    expect(await t.check(snapshot)).toBeUndefined();
    for (const [time, elapsedMinutes] of [
      ['11:25:00', 25],
      ['11:50:00', 50],
      ['12:15:00', 75],
    ] as const) {
      t.at(time);
      expect(await t.check(snapshot)).toMatchObject({ outcome: 'wake_enqueued' });
      const later = t.admit.mock.lastCall![0];
      expect(later.activeTimers?.[0]).toMatchObject({ elapsedMinutes, startedAt: event.activeTimers![0].startedAt });
      expect(validObservation(later)).toBe(true);
      expect(await t.check(snapshot)).toBeUndefined();
    }
    expect(new Set(t.admit.mock.calls.map(([e]) => e.opportunityId)).size).toBe(4);
    expect(t.admit).toHaveBeenCalledTimes(4);
    expect(t.latest).not.toHaveBeenCalled();
  },
);
it.each(['Sleep', 'Exercise', 'Unknown'])('still rejects a running %s timer', async (name) => {
  const t = focus();
  t.timer('10:59:30', name);
  expect(await t.check()).toMatchObject({ outcome: 'atl_running' });
  expect(t.admit).not.toHaveBeenCalled();
});
it('still rejects a focus segment that starts in the future', async () => {
  const t = focus();
  t.timer('11:00:01');
  expect(await t.check()).toMatchObject({ outcome: 'atl_running' });
  expect(t.admit).not.toHaveBeenCalled();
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
it('does not sample any source or replay missed fixed-window slots; default cadence 30 minutes', async () => {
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
    nextCheckAt: '12-03 19:30',
  });
  expect(await check('19:10:00', JSON.parse(JSON.stringify(state)))).toBeUndefined();
  await check('22:42:00');
  expect(packets).toHaveLength(1);
  expect(state.nextAt).toBe(Date.parse('2026-12-04T19:00:00-08:00'));
  const fresh: LiveScheduleState = {};
  await check('19:45:00', fresh);
  expect(fresh.nextAt).toBe(date('20:00:00'));
  await check('20:00:00', fresh);
  expect(packets).toHaveLength(2);
  expect(validObservation(packets[1]!)).toBe(true);
  expect(await check('23:00:00', {})).toBeUndefined();
});

it('retains a moved periodic cadence today and resets to opening on the next local day', async () => {
  const rule = { windowStart: '19:00', windowEnd: '23:00', intervalMinutes: 30 };
  const state: LiveScheduleState = {
    routinePlan: periodicRoutinePlan(zone, rule),
    nextAt: date('20:10:00'),
  };
  const admit = vi.fn(async (_e: ObservationEvent) => 'wake_enqueued' as const);
  const check = (at: string) => checkPeriodicRoutine(zone, rule, state, admit, () => Date.parse(at));
  await check('2026-12-03T20:00:00-08:00');
  expect(admit).not.toHaveBeenCalled();
  await check('2026-12-03T20:10:00-08:00');
  expect(admit).toHaveBeenCalledTimes(1);
  expect(state.lastRoutineAt).toBe(date('20:10:00'));
  expect(state.nextAt).toBe(date('20:40:00'));
  await check('2026-12-03T22:56:00-08:00');
  expect(admit).toHaveBeenCalledTimes(1);
  expect(state.nextAt).toBe(Date.parse('2026-12-04T19:00:00-08:00'));
  await check('2026-12-04T19:00:00-08:00');
  expect(admit).toHaveBeenCalledTimes(2);
  expect(state.nextAt).toBe(Date.parse('2026-12-04T19:30:00-08:00'));
});
