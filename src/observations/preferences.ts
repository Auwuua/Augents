import fs from 'node:fs';
import path from 'node:path';

export const routinePrompt =
  "This is a routine wake from the Observations module. Use this time as you see fit, guided by your persona, interests, responsibilities, and the available context. You may explore something, work on a task, contact the user, or simply remain silent. See nextCheckAt for the next routine check.";

export interface RoutineWindow {
  windowStart: string;
  windowEnd: string;
  intervalMinutes: number;
}
export function parseRoutineWindow(value: unknown): RoutineWindow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid periodic routine window');
  const { windowStart, windowEnd, intervalMinutes = 30 } = value as Partial<RoutineWindow>;
  if (
    !localTime(windowStart) ||
    !localTime(windowEnd) ||
    windowStart === windowEnd ||
    !Number.isInteger(intervalMinutes) ||
    intervalMinutes < 15 ||
    intervalMinutes > 90
  )
    throw new Error('Invalid periodic routine window');
  return { windowStart, windowEnd, intervalMinutes };
}
export const observationEventTypes = {
  morning: 'morningGreeting',
  day: 'routineAwaken',
  bedtime: 'bedtimeCheckIn',
} as const;

type ObservationEventType = (typeof observationEventTypes)[keyof typeof observationEventTypes];
const promptKeys: ReadonlySet<string> = new Set(Object.values(observationEventTypes));

export interface ObservationTiming {
  morningStart: string;
  dayEnd: string;
  bedtimeStart: string;
  dayIntervalMinutes: number;
  morningIntervalMinutes: number;
  bedtimeIntervalMinutes: number;
}

export interface ObservationPreferences extends ObservationTiming {
  routineWindows?: Record<string, RoutineWindow>;
  prompts?: Partial<Record<ObservationEventType, string>>;
}

export interface ObservationSettings extends ObservationPreferences {
  timezone: string;
}

export const defaultObservationTimezone = 'America/Los_Angeles';

export const defaultObservationTiming: Readonly<ObservationTiming> = {
  morningStart: '07:30',
  dayEnd: '00:00',
  bedtimeStart: '00:15',
  dayIntervalMinutes: 30,
  morningIntervalMinutes: 15,
  bedtimeIntervalMinutes: 15,
};

function localTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$/.test(value);
}

function minutesSinceMorning(time: string, morningStart: string): number {
  const minutes = (stamp: string) => Number(stamp.slice(0, 2)) * 60 + Number(stamp.slice(3));
  return (minutes(time) - minutes(morningStart) + 1440) % 1440;
}

function parsePreferences(raw: string, fallback: ObservationTiming): ObservationSettings {
  const {
    morningStart = fallback.morningStart,
    dayEnd = fallback.dayEnd,
    bedtimeStart = fallback.bedtimeStart,
    dayIntervalMinutes = fallback.dayIntervalMinutes,
    morningIntervalMinutes = fallback.morningIntervalMinutes,
    bedtimeIntervalMinutes = fallback.bedtimeIntervalMinutes,
    prompts: rawPrompts,
    routineWindows,
    timezone,
  } = JSON.parse(raw);
  // Preserve existing morning/bedtime settings without inheriting retired daytime contact wording.
  const prompts =
    rawPrompts && typeof rawPrompts === 'object' && !Array.isArray(rawPrompts)
      ? Object.fromEntries(Object.entries(rawPrompts).filter(([k]) => k !== 'daytimeCheckIn'))
      : rawPrompts;
  if (
    routineWindows !== undefined &&
    (!routineWindows || typeof routineWindows !== 'object' || Array.isArray(routineWindows))
  )
    throw new Error('Invalid routineWindows');
  const windows =
    routineWindows && Object.fromEntries(Object.entries(routineWindows).map(([k, v]) => [k, parseRoutineWindow(v)]));
  if (
    !localTime(morningStart) ||
    !localTime(dayEnd) ||
    !localTime(bedtimeStart) ||
    dayEnd === morningStart ||
    !Number.isInteger(dayIntervalMinutes) ||
    dayIntervalMinutes < 15 ||
    dayIntervalMinutes > 90 ||
    minutesSinceMorning(dayEnd, morningStart) > minutesSinceMorning(bedtimeStart, morningStart) ||
    [dayIntervalMinutes, morningIntervalMinutes, bedtimeIntervalMinutes].some(
      (minutes) => !Number.isFinite(minutes) || minutes <= 0,
    ) ||
    (prompts !== undefined &&
      (!prompts ||
        typeof prompts !== 'object' ||
        Array.isArray(prompts) ||
        Object.entries(prompts).some(
          ([key, value]) => !promptKeys.has(key) || typeof value !== 'string' || !value.trim() || value.length > 2000,
        )))
  ) {
    throw new Error('Invalid Observations preferences');
  }
  return {
    morningStart,
    dayEnd,
    bedtimeStart,
    dayIntervalMinutes,
    morningIntervalMinutes,
    bedtimeIntervalMinutes,
    prompts,
    ...(windows && { routineWindows: windows }),
    timezone: observationTimezone(timezone),
  };
}

