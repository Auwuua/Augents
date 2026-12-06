import type { ObservationEvent } from './event.js';
import type { AppleCalendarContact } from './calendar.js';

const eventTypes = {
  morning: 'morningGreeting',
  day: 'daytimeCheckIn',
  bedtime: 'bedtimeCheckIn',
} as const;

export function localContactTime(time: number | string, timezone: string): string {
  const fields = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(time))
      .map(({ type, value }) => [type, value]),
  );
  return (
    fields.year + '-' + fields.month + '-' + fields.day + 'T' + fields.hour + ':' + fields.minute + ':' + fields.second
  );
}

export function shortContactTime(time: number | string, timezone: string): string {
  return localContactTime(time, timezone).slice(5, 16).replace('T', ' ');
}

export function observationContact(
  event: ObservationEvent,
  submittedAt: number,
  timezone: string,
  calendar?: AppleCalendarContact,
) {
  const ended = event.endedAt && shortContactTime(event.endedAt, timezone);
  return {
    source: 'augents-observations',
    event: 'contact',
    eventType: eventTypes[event.phase],
    eventTime: localContactTime(submittedAt, timezone),
    timezone,
    payload: {
      aTimeLogger: {
        status: event.status,
        checkedAt: shortContactTime(event.observedAt, timezone),
        ...(ended && event.phase === 'day' && { lastActivityEndedAt: ended }),
        ...(ended && event.phase === 'morning' && { lastSleepEndedAt: ended }),
      },
      ...(event.phase !== 'bedtime' && { appleCalendar: calendar ?? { status: 'unavailable' } }),
    },
  };
}
