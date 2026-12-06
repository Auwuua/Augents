import { localClockMillis } from '../timezone.js';
import { localContactTime, shortContactTime } from './contact.js';
import type { ObservationPhase } from './event.js';

export interface CalendarMetadata {
  sharedTitle?: string;
  location?: string;
  hasOnlineJoin?: true;
  link?: string;
}

export type CalendarEvent = CalendarMetadata &
  (
    | {
        kind: 'timed';
        startsAt: string;
        endsAt: string;
        availability?: 'busy' | 'free' | 'tentative';
      }
    | { kind: 'allDay'; startsOn: string; endsOn: string }
  );

/** Return overlapping events in the authorized iCloud calendars for a half-open range. */
export type ICloudCalendarReader = (
  range: { startsAt: string; endsAt: string; timezone: string },
  signal?: AbortSignal,
) => Promise<{ status: 'available'; events: readonly CalendarEvent[] } | { status: 'unavailable' }>;

type AgendaEntry = { startsAt: string; endsAt: string; title?: string } & Omit<CalendarMetadata, 'sharedTitle'>;
export type AppleCalendarContact =
  | { status: 'unavailable' }
  | { status: 'busy' | 'noActiveEvent'; today: AgendaEntry[] }
  | { status: 'busy' | 'noActiveEvent'; currentBusyEvents?: AgendaEntry[]; nextEvent?: AgendaEntry };

const unavailable = { status: 'unavailable' } as const;
const lookAhead = 60 * 60_000;
const iso = (time: number) => new Date(time).toISOString();

function absoluteTime(value: string) {
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
}

function validDate(value: string) {
  const day = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(day) && iso(day).slice(0, 10) === value;
}

export async function readCalendarContact(
  reader: ICloudCalendarReader | undefined,
  phase: ObservationPhase,
  now: number,
  timezone: string,
  signal?: AbortSignal,
): Promise<AppleCalendarContact | undefined> {
  if (phase === 'bedtime') return;
  if (!reader || signal?.aborted) return unavailable;
  const today = localContactTime(now, timezone).slice(0, 10);
  const tomorrow = iso(Date.parse(today + 'T00:00:00Z') + 24 * lookAhead).slice(0, 10);
  const start = phase === 'morning' ? localClockMillis(today, '00:00', timezone) : now;
  const end = phase === 'morning' ? localClockMillis(tomorrow, '00:00', timezone) : now + lookAhead;
  const range = { startsAt: iso(start), endsAt: iso(phase === 'day' ? end + 1 : end), timezone };
  let cancel: () => void = () => {};
  const stopped = new Promise<typeof unavailable>((resolve) => {
    cancel = () => resolve(unavailable);
    signal?.addEventListener('abort', cancel, { once: true });
  });
  try {
    const response = await Promise.race([reader(range, signal), stopped]);
    if (response.status !== 'available') return unavailable;
    const timed: { starts: number; ends: number; busy: boolean; entry: AgendaEntry }[] = [];
    const allDay: { date: string; entry: AgendaEntry }[] = [];
    for (const event of response.events) {
      const title = event.sharedTitle?.trim();
      const metadata = {
        ...(title && { title }),
        ...(event.location && { location: event.location }),
        ...(event.hasOnlineJoin === true && { hasOnlineJoin: true as const }),
        ...(event.link && { link: event.link }),
      };
      if (event.kind === 'allDay') {
        if (!validDate(event.startsOn) || !validDate(event.endsOn) || event.endsOn <= event.startsOn)
          return unavailable;
        if (event.startsOn <= today && event.endsOn > today) {
          allDay.push({
            date: event.startsOn,
            entry: { startsAt: event.startsOn.slice(5), endsAt: event.endsOn.slice(5), ...metadata },
          });
        }
      } else {
        const starts = absoluteTime(event.startsAt);
        const ends = absoluteTime(event.endsAt);
        if (!Number.isFinite(starts) || !Number.isFinite(ends) || ends <= starts) return unavailable;
        const entry = {
          startsAt: shortContactTime(starts, timezone),
          endsAt: shortContactTime(ends, timezone),
          ...metadata,
        };
        timed.push({ starts, ends, busy: event.availability === 'busy', entry });
      }
    }
    timed.sort((a, b) => a.starts - b.starts || a.ends - b.ends);
    const busy = timed.filter((event) => event.busy && event.starts <= now && now < event.ends);
    const status = busy.length ? 'busy' : 'noActiveEvent';
    if (phase === 'morning') {
      allDay.sort((a, b) => a.date.localeCompare(b.date));
      return {
        status,
        today: [
          ...allDay.map((event) => event.entry),
          ...timed.filter((event) => event.starts < end && event.ends > start).map((event) => event.entry),
        ],
      };
    }
    const next = timed.find((event) => now < event.starts && event.starts <= end);
    return {
      status,
      ...(busy.length && { currentBusyEvents: busy.map((event) => event.entry) }),
      ...(next && { nextEvent: next.entry }),
    };
  } catch {
    return unavailable;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
