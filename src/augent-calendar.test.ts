import { expect, test, vi } from 'vitest';
import { queryAugentCalendar } from './augent-calendar.js';
import { augentCalendarEnabled } from './augent-calendar-policy.js';
import type { CalendarEvent, ICloudCalendarReader } from './observations/calendar.js';

const zone = 'America/Los_Angeles';
const now = Date.parse('2026-03-08T04:00:00Z'); // still Saturday locally
const available = (events: CalendarEvent[] = []) => ({ status: 'available' as const, events });

test('uses local today and civil midnight on both DST transitions', async () => {
  const reader = vi.fn<ICloudCalendarReader>(async () => available());
  expect(await queryAugentCalendar('calendar_list_events', {}, reader, zone, now)).toMatchObject({ startDate: '2026-03-07', events: [] });
  for (const [date, hours] of [['2026-03-08', 23], ['2026-11-01', 25]] as const) {
    await queryAugentCalendar('calendar_list_events', { date }, reader, zone, now);
    const [{ startsAt, endsAt }] = reader.mock.lastCall!;
    expect(Date.parse(endsAt) - Date.parse(startsAt)).toBe(hours * 3600000);
  }
});

test('searches only shared titles, preserves separate occurrences, returns approved fields', async () => {
  const make = (startsAt: string, endsAt: string, sharedTitle?: string): CalendarEvent => ({
    kind: 'timed', startsAt, endsAt, sharedTitle, hasOnlineJoin: true, link: 'https://example.org/activity',
  });
  const prev = make('2026-03-07T05:00:00Z', '2026-03-08T10:00:00Z', 'Meet 演讲');
  const moved = make('2026-03-08T21:00:00Z', '2026-03-08T22:00:00Z', 'MEET 演讲');
  const allDay = { kind: 'allDay', startsOn: '2026-03-06', endsOn: '2026-03-09', sharedTitle: 'meet', notes: 'private' } as const;
  const reader: ICloudCalendarReader = async () => available([moved, prev, allDay, { ...moved, sharedTitle: undefined }, moved]);
  const result = await queryAugentCalendar('calendar_search_events', { query: ' Meet ', startDate: '2026-03-07', endDate: '2026-03-08' }, reader, zone, now);
  if (result.status !== 'available') throw new Error('Expected available');
  expect(result.events.map(e => e.title)).toEqual(['meet', 'Meet 演讲', 'MEET 演讲', 'MEET 演讲']);
  expect(result.events[0]).toEqual({ title: 'meet', allDay: true, startsOn: '2026-03-06', endsOnExclusive: '2026-03-09' });
  expect(result.events[2]).toMatchObject({ startsAt: '2026-03-08 14:00', hasOnlineJoin: true, link: 'https://example.org/activity' });
  expect(JSON.stringify(result)).not.toContain('private');
});

test('validates inputs, bounds ranges, distinguishes no result from reader failure', async () => {
  const reader = vi.fn<ICloudCalendarReader>(async () => available());
  for (const args of [{ date: '2026-02-30' }, { date: '2026-03-08', startDate: '2026-03-08' }, { startDate: '2026-03-01', endDate: '2026-03-08' }, { calendarId: 'private' }]) {
    expect(await queryAugentCalendar('calendar_list_events', args, reader, zone, now)).toMatchObject({ status: 'invalid' });
  }
  for (const previous of ['list_events', 'search_events']) {
    expect(await queryAugentCalendar(previous, {}, reader, zone, now)).toMatchObject({ status: 'invalid' });
  }
  expect(reader).not.toHaveBeenCalled();
  expect(await queryAugentCalendar('calendar_search_events', { query: 'gym' }, reader, zone, now)).toMatchObject({ status: 'available', startDate: '2026-03-07', endDate: '2026-03-21', events: [] });
  expect(reader).toHaveBeenCalledTimes(15);
  reader.mockClear();
  expect(await queryAugentCalendar('calendar_search_events', { query: 'gym', startDate: '2026-03-07', endDate: '2026-04-05' }, reader, zone, now)).toMatchObject({ status: 'available' });
  expect(reader).toHaveBeenCalledTimes(30);
  expect(await queryAugentCalendar('calendar_search_events', { query: 'gym', startDate: '2026-03-07', endDate: '2026-04-06' }, reader, zone, now)).toMatchObject({ status: 'invalid' });
  reader.mockResolvedValueOnce(available()).mockResolvedValueOnce({ status: 'unavailable' });
  expect(await queryAugentCalendar('calendar_list_events', { startDate: '2026-03-07', endDate: '2026-03-08' }, reader, zone, now)).toEqual({ status: 'unavailable' });
});

test('only enabled original group/session is admitted by runner policy', () => {
  try {
    vi.stubEnv('NANOCLAW_AUGENT_CALENDAR', '0');
    vi.stubEnv('NANOCLAW_AUGENT_CALENDAR_GROUP_ID', 'g');
    vi.stubEnv('NANOCLAW_AUGENT_CALENDAR_SESSION_ID', 's');
    expect(augentCalendarEnabled('g', 's')).toBe(false);
    vi.stubEnv('NANOCLAW_AUGENT_CALENDAR', '1');
    expect(augentCalendarEnabled('g', 's')).toBe(true);
    expect(augentCalendarEnabled('g', 'other')).toBe(false);
    expect(augentCalendarEnabled('other', 's')).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});
