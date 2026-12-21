import { formatLocalStamp, localClockMillis as local } from '../timezone.js';
import type { ATLCurrentState, ATLLatestActivity } from './atl.js';
import { isIdleOrPaused, observationActivityType, type ObservationEvent, type ObservationPhase } from './event.js';
import { defaultObservationTiming, type ObservationTiming, type RoutineWindow } from './preferences.js';

export const MINUTE = 60_000;
const iso = (time: number) => new Date(time).toISOString();

export interface LiveScheduleState {
  phase?: ObservationPhase | 'quiet';
  nextAt?: number;
  sleepNight?: string;
  sleepObservedAt?: string;
  bedtimeConfirmed?: boolean;
  morningComplete?: string;
  routinePlan?: string;
}
export interface LiveScheduleSettings extends Partial<ObservationTiming> {
  timezone: string;
  sleepTypeIds: readonly string[];
}
export interface ObservationCheck {
  at: string;
  phase: ObservationPhase;
  status: ATLCurrentState['status'] | 'not_sampled';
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

type PhaseTimes = Partial<Pick<ObservationTiming, 'morningStart' | 'dayEnd' | 'bedtimeStart'>>;

export function observationCycle(
  now: number,
  zone: string,
  {
    morningStart = defaultObservationTiming.morningStart,
    dayEnd = defaultObservationTiming.dayEnd,
    bedtimeStart = defaultObservationTiming.bedtimeStart,
  }: PhaseTimes = {},
) {
  const today = dayAt(now, zone);
  const morningToday = local(today, morningStart, zone);
  const day = now >= morningToday ? today : relativeDay(today, -1);
  const night = relativeDay(day, 1);
  const morning = day === today ? morningToday : local(day, morningStart, zone);
  const nextMorning = night === today ? morningToday : local(night, morningStart, zone);
  const cutoff = local(dayEnd < morningStart ? night : day, dayEnd, zone);
  const dayEndAt = Math.min(nextMorning, Math.max(morning, cutoff));
  const bedtime = local(bedtimeStart < morningStart ? night : day, bedtimeStart, zone);
  return {
    day,
    night,
    midnight: local(day, '00:00', zone),
    dayEnd: dayEndAt,
    bedtime: Math.min(nextMorning, Math.max(dayEndAt, bedtime)),
    nextMorning,
    nightStart: local(relativeDay(day, -1), '12:00', zone),
  };
}

export function observationWindow(
  now: number,
  cycle: ReturnType<typeof observationCycle>,
  morningComplete: boolean,
  sleepConfirmed: boolean,
) {
  if (now < cycle.dayEnd) {
    return { ...cycle, phase: morningComplete ? ('day' as const) : ('morning' as const), boundary: cycle.dayEnd };
  }
  if (sleepConfirmed || now < cycle.bedtime) {
    return { ...cycle, phase: 'quiet' as const, boundary: sleepConfirmed ? cycle.nextMorning : cycle.bedtime };
  }
  return { ...cycle, phase: 'bedtime' as const, boundary: cycle.nextMorning };
}

export function liveWindow(now: number, zone: string, state: LiveScheduleState, timing: PhaseTimes = {}) {
  const cycle = observationCycle(now, zone, timing);
  const observedAt = Date.parse(state.sleepObservedAt ?? '');
  // Older checkpoints had no bedtime flag and could refer to a nap the day before.
  const confirmed =
    state.sleepNight === cycle.night &&
    (state.bedtimeConfirmed || (Number.isFinite(observedAt) && dayAt(observedAt, zone) === cycle.night));
  return observationWindow(now, cycle, state.morningComplete === cycle.day, confirmed);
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
    state.phase = 'quiet';
    state.nextAt = window.boundary;
    return;
  }
  const phase = window.phase;
  const due = state.phase === phase ? (state.nextAt ?? now) : now;
  if (now < due) return;
  state.phase = phase;
  const current = await readers.current();
  const sleep =
    phase === 'day' ? [] : current.timers.filter((timer) => settings.sleepTypeIds.includes(timer.category.id));
  const needsLatest =
    fresh(current, clock()) &&
    ((phase === 'day' && isIdleOrPaused(current.status)) || (phase === 'morning' && !sleep.length));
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
  let lastActivityType: ObservationEvent['lastActivityType'];