function watchSettings<T>(
  file: string | undefined,
  initial: T,
  parse: (raw: string) => T,
  onInvalid: (error: unknown) => void,
): () => T {
  let current = initial;
  let previous: string | undefined;
  let reported = false;
  return () => {
    if (!file) return current;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      if (raw === previous) return current;
      previous = raw;
      current = parse(raw);
      reported = false;
    } catch (error) {
      if (!reported) onInvalid(error);
      reported = true;
    }
    return current;
  };
}

export function readObservationPreferences(
  file: string | undefined,
  defaults: Partial<ObservationTiming>,
  onInvalid: () => void,
): () => ObservationSettings {
  const fallback = { ...defaultObservationTiming, ...defaults };
  return watchSettings(
    file,
    { ...fallback, timezone: defaultObservationTimezone },
    (raw) => parsePreferences(raw, fallback),
    onInvalid,
  );
}

function observationTimezone(value: unknown): string {
  const timezone = typeof value === 'string' ? value.trim() : '';
  if (!timezone || /^[+-]/.test(timezone)) return defaultObservationTimezone;
  try {
    Intl.DateTimeFormat('en', { timeZone: timezone });
    return timezone;
  } catch (error) {
    if (error instanceof RangeError) return defaultObservationTimezone;
    throw error;
  }
}

export const observationsSettingsName = 'observations-settings.json';
const legacySettingsName = 'observation-settings.json';

export function loadObservationSettings(
  deployment: string,
  options: { preferencesFile?: string; legacyTimezone?: unknown } = {},
  onInvalid: (error: unknown) => void = () => {},
): () => ObservationSettings {
  const referenced = path.resolve(deployment, options.preferencesFile ?? legacySettingsName);
  const directory = path.dirname(referenced);
  const file = path.join(directory, observationsSettingsName);
  const legacy = referenced === file ? path.join(directory, legacySettingsName) : referenced;
  const fallback = {
    ...defaultObservationTiming,
  };
  const parse = (raw: string) => parsePreferences(raw, fallback);

  if (!fs.existsSync(file)) {
    if (!fs.existsSync(legacy)) throw new Error('Missing Observations settings file: ' + file);
    const old = JSON.parse(fs.readFileSync(legacy, 'utf8'));
    const migrated =
      JSON.stringify(
        {
          ...old,
          timezone: observationTimezone(old.timezone === undefined ? options.legacyTimezone : old.timezone),
        },
        null,
        2,
      ) + '\n';
    parse(migrated);
    fs.writeFileSync(file, migrated, { flag: 'wx', mode: 0o600 });
  }
  return watchSettings(file, parse(fs.readFileSync(file, 'utf8')), parse, onInvalid);
}
