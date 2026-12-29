import { expect, it } from 'vitest';
import { defaultObservationTiming } from '../../observations/preferences.js';
import type { LiveScheduleState } from '../../observations/live-schedule.js';
import { prepareObservationsController, type Overrides } from './controller.js';

const at = (s: string) => Date.parse('2026-12-03T' + s + ':00-08:00');
const prefs = {
  ...defaultObservationTiming,
  timezone: 'America/Los_Angeles',
  routineWindows: { friend: { windowStart: '19:00', windowEnd: '22:00', intervalMinutes: 30 } },
};
function fixture(ruleId?: string, settings = prefs) {
  let state: LiveScheduleState = {
    phase: 'day',
    lastRoutineAt: at('19:30'),
    nextAt: at('20:00'),
    morningComplete: '2026-12-03',
    morningCompletedAt: at('08:30'),
  };
  let overrides: Overrides = {};
  let now = at('19:45');
  function tool(name: string, input: unknown) {
    return prepareObservationsController(name, input, { now, prefs: settings, ruleId, state, overrides }, (o, s) => {
      overrides = o;
      state = s;
    });
  }
  return {
    update: (args: unknown) => tool('update_obs_settings', args),
    get: () => tool('get_obs_settings', {}),
    setState: (s: Partial<LiveScheduleState>) => Object.assign(state, s),
    time: (t: string | number) => (now = typeof t === 'string' ? at(t) : t),
    state: () => state,
  };
}
it('sets an absolute pending time and supports a one-minute adjustment, restoring, and repeating', () => {
  const t = fixture();
  expect(t.get()).toMatchObject({
    timezone: prefs.timezone,
    intervalMinutes: 30,
    window: { start: null, end: '00:00' },
    nextCheckAt: '2026-12-03 20:00',
    editable: {
      intervalMinutes: { min: 15, max: 90, default: 30 },
      nextCheckAt: { maxShiftMinutes: 30 },
    },
  });
  const original = '2026-12-03 20:00';
  const earliest = '2026-12-03 19:59';
  expect(t.update({ nextCheckAt: earliest })).toMatchObject({ previousNextCheckAt: original, nextCheckAt: earliest });
  expect(t.update({ nextCheckAt: original })).toMatchObject({ previousNextCheckAt: earliest, nextCheckAt: original });
  expect(t.update({ nextCheckAt: original })).toMatchObject({ previousNextCheckAt: original, nextCheckAt: original });
  expect(t.update({ nextCheckAt: '2026-12-03 20:05' })).toMatchObject({ nextCheckAt: '2026-12-03 20:05' });
  expect(t.update({ nextCheckAt: '2026-12-03 20:10' })).toMatchObject({
    previousNextCheckAt: '2026-12-03 20:05',
    nextCheckAt: '2026-12-03 20:10',
  });
  // Bound applies to the current slot (20:10), not the original 20:00, now
  // (19:45) or the freshly recalculated 20:15 from the new interval.
  expect(t.update({ intervalMinutes: 45, nextCheckAt: '2026-12-03 20:56' })).toMatchObject({ error: 'invalid_time' });
  expect(t.update({ intervalMinutes: 45, nextCheckAt: '2026-12-03 20:55' })).toMatchObject({
    intervalMinutes: 45,
    previousNextCheckAt: '2026-12-03 20:10',
    nextCheckAt: '2026-12-03 20:55',
    editable: { nextCheckAt: { maxShiftMinutes: 45 } },
  });
  expect(t.update({ intervalMinutes: 30 })).toMatchObject({
    previousNextCheckAt: '2026-12-03 20:55',
    nextCheckAt: original,
  });
});
it('round-trips the shown minute without changing internal seconds and compares the shift at displayed precision', () => {
  const t = fixture();
  t.time('19:10');
  const precise = at('20:00') + 38_789;
  t.setState({ nextAt: precise });
  expect(t.update({ nextCheckAt: '2026-12-03 20:00' })).toMatchObject({
    previousNextCheckAt: '2026-12-03 20:00',
    nextCheckAt: '2026-12-03 20:00',
  });
  expect(t.state().nextAt).toBe(precise);
  expect(t.update({ nextCheckAt: '2026-12-03 19:29' })).toHaveProperty('error', 'invalid_time');
  expect(t.update({ nextCheckAt: '2026-12-03 19:30' })).toMatchObject({ nextCheckAt: '2026-12-03 19:30' });
  expect(t.state().nextAt).toBe(at('19:30'));
});
it.each([
  {},
  { intervalMinutes: 14 },
  { intervalMinutes: 91 },
  { intervalMinutes: 15.5 },
  { window: { end: '24:00' } },
  { window: { start: '23:00', end: '22:00' } },
  { window: { end: '00:16' } },
  { nextCheckOffsetMinutes: 0 },
  { nextCheckAt: '2026-12-03 20:31' },
  { nextCheckAt: '2026-12-03 19:45' },
  { nextCheckAt: '2026-12-03 19:44' },
  { nextCheckAt: '2026-02-30 20:00' },
  { nextCheckAt: '2026-13-01 20:00' },
  { nextCheckAt: '12-03 20:10' },
  { nextCheckAt: '2026-12-03T20:10' },
  { nextCheckAt: '2026-12-03 20:10Z' },
  { nextCheckAt: null },
  { timezone: 'America/New_York' },
  { intervalMinutes: 45, nextCheckAt: '2026-12-03 20:46' },
  { window: { end: '20:10' }, nextCheckAt: '2026-12-03 20:10' },
  { augentId: 'other' },
  { forCheckAt: '2026-12-03 20:00' },
  { window: { start: null, owner: 'other' } },
  { window: {} },
])('validates the entire request before changing any state: %o', (input) => {
  const t = fixture(),
    before = t.get();
  expect(t.update(input)).toHaveProperty('error');
  expect(t.get()).toEqual(before);
});
it('accepts inclusive interval and movement limits; suppresses immediate catch-up', () => {
  const t = fixture();
  t.time('19:55');
  expect(t.update({ intervalMinutes: 15 })).toMatchObject({ nextCheckAt: '2026-12-03 20:00' });
  expect(t.update({ intervalMinutes: 90, nextCheckAt: '2026-12-03 21:30' })).toMatchObject({
    nextCheckAt: '2026-12-03 21:30',
  });
  expect(t.update({ window: { end: '20:00' } })).toMatchObject({ nextCheckAt: null });
  t.time('20:05');
  expect(t.update({ window: { end: '23:00' } })).toMatchObject({ nextCheckAt: '2026-12-03 21:00' });
});
it('uses null before morning; permits future window edits without changing protected phases', () => {
  const t = fixture();
  t.setState({ morningComplete: undefined, phase: 'morning', nextAt: at('08:15') });
  t.time('08:00');
  expect(t.update({ window: { start: '10:00' } })).toMatchObject({ window: { start: '10:00' }, nextCheckAt: null });
  expect(t.update({ nextCheckAt: '2026-12-03 10:05' })).toMatchObject({ error: 'no_pending_check' });
  t.setState({
    morningComplete: '2026-12-03',
    morningCompletedAt: at('09:40'),
    lastRoutineAt: undefined,
    phase: 'day',
    nextAt: at('10:10'),
  });
  t.time('09:45');
  expect(t.update({ window: { start: '10:30' } })).toMatchObject({ nextCheckAt: '2026-12-03 10:30' });
  expect(t.update({ nextCheckAt: '2026-12-03 10:20' })).toHaveProperty('error');
});
it('keeps fixed-window first opening, changes cadence from actual check, and never grants direct pending time edits', () => {
  const t = fixture('friend');
  expect(t.get()).not.toHaveProperty('editable.nextCheckAt');
  expect(t.update({ window: { end: '23:00' }, nextCheckAt: '2026-12-03 20:05' })).toMatchObject({
    error: 'not_editable',
  });
  expect(t.get()).toMatchObject({ window: { start: '19:00', end: '22:00' } });
  expect(t.update({ window: { start: null } })).toHaveProperty('error');
  t.setState({ lastRoutineAt: at('19:33'), nextAt: at('20:03') });
  expect(t.update({ intervalMinutes: 45 })).toMatchObject({ nextCheckAt: '2026-12-03 20:18' });
  expect(t.update({ window: { start: '20:30' } })).toMatchObject({ nextCheckAt: '2026-12-03 20:30' });
  t.time('22:00');
  expect(t.update({ intervalMinutes: 60 })).toMatchObject({ nextCheckAt: '2026-12-04 20:30' });
});

