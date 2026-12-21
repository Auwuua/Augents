import { expect, it } from 'vitest';

import { observationContact } from './contact.js';
import { observationActivityType, type ObservationEvent } from './event.js';

const sample: ObservationEvent = {
  phase: 'day',
  status: 'paused',
  reason: 'routine_awaken',
  source: 'atimelogger-cloud',
  observedAt: '2027-01-01T07:59:54Z',
  endedAt: '2027-01-01T06:38:00Z',
  lastActivityType: 'Focus-Other',
  opportunityId: 'day-1798790394000',
  nextCheckAt: '2027-01-01T08:30:00Z',
  expiresAt: '2027-01-01T08:02:54Z',
};
const zone = 'America/Los_Angeles';
const submitted = Date.parse('2027-01-01T08:00:04Z');

it('projects the submission and ATL observation independently across midnight and year-end', () => {
  expect(observationContact(sample, submitted, zone)).toEqual({
    source: 'augents-observations',
    event: 'routineAwaken',
    nextCheckAt: '01-01 00:30',
    eventTime: '01-01 00:00',
    timezone: zone,
    payload: {
      aTimeLogger: {
        status: 'paused',
        checkedAt: '12-31 23:59',
        lastActivity: { endedAt: '12-31 22:38', activityType: 'Focus-Other' },
      },
    },
  });
  const morning = { ...sample, phase: 'morning' as const };
  expect(observationContact(morning, submitted, zone).payload.aTimeLogger).toEqual({
    status: 'paused',
    checkedAt: '12-31 23:59',
    lastSleepEndedAt: '12-31 22:38',
  });
  expect(observationContact({ ...morning, endedAt: undefined }, submitted, zone).payload.aTimeLogger).toEqual({
    status: 'paused',
    checkedAt: '12-31 23:59',
  });
  expect(observationContact({ ...sample, phase: 'bedtime' }, submitted, zone)).toMatchObject({
    eventType: 'bedtimeCheckIn',
    payload: { aTimeLogger: { status: 'paused', checkedAt: '12-31 23:59' } },
  });
  expect(observationContact({ ...sample, phase: 'bedtime' }, submitted, zone).payload).toEqual({
    aTimeLogger: { status: 'paused', checkedAt: '12-31 23:59' },
  });
});

it('maps only approved ATL names and omits the category when no paired interval is available', () => {
  expect(['Study', 'Work', 'Other', 'Exercise', 'Sleep', 'Unknown', undefined].map(observationActivityType)).toEqual([
    'Focus-Study',
    'Focus-Work',
    'Focus-Other',
    'Exercise',
    'Sleep',
    undefined,
    undefined,
  ]);
  expect(
    observationContact({ ...sample, lastActivityType: undefined }, submitted, zone).payload.aTimeLogger,
  ).not.toHaveProperty('lastActivity.activityType');
  expect(observationContact({ ...sample, endedAt: undefined }, submitted, zone).payload.aTimeLogger).not.toHaveProperty(
    'lastActivity.activityType',
  );
});

it('uses the configured IANA zone through both daylight saving transitions', () => {
  const spring = { ...sample, observedAt: '2026-03-08T09:59:54Z' };
  expect(observationContact(spring, Date.parse('2026-03-08T10:00:01Z'), zone)).toMatchObject({
    eventTime: '03-08 03:00',
    payload: { aTimeLogger: { checkedAt: '03-08 01:59' } },
  });
  const fall = { ...sample, observedAt: '2026-11-01T08:59:54Z' };
  expect(observationContact(fall, Date.parse('2026-11-01T09:00:01Z'), zone)).toMatchObject({
    eventTime: '11-01 01:00',
    payload: { aTimeLogger: { checkedAt: '11-01 01:59' } },
  });
});
