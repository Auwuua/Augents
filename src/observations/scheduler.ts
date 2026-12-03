import { CronDate } from 'cron-parser';

import { formatLocalStamp, isValidTimezone } from '../timezone.js';
import type { ATLCurrentState, ATLLatestActivity, createATLProvider } from './atl.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DEFAULT_MORNING = '07:30';
const BEDTIME = '00:15';

export interface ATLScheduleConfig {
  timezone: string;
  sleepTypeIds: string[];
  workTypeIds?: string[];
  assistantAugentId?: string;
  regularMinutes?: number;
  workGraceMinutes?: number;
  recheckMinutes?: number;
  maxObservationAgeMinutes?: number;
  busy?: Array<{ start: string; end: string }>;
  bedtimeRecheckAt?: string;
  morningOverride?: { date: string; time: string };
}

type Provider = Pick<ReturnType<typeof createATLProvider>, 'getATLCurrentState' | 'getATLLatestActivity'>;
type Check = 'regular' | 'bedtime' | 'morning';
type Observation = ATLCurrentState | ATLLatestActivity;
type Evidence = {
  source: Observation['source'];
  status: Observation['status'];
  availability: Observation['availability'];
  observedAt: string | null;
  eventAt: string | null;
  categoryId?: string;
  failure?: string;
};
type Wake = {
  kind: 'simulated';
  targetAugentId: string;
  opportunityId: string;
  reason: 'bedtime_sleep_timer_missing' | 'morning_sleep_interval_ended';
  evidence: Evidence[];
  uncertainty: string[];
};

export interface ATLScheduleDecision {
  evaluatedAt: string;
  outcome: 'skip' | 'defer' | 'wake';
  nextQueryAt: string | null;
  checks: Partial<Record<Check | 'scheduler', string>>;
  evidence: Evidence[];
  wake?: Wake;
}

export function scheduleInstant(value: string): number {
  const timestamp = typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp)) throw new TypeError('Schedule timestamps must include a UTC offset.');
  return timestamp;
}

const iso = (ms: number) => new Date(ms).toISOString();

function shiftDay(day: string, delta: number): string {
  return iso(Date.parse(`${day}T00:00Z`) + delta * DAY).slice(0, 10);
}

function failureOf(sample: Observation) {
  if (sample.availability === 'stale') return sample.refreshFailure;
  if (sample.availability === 'unavailable') return sample;
  return undefined;
}

function summarize(sample: Observation): Evidence {
  const selected =
    'activity' in sample
      ? sample.activity && { at: sample.activity.endedAt, category: sample.activity.category.id }
      : sample.timers.reduce<{ at: string | null; category: string } | null>((latest, timer) => {
          if (latest?.at && (!timer.eventAt || latest.at >= timer.eventAt)) return latest;
          return { at: timer.eventAt, category: timer.category.id };
        }, null);
  return {
    source: sample.source,
    status: sample.status,
    availability: sample.availability,
    observedAt: sample.observedAt,
    eventAt: selected?.at ?? null,
    ...(selected && { categoryId: selected.category }),
    ...(sample.availability !== 'available' && { failure: sample.reason }),
  };
}

function readConfig(config: ATLScheduleConfig) {
  function minutes(value: number | undefined, fallback: number, min: number) {
    const amount = value === undefined ? fallback : value;
    if (!Number.isFinite(amount) || amount < min) throw new TypeError('Invalid schedule minute setting.');
    return amount * MINUTE;
  }
  const zone = config.timezone;
  if (typeof zone !== 'string' || !isValidTimezone(zone)) throw new TypeError('A valid schedule timezone is required.');

  const validIds = (ids: string[]) => Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id.trim());
  const work = config.workTypeIds ?? [];
  if (!validIds(config.sleepTypeIds) || !config.sleepTypeIds.length || !validIds(work)) {
    throw new TypeError('Configure ATL sleep and work by category ID. At least one sleep category is required.');
  }
  const override = config.morningOverride;
  if (
    override &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(override.date) ||
      shiftDay(override.date, 0) !== override.date ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(override.time))
  )
    throw new TypeError('The morning override requires a local date and time.');

  const busy = (config.busy ?? [])
    .map(({ start, end }) => {
      const range = { start: scheduleInstant(start), end: scheduleInstant(end) };
      if (range.end <= range.start) throw new TypeError('A busy interval must end after it starts.');
      return range;
    })
    .sort((a, b) => a.start - b.start);
  return {
    zone,
    sleep: new Set(config.sleepTypeIds),
    work: new Set(work),
    target: config.assistantAugentId ?? 'assistant',
    regularMs: minutes(config.regularMinutes, 30, 1),
    graceMs: minutes(config.workGraceMinutes, 30, 0),
    recheckMs: minutes(config.recheckMinutes, 15, 1),
    maxAge: minutes(config.maxObservationAgeMinutes, 1, 0),
    busy,
    bedtimeOverride: config.bedtimeRecheckAt === undefined ? undefined : scheduleInstant(config.bedtimeRecheckAt),
    morningTime: (day: string) => (override?.date === day ? override.time : DEFAULT_MORNING),
  };
}

