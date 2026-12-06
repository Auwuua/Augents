import { expect, it, vi } from 'vitest';

import { calendarMetadata, calendarSharingFields } from './calendar-metadata.js';
import { readCalendarContact } from './calendar.js';
import { createEventKitCalendarReader, parseEventKitCalendarConfig } from './eventkit-calendar.js';

const zone = 'America/Los_Angeles';
const now = Date.parse('2026-12-05T20:30:00Z');
const zoom = 'https://us02web.zoom.us/j/123456789?pwd=testing';
const page = 'https://example.org/events/workshop';
const selected = {
  sourceId: 'fixture-icloud-source',
  calendarId: 'fixture-calendar',
  share: [...calendarSharingFields],
};
const permissions = parseEventKitCalendarConfig(
  {
    application: 'Augents Calendar Reader.app',
    calendars: [selected, { ...selected, calendarId: 'time-only', share: [] }],
  },
  '/test/deployment',
);

it.each([
  [{ location: '\n  East Hall  \n123 Elm Street' }, { location: 'East Hall' }],
  [{ url: zoom }, { hasOnlineJoin: true }],
  [
    { location: 'East Hall', notes: 'Join online: ' + zoom },
    { location: 'East Hall', hasOnlineJoin: true },
  ],
  [{ notes: 'Nothing to share' }, {}],
  [{ location: '123 East Hall Road' }, {}],
  [{ location: '37.8701, -122.2577' }, {}],
  [{ location: 'https://example.org/venue' }, {}],
  [{ location: 'Somewhere near the entrance' }, {}],
  [{ notes: 'Online: ' + zoom + '\nEvent page: ' + page }, { hasOnlineJoin: true, link: page }],
  [
    {
      notes:
        'Zoom: ' +
        zoom +
        '\nCancel: https://example.org/events/cancel\n' +
        'Event page: https://example.org/events/private?token=testing\nLog in: https://example.org/events/login',
    },
    { hasOnlineJoin: true },
  ],
  [{ notes: 'Event details: https://127.0.0.1/events/private' }, {}],
])('projects only explicitly shareable event details for %j', (input, expected) => {
  expect(calendarMetadata(input, calendarSharingFields)).toEqual(expected);
});

it('uses the per-calendar sharing scope at the adapter boundary and sends only normalized fields onward', async () => {
  const event = {
    kind: 'timed',
    startsAt: '2026-12-05T20:00:00Z',
    endsAt: '2026-12-05T21:00:00Z',
    availability: 'busy',
    title: 'Synthetic title',
    location: 'East Hall\n123 Elm Street',
    notes: 'Zoom: ' + zoom + '\nEvent details: ' + page,
    organizer: 'Private',
    attendees: ['Private'],
  };
  const invoke = vi.fn(async () => ({
    status: 'available',
    events: [
      { calendarId: selected.calendarId, ...event },
      { calendarId: 'time-only', ...event },
    ],
  }));
  const reader = createEventKitCalendarReader(permissions, invoke);
  expect(await readCalendarContact(reader, 'day', now, zone)).toEqual({
    status: 'busy',
    currentBusyEvents: [
      {
        startsAt: '12-05 12:00',
        endsAt: '12-05 13:00',
        title: 'Synthetic title',
        location: 'East Hall',
        hasOnlineJoin: true,
        link: page,
      },
      { startsAt: '12-05 12:00', endsAt: '12-05 13:00' },
    ],
  });
  expect(invoke).toHaveBeenCalledWith(
    permissions.application,
    expect.objectContaining({
      operation: 'read',
      calendars: permissions.calendars,
    }),
    undefined,
  );
  invoke.mockResolvedValueOnce({ status: 'available', events: [{ calendarId: 'unexpected', ...event }] });
  expect(await readCalendarContact(reader, 'morning', now, zone)).toEqual({ status: 'unavailable' });
  invoke.mockResolvedValueOnce({ status: 'unavailable', events: [] });
  expect(await readCalendarContact(reader, 'day', now, zone)).toEqual({ status: 'unavailable' });
  expect(await readCalendarContact(reader, 'bedtime', now, zone)).toBeUndefined();
  expect(invoke).toHaveBeenCalledTimes(3);
});