  let activeTimers: ObservationEvent['activeTimers'];
  // Daytime history is optional context. An unavailable history must neither invalidate
  // a fresh current-state result nor pause the service as if current auth had failed.
  const failures = [current, ...(phase !== 'day' && latest ? [latest] : [])].flatMap((sample) =>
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
    if (phase === 'day') {
      if (isIdleOrPaused(current.status)) {
        reason = 'routine_awaken';
        if (
          latest?.status === 'found' &&
          fresh(latest, after) &&
          Date.parse(latest.activity.endedAt) <= Date.parse(current.observedAt!)
        ) {
          endedAt = latest.activity.endedAt;
          lastActivityType = observationActivityType(latest.activity.category.name);
        }
      } else if (current.status === 'running') {
        const running = current.timers.filter((t) => t.status === 'running');
        const timers = running.map((t) => {
          const activityType = observationActivityType(t.category.name);
          const start = Date.parse(t.eventAt ?? '');
          if (
            !activityType?.startsWith('Focus-') ||
            t.eventKind !== 'segment_started' ||
            !Number.isFinite(start) ||
            start > Date.parse(current.observedAt!)
          )
            return;
          return {
            activityType,
            startedAt: t.eventAt!,
            elapsedMinutes: Math.floor((Date.parse(current.observedAt!) - start) / MINUTE),
          };
        });
        // Any non-focus or unverifiable running timer suppresses this opportunity.
        if (!timers.length || timers.some((t) => !t)) outcome = 'atl_running';
        else if (timers.some((t) => t!.elapsedMinutes < 60)) outcome = 'focus_under_threshold';
        else {
          activeTimers = timers.filter((t) => t !== undefined);
          reason = 'routine_awaken';
        }
      }
    } else if (sleep.some((timer) => timer.status === 'running')) {
      outcome = 'sleep_running';
      if (phase === 'bedtime' && after < window.nextMorning) {
        state.sleepNight = window.night;
        state.sleepObservedAt = current.observedAt!;
        state.bedtimeConfirmed = true;
        state.phase = 'quiet';
        outcome = 'sleep_confirmed_quiet';
        next = window.nextMorning;
      }
    } else if (phase === 'bedtime') {
      reason = 'bedtime_sleep_timer_missing';
    } else if (phase === 'morning' && sleep.length) {
      outcome = 'sleep_paused';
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
        ...(lastActivityType && { lastActivityType }),
        ...(activeTimers && { activeTimers }),
        ...(phase === 'day' && { nextCheckAt: iso(next < window.boundary ? next : window.bedtime) }),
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
          next = clock() + timing.dayIntervalMinutes * MINUTE;
        }
      }
    }
  }
  if (state.phase !== 'quiet' && next >= window.boundary)
    next = phase === 'bedtime' ? window.nextMorning : window.bedtime;
  state.nextAt = next;
  return { at: iso(after), phase, status: current.status, outcome, nextAt: iso(next) };
}

// A fixed-window route has no ATL reader by construction. The Host passes a separate
// state/store and target per rule; both policies hand off through the same admit callback.
export async function checkPeriodicRoutine(
  zone: string,
  rule: RoutineWindow,
  state: LiveScheduleState,
  admit: (event: ObservationEvent) => Promise<Admission>,
  clock = Date.now,
): Promise<ObservationCheck | undefined> {
  const now = clock();
  const plan = JSON.stringify([zone, rule.windowStart, rule.windowEnd, rule.intervalMinutes]);
  if (state.routinePlan !== plan) {
    state.routinePlan = plan;
    state.nextAt = undefined;
  }
  if ((state.nextAt ?? 0) > now) return;
  const today = dayAt(now, zone);
  const overnight = rule.windowEnd < rule.windowStart;
  const date = overnight && now < local(today, rule.windowEnd, zone) ? relativeDay(today, -1) : today;
  const start = local(date, rule.windowStart, zone);
  const end = local(overnight ? relativeDay(date, 1) : date, rule.windowEnd, zone);
  const nextStart = local(relativeDay(date, 1), rule.windowStart, zone);
  state.phase = 'day';
  if (now < start || now >= end) {
    state.nextAt = now < start ? start : nextStart;
    return;
  }
  const step = rule.intervalMinutes * MINUTE;
  const slot = start + Math.floor((now - start) / step) * step;
  const nextSlot = slot + step;
  let next = nextSlot < end ? nextSlot : nextStart;
  const expiry = Math.min(slot + 3 * MINUTE, end);
  if (expiry - now < 80_000) {
    state.nextAt = next;
    return;
  } // don't replay old slots after sleep/restart
  const result = await admit({
    phase: 'day',
    reason: 'routine_awaken',
    source: 'clock',
    status: 'not_sampled',
    observedAt: iso(slot),
    expiresAt: iso(expiry),
    nextCheckAt: iso(next),
    opportunityId: observationOpportunity('day', date, slot),
  });
  const outcome = typeof result === 'object' ? result.reason : result;
  // This schedule owns a cadence, not a backlog. Retry once quota/address is ready only
  // inside the current slot's freshness window; otherwise resume at the next eligible slot.
  if (typeof result === 'object') {
    if (result.retryAt + 80_000 <= expiry) next = Math.max(now + 1000, result.retryAt);
  } else if (result === 'wake_pending_host' && now + MINUTE + 80_000 <= expiry) next = now + MINUTE;
  state.nextAt = next;
  return { at: iso(now), phase: 'day', status: 'not_sampled', outcome, nextAt: iso(next) };
}
