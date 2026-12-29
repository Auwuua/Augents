/** Bounded, per-route routine edits. This module neither reads signals nor enqueues wakes. */
import {
  caretakerRoutineBounds,
  observationCycle,
  periodicRoutineBounds,
  periodicRoutinePlan,
  MINUTE,
  type CaretakerRoutineWindow,
  type LiveScheduleState,
} from '../../observations/live-schedule.js';
import type { ObservationSettings, RoutineWindow } from '../../observations/preferences.js';
import { formatLocalStamp, localClockMillis } from '../../timezone.js';

export type Overrides = Partial<CaretakerRoutineWindow>;
type Input = {
  intervalMinutes?: number;
  window?: { start?: string | null; end?: string };
  nextCheckAt?: string;
};
const own = (v: object, k: PropertyKey) => Object.hasOwn(v, k);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const time = (v: unknown): v is string => typeof v === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
const isoDayMinute = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3);
class Invalid extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const fail = (code: string, message: string): never => {
  throw new Invalid(code, message);
};

export function effectiveRoutine(prefs: ObservationSettings, ruleId: string | undefined, overrides: Overrides) {
  const base = ruleId
    ? prefs.routineWindows?.[ruleId]
    : {
        windowStart: null,
        windowEnd: prefs.dayEnd,
        intervalMinutes: prefs.dayIntervalMinutes,
      };
  return base && { ...base, ...overrides };
}

function validate(raw: unknown): Input {
  if (
    !object(raw) ||
    Object.keys(raw).length === 0 ||
    Object.keys(raw).some((k) => !['intervalMinutes', 'window', 'nextCheckAt'].includes(k))
  )
    fail('invalid', 'Pass at least one of intervalMinutes, window, or nextCheckAt. Do not pass a target ID.');
  const input = raw as Input;
  if (
    own(input, 'intervalMinutes') &&
    !(Number.isInteger(input.intervalMinutes) && input.intervalMinutes! >= 15 && input.intervalMinutes! <= 90)
  )
    fail('invalid', 'intervalMinutes must be a whole number from 15 through 90.');
  if (own(input, 'window')) {
    const w = input.window;
    if (
      !object(w) ||
      Object.keys(w).length === 0 ||
      Object.keys(w).some((k) => k !== 'start' && k !== 'end') ||
      (own(w, 'start') && w.start !== null && !time(w.start)) ||
      (own(w, 'end') && !time(w.end))
    )
      fail(
        'invalid',
        'window accepts start and/or end in local 24-hour HH:mm. Only a morning-gated start can be null.',
      );
  }
  if (
    own(input, 'nextCheckAt') &&
    (typeof input.nextCheckAt !== 'string' || !/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d$/.test(input.nextCheckAt))
  )
    fail('invalid', 'nextCheckAt requires local YYYY-MM-DD HH:mm in the reported timezone.');
  return input;
}

type ViewContext = {
  prefs: ObservationSettings;
  ruleId?: string;
  state: LiveScheduleState;
  overrides: Overrides;
  now: number;
};
function pending(ctx: ViewContext, rule: CaretakerRoutineWindow): number | null {
  const {
    state,
    now,
    prefs: { timezone },
    ruleId,
  } = ctx;
  const n = state.nextAt;
  if (n === undefined || n <= now || (!ruleId && state.phase !== 'day')) return null;
  if (ruleId) {
    const bounds = periodicRoutineBounds(n, timezone, rule as RoutineWindow);
    return n >= bounds.start && n < bounds.end ? n : null;
  }
  const b = caretakerRoutineBounds(now, timezone, state, ctx.prefs, rule);
  return b.available && n >= b.start && n < b.end ? n : null;
}
function view(ctx: ViewContext, rule: CaretakerRoutineWindow) {
  const n = pending(ctx, rule);
  return {
    timezone: ctx.prefs.timezone,
    intervalMinutes: rule.intervalMinutes,
    window: { start: rule.windowStart, end: rule.windowEnd },
    nextCheckAt: n === null ? null : formatLocalStamp(new Date(n), ctx.prefs.timezone),
    editable: {
      intervalMinutes: { min: 15, max: 90, default: 30 },
      window: ['start', 'end'],
      ...(!ctx.ruleId && { nextCheckAt: { maxShiftMinutes: rule.intervalMinutes } }),
    },
  };
}
// Next future slot, anchored to the most recent actual check. Skip elapsed slots
// rather than turning an edit / reconnection into an immediate model invocation.
function afterNow(first: number, now: number, step: number) {
  return first > now ? first : first + (Math.floor((now - first) / step) + 1) * step;
}

function requestedTime(stamp: string, previous: number, zone: string): number {
  const floor = Math.floor(previous / MINUTE) * MINUTE;
  const currentStamp = formatLocalStamp(new Date(previous), zone);
  // The tool displays only minutes. Round-tripping the current value must not
  // change its seconds, or select the other instance of a repeated DST minute.
  if (stamp === currentStamp) return previous;
  const wallClock = (value: string) => Date.parse(value.replace(' ', 'T') + ':00Z');
  const wall = wallClock(stamp);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16).replace('T', ' ') !== stamp)
    fail('invalid_time', 'nextCheckAt must use a valid calendar date.');

  // Prefer the pending check's UTC offset when both occurrences of a local time exist.
  // If the offset has changed by the requested time, resolve it in the timezone.
  const sameOffset = floor + wall - wallClock(currentStamp);
  if (formatLocalStamp(new Date(sameOffset), zone) === stamp) return sameOffset;
  const instant = localClockMillis(stamp.slice(0, 10), stamp.slice(11), zone);
  if (!Number.isFinite(instant) || formatLocalStamp(new Date(instant), zone) !== stamp)
    fail('invalid_time', 'That local minute does not exist in ' + zone + '. Choose a valid local time.');
  return instant;
}

