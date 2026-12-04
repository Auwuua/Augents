import { formatLocalStamp, parseZonedToUtc } from '../timezone.js';
import type { ATLCurrentState, ATLLatestActivity } from './atl.js';
import type { ObservationEvent, ObservationPhase } from './event.js';
import { defaultObservationTiming, type ObservationTiming } from './preferences.js';

export const MINUTE = 60_000;
const iso = (time: number) => new Date(time).toISOString();

export interface LiveScheduleState {
  phase?: ObservationPhase | 'quiet';
  nextAt?: number;
  sleepNight?: string;
  sleepObservedAt?: string;
  morningComplete?: string;
  graceActivityEndedAt?: number;
}
export interface LiveScheduleSettings extends Partial<ObservationTiming> {
  timezone: string;
  sleepTypeIds: readonly string[];
}
export interface ObservationCheck {
  at: string;
  phase: ObservationPhase;
  status: ATLCurrentState['status'];
  outcome: string;
  nextAt: string | null;
}
type Readers = {
  current(): Promise<ATLCurrentState>;
  latest(): Promise<ATLLatestActivity>;
  latestSleep(): Promise<ATLLatestActivity>;
};
type Admission =
  | 'wake_enqueued'
  | 'duplicate_opportunity'
  | 'wake_pending_host'
  | 'wake_rejected_stale'
  | { retryAt: number; reason: 'wake_deferred_quota_reset' | 'wake_deferred_quota_unknown' };
type Sample = ATLCurrentState | ATLLatestActivity;

function fresh(sample: Sample, now: number) {
  const age = now - Date.parse(sample.observedAt ?? '');
  return sample.availability === 'available' && age >= 0 && age <= MINUTE;
}

function dayAt(now: number, zone: string) {
  return formatLocalStamp(new Date(now), zone).slice(0, 10);
}
function relativeDay(date: string, delta: number) {
  return iso(Date.parse(date + 'T00:00:00Z') + delta * 1440 * MINUTE).slice(0, 10);
}
function local(date: string, stamp: string, zone: string) {
  return parseZonedToUtc(date + 'T' + stamp + ':00', zone).getTime();
}

export function liveWindow(
  now: number,
  zone: string,
  state: LiveScheduleState,
  {
    morningStart = defaultObservationTiming.morningStart,
    bedtimeStart = defaultObservationTiming.bedtimeStart,
  }: Partial<Pick<ObservationTiming, 'morningStart' | 'bedtimeStart'>> = {},
) {
  const day = dayAt(now, zone);
  const tomorrow = relativeDay(day, 1);
  const morning = local(day, morningStart, zone);
  const bedtime = local(day, bedtimeStart, zone);
  const midnight = local(day, '00:00', zone);
  const tomorrowMorning = local(tomorrow, morningStart, zone);
  const tomorrowMidnight = local(tomorrow, '00:00', zone);
  const nextDay = state.sleepNight === tomorrow ? tomorrowMorning : local(tomorrow, bedtimeStart, zone);
  const rest = {
    day,
    tomorrow,
    midnight,
    morning,
    bedtime,
    nextDay,
    tomorrowMidnight,
    tomorrowMorning,
    nightStart: local(relativeDay(day, -1), '12:00', zone),
  };
  if (now < morning) {
    if (state.sleepNight === day || now < bedtime) {
      return { ...rest, phase: 'quiet' as const, boundary: state.sleepNight === day ? morning : bedtime };
    }
    return { ...rest, phase: 'bedtime' as const, boundary: morning };
  }
  if (state.sleepNight === tomorrow) return { ...rest, phase: 'quiet' as const, boundary: tomorrowMorning };
  return {
    ...rest,
    phase: state.morningComplete === day ? ('day' as const) : ('morning' as const),
    boundary: tomorrowMidnight,
  };
}

export function observationOpportunity(phase: ObservationPhase, date: string, due: number) {
  return phase === 'morning' ? 'morning-' + date : phase + '-' + due;
}

