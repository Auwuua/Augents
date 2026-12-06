import fs from 'node:fs';
import path from 'node:path';

import {
  createEventKitCalendarReader,
  invokeEventKit,
  parseEventKitCalendarConfig,
} from '../src/observations/eventkit-calendar.js';
import { shortContactTime } from '../src/observations/contact.js';
import { isValidTimezone, localClockMillis } from '../src/timezone.js';

const [operation, input, date, timezone] = process.argv.slice(2);
if (!input) {
  throw new Error(
    'Usage: observations-calendar.ts authorize|list <bundle> or verify <config.json> <YYYY-MM-DD> <timezone>',
  );
}
if (operation === 'authorize' || operation === 'list') {
  const result = await invokeEventKit(path.resolve(input), { operation });
  console.log(JSON.stringify(result, null, 2));
} else if (
  operation === 'verify' &&
  date &&
  /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  timezone &&
  isValidTimezone(timezone)
) {
  const config = parseEventKitCalendarConfig(
    JSON.parse(fs.readFileSync(input, 'utf8')),
    path.dirname(path.resolve(input)),
  );
  const tomorrow = new Date(Date.parse(date + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10);
  const start = new Date(localClockMillis(date, '00:00', timezone)).toISOString();
  const end = new Date(localClockMillis(tomorrow, '00:00', timezone)).toISOString();
  const before = performance.now();
  const result = await createEventKitCalendarReader(config)(
    { startsAt: start, endsAt: end, timezone },
    AbortSignal.timeout(5000),
  );
  console.log(
    JSON.stringify(
      {
        status: result.status,
        scope: config.sourceId === undefined ? 'explicitCalendars' : 'iCloudSource',
        ...(config.calendars && { selectedCalendarCount: config.calendars.length }),
        milliseconds: Math.round(performance.now() - before),
        ...(result.status === 'available' && {
          events: result.events.map((event) => ({
            kind: event.kind,
            ...(event.kind === 'timed'
              ? {
                  startsAt: shortContactTime(event.startsAt, timezone),
                  endsAt: shortContactTime(event.endsAt, timezone),
                  availability: event.availability ?? 'unmarked',
                }
              : { startsOn: event.startsOn, endsOn: event.endsOn }),
            titleShared: !!event.sharedTitle,
            locationShared: !!event.location,
            onlineJoinRecognized: !!event.hasOnlineJoin,
            publicEventPageShared: !!event.link,
          })),
        }),
      },
      null,
      2,
    ),
  );
  if (result.status !== 'available') process.exitCode = 1;
} else {
  throw new Error('Invalid Calendar probe operation or local date and timezone');
}