export function prepareObservationsController(
  name: unknown,
  raw: unknown,
  ctx: ViewContext,
  save: (overrides: Overrides, state: LiveScheduleState) => void,
) {
  const old = effectiveRoutine(ctx.prefs, ctx.ruleId, ctx.overrides);
  if (!old) return { error: 'unavailable', message: 'This route has no configured routine window.' };
  const original = view(ctx, old);
  try {
    if (name === 'get_obs_settings') {
      if (!object(raw) || Object.keys(raw).length) fail('invalid', 'get_obs_settings takes no parameters.');
      return original;
    }
    if (name !== 'update_obs_settings') fail('invalid', 'Unknown observations-controller tool.');
    const input = validate(raw);
    const { now, prefs, ruleId } = ctx;
    const intervalEdit = own(input, 'intervalMinutes');
    const overrides = {
      ...ctx.overrides,
      ...(intervalEdit && { intervalMinutes: input.intervalMinutes! }),
      ...(input.window && own(input.window, 'start') && { windowStart: input.window.start! }),
      ...(input.window && own(input.window, 'end') && { windowEnd: input.window.end! }),
    };
    const rule = effectiveRoutine(prefs, ruleId, overrides)!;
    const { windowStart, windowEnd, intervalMinutes } = rule;
    if (ruleId && windowStart === null) fail('invalid', 'A fixed-window routine needs a non-null start time.');
    if (windowStart === windowEnd) fail('invalid', 'Window start and end must differ.');
    if (!ruleId) {
      const relative = (time: string) => (isoDayMinute(time) - isoDayMinute(prefs.morningStart) + 1440) % 1440;
      if (
        relative(windowEnd) > relative(prefs.bedtimeStart) ||
        relative(windowEnd) === 0 ||
        (windowStart !== null && relative(windowStart) >= relative(windowEnd))
      )
        fail(
          'invalid_window',
          'The routine window must end after its start and no later than the protected bedtime start (' +
            prefs.bedtimeStart +
            ').',
        );
    }
    const requested = input.nextCheckAt;
    const previous = pending(ctx, old);
    const zone = prefs.timezone;
    let explicit: number | undefined;
    if (requested !== undefined) {
      if (ruleId) fail('not_editable', 'Setting nextCheckAt is not enabled for this routine.');
      if (previous === null)
        return fail(
          'no_pending_check',
          'No unstarted routine check can be moved now. Read get_obs_settings before trying again.',
        );
      explicit = requestedTime(requested, previous, zone);
      // Compare at the precision shown to the caller. E.g. 19:30 is exactly
      // 30 displayed minutes from 20:00, even if the current check is 20:00:24.
      if (Math.abs(Math.floor(explicit / MINUTE) - Math.floor(previous / MINUTE)) > intervalMinutes)
        fail(
          'invalid_time',
          'nextCheckAt can move at most ' + intervalMinutes + ' minutes from the currently scheduled check.',
        );
    }
    const next = { ...ctx.state };
    const step = intervalMinutes * MINUTE;
    if (ruleId) {
      const fixed = rule as RoutineWindow;
      const b = periodicRoutineBounds(now, zone, fixed);
      const last = next.lastRoutineAt;
      const candidate =
        now < b.start
          ? b.start
          : now >= b.end
            ? b.nextStart
            : !intervalEdit && previous !== null && previous >= b.start && previous < b.end
              ? previous
              : afterNow(last !== undefined && last >= b.start && last <= now ? last + step : b.start, now, step);
      next.nextAt = candidate >= b.end ? b.nextStart : candidate;
      next.routinePlan = periodicRoutinePlan(zone, fixed);
      next.phase = 'day';
      delete next.periodicSlot;
    } else {
      const b = caretakerRoutineBounds(now, zone, next, prefs, rule);
      const cycle = observationCycle(now, zone, prefs);
      if (explicit !== undefined) {
        if (!b.available || explicit <= now || explicit < b.start || explicit >= b.end)
          fail('invalid_time', 'nextCheckAt must be in the future and inside the effective routine window.');
        next.phase = 'day';
        next.nextAt = explicit;
      } else if (b.available) {
        // A prior day's last scan cannot displace today's morning-admission anchor.
        const knownAnchor = Math.max(next.lastRoutineAt ?? -Infinity, next.morningCompletedAt ?? -Infinity);
        const last = Number.isFinite(knownAnchor)
          ? knownAnchor
          : previous === null
            ? now
            : previous - old.intervalMinutes * MINUTE;
        const due =
          !intervalEdit && previous !== null
            ? Math.max(b.start, previous)
            : Math.max(b.start, afterNow(last + step, now, step));
        next.phase = due < b.end ? 'day' : 'quiet';
        next.nextAt = due < b.end ? due : cycle.bedtime;
      } else if (next.morningComplete === cycle.day && now < cycle.bedtime && now >= b.end) {
        next.phase = 'quiet';
        next.nextAt = cycle.bedtime;
      }
      // Before morning admission / during bedtime the phase checkpoint stays untouched.
    }
    save(overrides, next);
    return { ...view({ ...ctx, state: next, overrides }, rule), previousNextCheckAt: original.nextCheckAt };
  } catch (e) {
    if (!(e instanceof Invalid)) throw e;
    return { error: e.code, message: e.message, current: original };
  }
}
