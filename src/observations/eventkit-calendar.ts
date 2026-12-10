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
export type EventKitCalendarConfig = { application: string } & (
  | { sourceId: string; share: CalendarSharingField[]; calendars?: never }
  | { calendars: CalendarSelection[]; sourceId?: never; share?: never }
);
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

function sharingFields(value: unknown): value is CalendarSharingField[] {
  return (
    Array.isArray(value) && value.every((field: unknown) => calendarSharingFields.some((allowed) => allowed === field))
  );
}

export function parseEventKitCalendarConfig(value: unknown, directory: string): EventKitCalendarConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Calendar configuration');
  const { application, calendars, sourceId, share } = value as Record<string, unknown>;
  if (typeof application !== 'string' || !application.endsWith('.app'))
    throw new Error('Calendar configuration needs a reader bundle');
  const bundle = path.resolve(directory, application);
  if (sourceId !== undefined) {
    if (typeof sourceId !== 'string' || !sourceId.trim() || !sharingFields(share) || calendars !== undefined)
      throw new Error('Invalid iCloud source or sharing scope');
    return { application: bundle, sourceId, share };
  }
  if (!Array.isArray(calendars) || !calendars.length || share !== undefined)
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
      !sharingFields(item.share)
    )
      throw new Error('Invalid iCloud calendar selection or sharing scope');
    selected.add(item.calendarId);
  }
  return { application: bundle, calendars };
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function createEventKitCalendarReader(
  config: EventKitCalendarConfig,
  invoke = invokeEventKit,
  options: { reuseSelection?: boolean } = {},
): ICloudCalendarReader {
  let selection: Promise<CalendarSelection[] | undefined> | undefined;
  const resolveSelection = async (signal?: AbortSignal) => {
    if (config.sourceId === undefined) return config.calendars;
    const { sourceId, share } = config;
    const listing = (await invoke(config.application, { operation: 'list' }, signal)) as {
      status?: string;
      calendars?: { sourceId?: unknown; calendarId?: unknown }[];
    } | null;
    if (signal?.aborted || listing?.status !== 'available' || !Array.isArray(listing.calendars)) return;
    const discovered = new Set<string>();
    for (const item of listing.calendars) {
      if (item?.sourceId === sourceId && typeof item.calendarId === 'string' && item.calendarId.trim())
        discovered.add(item.calendarId);
    }
    return [...discovered].map((calendarId) => ({ calendarId, sourceId, share }));
  };
  return async (range, signal) => {
    if (signal?.aborted) return unavailable;
    const calendars = await (options.reuseSelection
      ? (selection ??= resolveSelection(signal))
      : resolveSelection(signal));
    if (signal?.aborted || !calendars?.length) return unavailable;
    const sharing = new Map(calendars.map((selection) => [selection.calendarId, selection.share]));
    const response = (await invoke(
      config.application,
      {
        operation: 'read',
        startsAt: range.startsAt,
        endsAt: range.endsAt,
        calendars,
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
