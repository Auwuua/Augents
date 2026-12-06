import { expect, it, vi } from 'vitest';

import { readCalendarContact, type ICloudCalendarReader } from './calendar.js';

const zone = 'America/Los_Angeles';
const now = Date.parse('2026-12-05T20:30:00Z');

it('reports busy timed overlaps and the first timed event in the next 60 minutes', async () => {
  const busy = {
    kind: 'timed' as const,
    startsAt: '2026-12-05T20:10:00Z',
    endsAt: '2026-12-05T20:50:00Z',
    availability: 'busy' as const,
    sharedTitle: '  Approved  ',
    title: 'Private original',
    rawLocation: 'Private address',
    url: 'https://example.invalid',
    notes: 'Private notes',
    attendees: ['private'],
  };
  const reader = vi.fn<ICloudCalendarReader>(async () => ({
    status: 'available',
    events: [
      { ...busy, startsAt: '2026-12-05T21:30:01Z', endsAt: '2026-12-05T22:00:00Z' },
      { ...busy, sharedTitle: undefined, startsAt: '2026-12-05T21:30:00Z', endsAt: '2026-12-05T21:45:00Z' },
      { ...busy, availability: 'tentative', startsAt: '2026-12-05T20:00:00Z' },
      { ...busy, startsAt: '2026-12-05T20:00:00Z', endsAt: '2026-12-05T20:30:00Z' },
      busy,
      { kind: 'allDay', startsOn: '2026-12-05', endsOn: '2026-12-06' },
    ],
  }));
  expect(await readCalendarContact(reader, 'day', now, zone)).toEqual({
    status: 'busy',
    currentBusyEvents: [{ startsAt: '12-05 12:10', endsAt: '12-05 12:50', title: 'Approved' }],
    nextEvent: { startsAt: '12-05 13:30', endsAt: '12-05 13:45' },
  });
  expect(reader).toHaveBeenCalledExactlyOnceWith(
    {
      startsAt: '2026-12-05T20:30:00.000Z',
      endsAt: '2026-12-05T21:30:00.001Z',
      timezone: zone,
    },
    undefined,
  );
});

it('reads the local morning agenda and preserves the exclusive all-day end date', async () => {
  const spring = Date.parse('2026-03-08T16:00:00Z');
  const reader = vi.fn<ICloudCalendarReader>(async () => ({
    status: 'available',
    events: [
      { kind: 'allDay', startsOn: '2026-03-07', endsOn: '2026-03-08', sharedTitle: 'Already ended' },
      { kind: 'timed', startsAt: '2026-03-08T15:30:00Z', endsAt: '2026-03-08T16:30:00Z' },
      { kind: 'allDay', startsOn: '2026-03-07', endsOn: '2026-03-09', sharedTitle: 'Holiday' },
      { kind: 'timed', startsAt: '2026-03-09T07:00:00Z', endsAt: '2026-03-09T08:00:00Z', availability: 'busy' },
    ],
  }));
  expect(await readCalendarContact(reader, 'morning', spring, zone)).toEqual({
    status: 'noActiveEvent',
    today: [
      { startsAt: '03-07', endsAt: '03-09', title: 'Holiday' },
      { startsAt: '03-08 08:30', endsAt: '03-08 09:30' },
    ],
  });
  expect(reader).toHaveBeenCalledExactlyOnceWith(
    {
      startsAt: '2026-03-08T08:00:00.000Z',
      endsAt: '2026-03-09T07:00:00.000Z',
      timezone: zone,
    },
    undefined,
  );
});

it('distinguishes an empty schedule from a failed read and skips the bedtime read', async () => {
  const reader = vi.fn<ICloudCalendarReader>(async () => ({ status: 'available', events: [] }));
  expect(await readCalendarContact(reader, 'bedtime', now, zone)).toBeUndefined();
  expect(reader).not.toHaveBeenCalled();
  expect(await readCalendarContact(reader, 'day', now, zone)).toEqual({ status: 'noActiveEvent' });
  expect(await readCalendarContact(reader, 'morning', now, zone)).toEqual({ status: 'noActiveEvent', today: [] });
  reader.mockResolvedValueOnce({ status: 'unavailable' }).mockRejectedValueOnce(new Error('synthetic unavailable'));
  expect(await readCalendarContact(reader, 'day', now, zone)).toEqual({ status: 'unavailable' });
  expect(await readCalendarContact(reader, 'morning', now, zone)).toEqual({ status: 'unavailable' });
  reader.mockImplementationOnce(() => new Promise(() => {}));
  const controller = new AbortController();
  const cancelled = readCalendarContact(reader, 'day', now, zone, controller.signal);
  controller.abort();
  expect(await cancelled).toEqual({ status: 'unavailable' });
});