export async function checkObservations(
  settings: LiveScheduleSettings,
  state: LiveScheduleState,
  readers: Readers,
  admit: (event: ObservationEvent) => Promise<Admission>,
  clock = Date.now,
): Promise<ObservationCheck | undefined> {
  const zone = settings.timezone;
  const now = clock();
  const timing = { ...defaultObservationTiming, ...settings };
  const window = liveWindow(now, zone, state, timing);
  if (window.phase === 'quiet') {
    state.graceActivityEndedAt = undefined;
    state.phase = 'quiet';
    state.nextAt = window.boundary;
    return;
  }
  const phase = window.phase;
  const due = state.phase === phase ? (state.nextAt ?? now) : now;
  if (now < due) return;
  state.phase = phase;
  state.graceActivityEndedAt = undefined;
  const current = await readers.current();
  const sleep = current.timers.filter((timer) => settings.sleepTypeIds.includes(timer.category.id));
  const needsLatest =
    fresh(current, clock()) &&
    ((phase === 'day' && current.status === 'idle') || (phase === 'morning' && !sleep.length));
  const latest = needsLatest ? await (phase === 'morning' ? readers.latestSleep() : readers.latest()) : undefined;
  const after = clock();
  const interval =
    (phase === 'day'
      ? timing.dayIntervalMinutes
      : phase === 'morning'
        ? timing.morningIntervalMinutes
        : timing.bedtimeIntervalMinutes) * MINUTE;
  let next = after + interval;
  let outcome = 'atl_current_unknown';
  let reason: ObservationEvent['reason'] | undefined;
  let endedAt: string | undefined;

  const failures = [current, ...(latest ? [latest] : [])].flatMap((sample) =>
    sample.availability === 'stale' ? [sample.refreshFailure] : sample.availability === 'unavailable' ? [sample] : [],
  );
  if (
    failures.some(
      (failure) => failure.reason === 'missing_token' || failure.httpStatus === 401 || failure.httpStatus === 403,
    )
  ) {
    state.nextAt = now;
    return { at: iso(after), phase, status: current.status, outcome: 'atl_authorization_paused', nextAt: null };
  }
  if (fresh(current, after)) {
    if (sleep.some((timer) => timer.status === 'running')) {
      outcome = 'sleep_running';
      if (phase !== 'morning') {
        state.sleepNight = phase === 'day' ? window.tomorrow : window.day;
        state.sleepObservedAt = current.observedAt!;
        state.phase = 'quiet';
        outcome = 'sleep_confirmed_quiet';
        next = phase === 'day' ? window.tomorrowMorning : window.morning;
      }
    } else if (phase === 'bedtime') {
      reason = 'bedtime_sleep_timer_missing';
    } else if (phase === 'morning' && sleep.length) {
      outcome = 'sleep_paused';
    } else if (phase === 'day' && current.status !== 'idle') {
      outcome = 'atl_' + current.status;
    } else if (!latest || !fresh(latest, after)) {
      outcome = 'atl_history_unknown';
    } else if (latest.status !== 'found') {
      outcome = 'atl_history_empty';
    } else {
      const ended = Date.parse(latest.activity.endedAt);
      endedAt = latest.activity.endedAt;
      if (ended > after) outcome = 'atl_history_uncertain';
      else if (phase === 'morning') {
        outcome = 'no_night_sleep_end';
        if (
          settings.sleepTypeIds.includes(latest.activity.category.id) &&
          ended >= window.midnight &&
          Date.parse(latest.activity.startedAt) >= window.nightStart
        )
          reason = 'morning_sleep_interval_ended';
      } else {
        const graceEnd = ended + timing.graceMinutes * MINUTE;
        if (after < graceEnd || (after === graceEnd && timing.graceRecheckDelayMinutes > 0)) {
          outcome = 'activity_grace_period';
          next = graceEnd + timing.graceRecheckDelayMinutes * MINUTE;
          state.graceActivityEndedAt = ended;
        } else reason = 'activity_grace_elapsed';
      }
    }
  }

  const retryAt = Math.max(0, ...failures.map((failure) => Date.parse(failure.retryAfter ?? '') || 0));
  next = Math.max(next, retryAt);
  if (reason && liveWindow(after, zone, state, timing).phase === phase) {
    const observedAt = current.observedAt!;
    const expiresAt = Math.min(Date.parse(observedAt) + 3 * MINUTE, window.boundary);
    if (expiresAt - after < 80_000) outcome = 'wake_rejected_stale';
    else {
      const slot =
        phase === 'bedtime' && after - due > 3 * MINUTE
          ? window.bedtime + Math.floor((after - window.bedtime) / interval) * interval
          : due;
      const result = await admit({
        phase,
        opportunityId: observationOpportunity(phase, window.day, slot),
        reason,
        source: current.source,
        status: current.status,
        observedAt,
        ...(phase !== 'bedtime' && endedAt && { endedAt }),
        expiresAt: iso(expiresAt),
      });
      if (typeof result === 'object') {
        next = Math.max(retryAt, result.retryAt);
        outcome = result.reason;
      } else {
        outcome = result;
        if (result === 'wake_pending_host') {
          // Keep the original scheduled opportunity ID while admission is unresolved.
          state.nextAt = due;
          return { at: iso(after), phase, status: current.status, outcome, nextAt: iso(after + MINUTE) };
        }
        if (phase === 'morning' && (result === 'wake_enqueued' || result === 'duplicate_opportunity')) {
          state.morningComplete = window.day;
          state.phase = 'day';
          next = after + timing.dayIntervalMinutes * MINUTE;
        }
      }
    }
  }
  if (state.phase !== 'quiet' && next >= window.boundary) next = phase === 'bedtime' ? window.morning : window.nextDay;
  state.nextAt = next;
  return { at: iso(after), phase, status: current.status, outcome, nextAt: iso(next) };
}
