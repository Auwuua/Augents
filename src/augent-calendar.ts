import { formatLocalStamp, localClockMillis } from './timezone.js';
import type { CalendarEvent, ICloudCalendarReader } from './observations/calendar.js';

const dayMs = 86_400_000;
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);
const unavailable = { status: 'unavailable' } as const;
const invalid = { status: 'invalid', message: 'Use YYYY-MM-DD. Provide date or both startDate and endDate for calendar_list_events (maximum 7 days). For calendar_search_events, provide a title keyword and optionally both range dates (maximum 30 days).' } as const;

function dayNumber(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && isoDay(time) === value ? time : NaN;
}

function project(event: CalendarEvent, timezone: string) {
  const shared = {
    ...(event.sharedTitle && { title: event.sharedTitle }),
    ...(event.location && { location: event.location }),
    ...(event.hasOnlineJoin === true && { hasOnlineJoin: true }),
    ...(event.link && { link: event.link }),
  };
  if (event.kind === 'allDay') return { allDay: true, startsOn: event.startsOn, endsOnExclusive: event.endsOn, ...shared };
  return {
    allDay: false,
    startsAt: formatLocalStamp(new Date(event.startsAt), timezone),
    endsAt: formatLocalStamp(new Date(event.endsAt), timezone),
    ...(event.availability && { availability: event.availability }),
    ...shared,
  };
}

export async function queryAugentCalendar(
  name: unknown, args: unknown, reader: ICloudCalendarReader, timezone: string, now: number, signal?: AbortSignal,
) {
  if ((name !== 'calendar_list_events' && name !== 'calendar_search_events') || !args || typeof args !== 'object' || Array.isArray(args)) return invalid;
  const values = args as Record<string, unknown>;
  const search = name === 'calendar_search_events';
  if (Object.keys(values).some(key => !['startDate', 'endDate', search ? 'query' : 'date'].includes(key))) return invalid;
  const query = typeof values.query === 'string' ? values.query.trim().toLowerCase() : '';
  if (search && (!query || query.length > 200)) return invalid;
  const maxDays = search ? 30 : 7;
  const today = dayNumber(formatLocalStamp(new Date(now), timezone).slice(0, 10));
  const hasRange = 'startDate' in values || 'endDate' in values;
  if (hasRange && 'date' in values) return invalid;
  const start = hasRange ? dayNumber(values.startDate) : 'date' in values ? dayNumber(values.date) : today;
  const end = hasRange ? dayNumber(values.endDate) : start + (search ? 14 : 0) * dayMs;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start >= maxDays * dayMs) return invalid;

  // The deployed, already-authorized EventKit helper accepts <= 26 hours per request.
  // Query local civil days separately without modifying its executable or permissions.
  const rows: { key: string; event: CalendarEvent }[] = [];
  try {
    for (let cursor = start; cursor <= end; cursor += dayMs) {
      if (signal?.aborted) return unavailable;
      const day = isoDay(cursor);
      const following = isoDay(cursor + dayMs);
      const sliceStart = localClockMillis(day, '00:00', timezone);
      const sliceEnd = localClockMillis(following, '00:00', timezone);
      if (sliceStart === sliceEnd) continue; // A civil day skipped by a timezone change.
      const response = await reader({ startsAt: new Date(sliceStart).toISOString(), endsAt: new Date(sliceEnd).toISOString(), timezone }, signal);
      if (response.status !== 'available' || signal?.aborted) return unavailable;
      for (const event of response.events) {
        // Each occurrence belongs to its first overlapping day within the query.
        // Do not deduplicate by title/clock: calendars can contain identical slots.
        if (event.kind === 'allDay') {
          if (event.endsOn <= day || event.startsOn >= following || (cursor > start && event.startsOn < day)) continue;
          if (search && !event.sharedTitle?.toLowerCase().includes(query)) continue;
          rows.push({ key: event.startsOn, event });
        } else {
          const from = Date.parse(event.startsAt), to = Date.parse(event.endsAt);
          if (to <= sliceStart || from >= sliceEnd || (cursor > start && from < sliceStart)) continue;
          if (search && !event.sharedTitle?.toLowerCase().includes(query)) continue;
          rows.push({ key: new Date(from).toISOString(), event });
        }
      }
    }
    rows.sort((a, b) => a.key.localeCompare(b.key));
    return { status: 'available' as const, timezone, startDate: isoDay(start), endDate: isoDay(end), events: rows.map(({ event }) => project(event, timezone)) };
  } catch {
    return unavailable;
  }
}
