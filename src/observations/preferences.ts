import fs from 'node:fs';

export interface ObservationTiming {
  morningStart: string;
  dayEnd: string;
  bedtimeStart: string;
  dayIntervalMinutes: number;
  morningIntervalMinutes: number;
  bedtimeIntervalMinutes: number;
  graceMinutes: number;
  graceRecheckDelayMinutes: number;
}

export interface ObservationPreferences extends ObservationTiming {
  prompts?: Partial<Record<'morning' | 'day' | 'bedtime', string>>;
}

export const defaultObservationTiming: Readonly<ObservationTiming> = {
  morningStart: '07:30',
  dayEnd: '00:00',
  bedtimeStart: '00:15',
  dayIntervalMinutes: 30,
  morningIntervalMinutes: 15,
  bedtimeIntervalMinutes: 15,
  graceMinutes: 30,
  graceRecheckDelayMinutes: 1,
};

function localTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$/.test(value);
}

function minutesSinceMorning(time: string, morningStart: string): number {
  const minutes = (stamp: string) => Number(stamp.slice(0, 2)) * 60 + Number(stamp.slice(3));
  return (minutes(time) - minutes(morningStart) + 1440) % 1440;
}

export function readObservationPreferences(
  file: string | undefined,
  defaults: Partial<ObservationTiming>,
  onInvalid: () => void,
): () => ObservationPreferences {
  const fallback = { ...defaultObservationTiming, ...defaults };
  let current: ObservationPreferences = fallback;
  let previous: string | undefined;
  let reported = false;
  return () => {
    if (!file) return current;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      if (raw === previous) return current;
      previous = raw;
      const {
        morningStart = fallback.morningStart,
        dayEnd = fallback.dayEnd,
        bedtimeStart = fallback.bedtimeStart,
        dayIntervalMinutes = fallback.dayIntervalMinutes,
        morningIntervalMinutes = fallback.morningIntervalMinutes,
        bedtimeIntervalMinutes = fallback.bedtimeIntervalMinutes,
        graceMinutes = fallback.graceMinutes,
        graceRecheckDelayMinutes = fallback.graceRecheckDelayMinutes,
        prompts,
      } = JSON.parse(raw);
      if (
        !localTime(morningStart) ||
        !localTime(dayEnd) ||
        !localTime(bedtimeStart) ||
        dayEnd === morningStart ||
        minutesSinceMorning(dayEnd, morningStart) > minutesSinceMorning(bedtimeStart, morningStart) ||
        [dayIntervalMinutes, morningIntervalMinutes, bedtimeIntervalMinutes].some(
          (minutes) => !Number.isFinite(minutes) || minutes <= 0,
        ) ||
        !Number.isFinite(graceMinutes) ||
        graceMinutes < 0 ||
        !Number.isFinite(graceRecheckDelayMinutes) ||
        graceRecheckDelayMinutes < 0 ||
        (prompts !== undefined &&
          (!prompts ||
            typeof prompts !== 'object' ||
            Array.isArray(prompts) ||
            Object.entries(prompts).some(
              ([phase, value]) =>
                (phase !== 'day' && phase !== 'morning' && phase !== 'bedtime') ||
                typeof value !== 'string' ||
                !value.trim() ||
                value.length > 2000,
            )))
      ) {
        throw new Error('Invalid Observations preferences');
      }
      current = {
        morningStart,
        dayEnd,
        bedtimeStart,
        dayIntervalMinutes,
        morningIntervalMinutes,
        bedtimeIntervalMinutes,
        graceMinutes,
        graceRecheckDelayMinutes,
        prompts,
      };
      reported = false;
    } catch {
      if (!reported) onInvalid();
      reported = true;
    }
    return current;
  };
}
