import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { CalendarEvent, ICloudCalendarReader } from './calendar.js';
import { calendarMetadata, calendarSharingFields, type CalendarSharingField } from './calendar-metadata.js';

const exec = promisify(execFile);
const unavailable = { status: 'unavailable' } as const;

interface CalendarSelection {
  sourceId: string;
  calendarId: string;
  share: CalendarSharingField[];
}
export interface EventKitCalendarConfig {
  application: string;
  calendars: CalendarSelection[];
}
type EventKitRequest =
  | { operation: 'authorize' | 'list' }
  | { operation: 'read'; startsAt: string; endsAt: string; calendars: CalendarSelection[] };

export async function invokeEventKit(
  application: string,
  request: EventKitRequest,
  signal?: AbortSignal,
): Promise<unknown> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'augents-calendar-'));
  const input = path.join(directory, 'request.json');
  const output = path.join(directory, 'response.json');
  try {
    await fs.writeFile(input, JSON.stringify(request), { mode: 0o600 });
    await exec('/usr/bin/open', ['-n', '-g', '-W', '-a', application, '--args', input, output], { signal });
    return JSON.parse(await fs.readFile(output, 'utf8'));
  } finally {
    await fs.rm(directory, { force: true, recursive: true });
  }
}

export function parseEventKitCalendarConfig(raw: Record<string, unknown>, directory: string): EventKitCalendarConfig {
  const { application, calendars } = raw;
  if (
    typeof application !== 'string' ||
    !application.endsWith('.app') ||
    !Array.isArray(calendars) ||
    !calendars.length
  )
    throw new Error('Calendar configuration needs a reader bundle and selected iCloud calendars');
  const selected = new Set<string>();
  for (const item of calendars) {
    if (
      !item ||
      typeof item.sourceId !== 'string' ||
      !item.sourceId.trim() ||
      typeof item.calendarId !== 'string' ||
      !item.calendarId.trim() ||
      selected.has(item.calendarId) ||
      !Array.isArray(item.share) ||
      item.share.some((field: unknown) => !calendarSharingFields.some((allowed) => allowed === field))
    )
      throw new Error('Invalid iCloud calendar selection or sharing scope');
    selected.add(item.calendarId);
  }
  return { application: path.resolve(directory, application), calendars };
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function createEventKitCalendarReader(
  config: EventKitCalendarConfig,
  invoke = invokeEventKit,
): ICloudCalendarReader {
  const sharing = new Map(config.calendars.map((selection) => [selection.calendarId, selection.share]));
  return async (range, signal) => {
    if (signal?.aborted) return unavailable;
    const response = (await invoke(
      config.application,
      {
        operation: 'read',
        startsAt: range.startsAt,
        endsAt: range.endsAt,
        calendars: config.calendars,
      },
      signal,
    )) as { status?: string; events?: Record<string, unknown>[] } | null;
    if (response?.status !== 'available' || !Array.isArray(response.events)) return unavailable;
    const events: CalendarEvent[] = [];
    for (const event of response.events) {
      if (!event || typeof event.calendarId !== 'string') return unavailable;
      const fields = sharing.get(event.calendarId);
      if (!fields) return unavailable;
      const metadata = calendarMetadata(
        {
          title: string(event.title),
          location: string(event.location),
          notes: string(event.notes),
          url: string(event.url),
        },
        fields,
      );
      if (event.kind === 'allDay' && typeof event.startsOn === 'string' && typeof event.endsOn === 'string') {
        events.push({ kind: 'allDay', startsOn: event.startsOn, endsOn: event.endsOn, ...metadata });
      } else if (event.kind === 'timed' && typeof event.startsAt === 'string' && typeof event.endsAt === 'string') {
        const availability =
          event.availability === 'busy' || event.availability === 'free' || event.availability === 'tentative'
            ? event.availability
            : undefined;
        events.push({ kind: 'timed', startsAt: event.startsAt, endsAt: event.endsAt, availability, ...metadata });
      } else return unavailable;
    }
    return { status: 'available', events };
  };
}