export function createATLScheduler(config: ATLScheduleConfig, provider: Provider, now = Date.now) {
  const settings = readConfig(config);
  const atLocal = (day: string, time: string) => new CronDate(`${day}T${time}:00`, settings.zone).getTime();

  function makeDay(date: string) {
    const defaultMorning = atLocal(date, DEFAULT_MORNING);
    const morningStart = atLocal(date, settings.morningTime(date));
    const tomorrow = shiftDay(date, 1);
    const noon = atLocal(date, '12:00');
    return {
      date,
      nightStart: atLocal(shiftDay(date, -1), '12:00'),
      latestNightStart: Math.min(defaultMorning, morningStart),
      midnight: atLocal(date, '00:00'),
      morningStart,
      morningEnds: Math.min(atLocal(tomorrow, '00:00'), Math.max(noon, morningStart + settings.recheckMs)),
      nextDayFirst: Math.min(atLocal(tomorrow, BEDTIME), atLocal(tomorrow, settings.morningTime(tomorrow))),
      due: { bedtime: atLocal(date, BEDTIME), morning: morningStart } as Record<'bedtime' | 'morning', number>,
    };
  }

  let scheduleDay: ReturnType<typeof makeDay> | undefined;
  let regularAt = now();
  let bedtimeOverride = settings.bedtimeOverride;
  let calendarClearedAt = -Infinity;
  let retryAt = -Infinity;
  let authPaused = false;
  let queue: Promise<unknown> = Promise.resolve();

  async function evaluate(): Promise<ATLScheduleDecision> {
    const time = now();
    const date = formatLocalStamp(new Date(time), settings.zone).slice(0, 10);
    if (scheduleDay?.date !== date) scheduleDay = makeDay(date);
    const day = scheduleDay;
    const due = day.due;
    if (time >= day.morningStart) due.bedtime = Infinity;
    if (time >= day.morningEnds) due.morning = Infinity;

    const checks: ATLScheduleDecision['checks'] = {};
    const evidence: Evidence[] = [];
    let outcome: ATLScheduleDecision['outcome'] = 'skip';
    let wake: Wake | undefined;

    function result(): ATLScheduleDecision {
      const next = Math.max(retryAt, Math.min(regularAt, due.bedtime, due.morning, day.nextDayFirst));
      return {
        evaluatedAt: iso(time),
        outcome,
        nextQueryAt: authPaused ? null : iso(next),
        checks,
        evidence,
        ...(wake && { wake }),
      };
    }

    if (authPaused) {
      checks.scheduler = 'atl_authorization_paused';
      return result();
    }
    if (time < retryAt) {
      checks.scheduler = 'atl_retry_after';
      outcome = 'defer';
      return result();
    }

    const regular = regularAt <= time;
    const bedtime = due.bedtime <= time;
    const morning = due.morning <= time;
    if (!regular && !bedtime && !morning) {
      checks.scheduler = 'not_due';
      return result();
    }

    function moveBedtime(at: number) {
      due.bedtime = at < day.morningStart ? at : Infinity;
    }
    function moveMorning(at: number) {
      due.morning = at < day.morningEnds ? at : Infinity;
    }
    let busyUntil = time;
    for (const range of settings.busy) {
      if (range.start > busyUntil) break;
      if (range.end <= time) calendarClearedAt = Math.max(calendarClearedAt, range.end);
      busyUntil = Math.max(busyUntil, range.end);
    }
    if (busyUntil > time) {
      if (regular) {
        checks.regular = 'calendar_busy';
        regularAt = busyUntil;
      }
      if (bedtime) {
        checks.bedtime = 'calendar_busy';
        moveBedtime(busyUntil);
      }
      if (morning) {
        checks.morning = 'calendar_busy';
        moveMorning(busyUntil);
      }
      calendarClearedAt = busyUntil;
      outcome = 'defer';
      return result();
    }

    function observationIsFresh(sample: Observation): boolean {
      const item = summarize(sample);
      evidence.push(item);
      const failure = failureOf(sample);
      if (failure?.httpStatus === 401 || failure?.httpStatus === 403 || failure?.reason === 'missing_token') {
        authPaused = true;
      }
      if (failure?.retryAfter) retryAt = Math.max(retryAt, Date.parse(failure.retryAfter));
      if (sample.availability !== 'available') return false;
      const observedAt = Date.parse(sample.observedAt);
      const age = now() - observedAt;
      if (!(age >= 0 && age <= settings.maxAge)) item.failure = 'observation_expired';
      else if (observedAt < calendarClearedAt) item.failure = 'observation_predates_calendar_end';
      return item.failure === undefined;
    }

    const current = await provider.getATLCurrentState();
    const currentFresh = observationIsFresh(current);
    const activeSleep = current.timers.some(
      (timer) => timer.status === 'running' && settings.sleep.has(timer.category.id),
    );
    const pausedSleep = current.timers.some(
      (timer) => timer.status === 'paused' && settings.sleep.has(timer.category.id),
    );
    const latest =
      currentFresh && current.status === 'idle' && (regular || morning)
        ? await provider.getATLLatestActivity()
        : undefined;
    const latestFresh = latest && observationIsFresh(latest);

    function defer(check: Check, reason: string) {
      checks[check] = reason;
      outcome = 'defer';
    }

    if (regular) {
      regularAt = now() + settings.regularMs;
      if (!currentFresh) defer('regular', 'atl_current_unknown');
      else if (current.status !== 'idle') checks.regular = `atl_${current.status}`;
      else if (!latestFresh || !latest) defer('regular', 'atl_history_unknown');
      else if (
        latest.status === 'found' &&
        settings.work.has(latest.activity.category.id) &&
        Date.parse(latest.activity.endedAt) + settings.graceMs > now()
      ) {
        regularAt = Date.parse(latest.activity.endedAt) + settings.graceMs;
        defer('regular', 'work_grace_period');
      } else checks.regular = 'idle_observe';
    }

    function simulate(reason: Wake['reason'], opportunityId: string, uncertainty: string) {
      wake = {
        kind: 'simulated',
        targetAugentId: settings.target,
        opportunityId,
        reason,
        evidence,
        uncertainty: ['atl_device_sync_unverified', uncertainty],
      };
      outcome = 'wake';
    }

    if (bedtime) {
      const opportunity = due.bedtime;
      moveBedtime(now() + settings.recheckMs);
      if (!currentFresh) defer('bedtime', 'atl_current_unknown');
      else if (activeSleep) {
        checks.bedtime = 'sleep_running';
        due.bedtime = Infinity;
      } else if (pausedSleep) defer('bedtime', 'sleep_paused');
      else if (!authPaused) {
        checks.bedtime = 'sleep_timer_missing';
        if (bedtimeOverride && bedtimeOverride > now() && bedtimeOverride < day.morningStart) {
          moveBedtime(bedtimeOverride);
          bedtimeOverride = undefined;
        }
        simulate('bedtime_sleep_timer_missing', `bedtime/${date}/${iso(opportunity)}`, 'sleep_may_be_unlogged');
      }
    } else if (currentFresh && activeSleep && time < day.morningStart) {
      // A regular check can confirm sleep between two bedtime checks.
      due.bedtime = Infinity;
    }

    if (morning) {
      moveMorning(now() + settings.recheckMs);
      if (!currentFresh) defer('morning', 'atl_current_unknown');
      else if (activeSleep || pausedSleep) defer('morning', activeSleep ? 'sleep_running' : 'sleep_paused');
      else if (current.status !== 'idle') checks.morning = 'activity_already_present';
      else if (!latestFresh || !latest) defer('morning', 'atl_history_unknown');
      else if (
        latest.status === 'found' &&
        settings.sleep.has(latest.activity.category.id) &&
        Date.parse(latest.activity.startedAt) >= day.nightStart &&
        Date.parse(latest.activity.startedAt) < day.latestNightStart &&
        Date.parse(latest.activity.endedAt) >= day.midnight &&
        Date.parse(latest.activity.endedAt) <= now()
      ) {
        checks.morning = 'night_sleep_ended';
        due.morning = Infinity;
        simulate('morning_sleep_interval_ended', `morning/${date}`, 'sleep_end_is_wake_proxy');
      } else defer('morning', 'no_night_sleep_end');
    }

    return result();
  }

  return {
    tick(): Promise<ATLScheduleDecision> {
      const result = queue.then(evaluate);
      queue = result.catch(() => undefined);
      return result;
    },
  };
}