it('uses this morning rather than the previous day as the first anchor', () => {
  const t = fixture();
  t.setState({ morningCompletedAt: at('09:10'), lastRoutineAt: at('18:55') - 86400000, nextAt: at('09:40') });
  t.time('09:20');
  expect(t.update({ intervalMinutes: 45 })).toMatchObject({ nextCheckAt: '2026-12-03 09:55' });
});

it('does not manufacture a pending check with an explicit time, even with an interval update', () => {
  const t = fixture();
  t.time('20:00');
  const original = t.get();
  expect(t.update({ intervalMinutes: 45, nextCheckAt: '2026-12-03 20:15' })).toHaveProperty(
    'error',
    'no_pending_check',
  );
  expect(t.get()).toEqual(original);
});
it('accepts a full date after midnight in the same protected routine window', () => {
  const t = fixture(undefined, { ...prefs, bedtimeStart: '00:30' });
  t.setState({ nextAt: Date.parse('2026-12-03T23:50:00-08:00') });
  t.time('23:35');
  expect(t.update({ window: { end: '00:20' }, nextCheckAt: '2026-12-04 00:05' })).toMatchObject({
    previousNextCheckAt: '2026-12-03 23:50',
    nextCheckAt: '2026-12-04 00:05',
  });
});
it('rejects missing local minutes during spring-forward and accepts a valid new instant after the shift', () => {
  const t = fixture(undefined, { ...prefs, dayEnd: '04:00', bedtimeStart: '05:00' });
  t.setState({
    morningComplete: '2026-03-07',
    morningCompletedAt: Date.parse('2026-03-07T08:00:00-08:00'),
    nextAt: Date.parse('2026-03-08T01:55:00-08:00'),
  });
  t.time(Date.parse('2026-03-08T01:40:00-08:00'));
  expect(t.update({ nextCheckAt: '2026-03-08 02:05' })).toMatchObject({
    error: 'invalid_time',
    message: expect.stringContaining('local minute does not exist'),
  });
  expect(t.update({ nextCheckAt: '2026-03-08 03:05' })).toMatchObject({
    previousNextCheckAt: '2026-03-08 01:55',
    nextCheckAt: '2026-03-08 03:05',
  });
  expect(t.state().nextAt).toBe(Date.parse('2026-03-08T03:05:00-07:00'));
});
it('keeps the current offset in a repeated local hour when possible', () => {
  const t = fixture(undefined, { ...prefs, dayEnd: '04:00', bedtimeStart: '05:00' });
  const scheduled = Date.parse('2026-11-01T01:45:29-08:00');
  t.setState({
    morningComplete: '2026-10-31',
    morningCompletedAt: Date.parse('2026-10-31T08:00:00-07:00'),
    nextAt: scheduled,
  });
  t.time(Date.parse('2026-11-01T01:30:00-08:00'));
  expect(t.update({ nextCheckAt: '2026-11-01 01:45' })).toMatchObject({ nextCheckAt: '2026-11-01 01:45' });
  expect(t.state().nextAt).toBe(scheduled);
  expect(t.update({ nextCheckAt: '2026-11-01 01:44' })).toMatchObject({ nextCheckAt: '2026-11-01 01:44' });
  expect(t.state().nextAt).toBe(Date.parse('2026-11-01T01:44:00-08:00'));
});
