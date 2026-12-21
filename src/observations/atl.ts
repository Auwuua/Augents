import { formatLocalStamp, resolveTimezone } from '../timezone.js';

const SOURCE = 'atimelogger-cloud' as const;
const ORIGIN = 'https://app.atimelogger.pro';
const DEFAULT_FRESHNESS_MS = 60_000;
const TYPE_FRESHNESS_MS = 5 * 60_000;
const HISTORY_PAGE_LIMIT = 2;

type Failure = {
  reason: 'missing_token' | 'request_failed' | 'invalid_response';
  httpStatus?: number;
  retryAfter?: string;
};

type Available<T> = {
  source: typeof SOURCE;
  availability: 'available';
  observedAt: string;
  readFrom: 'cloud' | 'cache';
} & T;

type Unavailable =
  | ({
      source: typeof SOURCE;
      availability: 'unavailable';
      observedAt: null;
      readFrom: null;
    } & Failure)
  | {
      source: typeof SOURCE;
      availability: 'stale';
      observedAt: string;
      readFrom: 'cache';
      reason: 'cache_expired';
      refreshFailure: Failure;
    };

export interface ATLActivityType {
  id: string;
  name?: string;
}

export interface ATLTimer {
  id: string;
  category: ATLActivityType;
  status: 'running' | 'paused';
  eventAt: string | null;
  eventKind: 'segment_started' | 'segment_ended' | null;
}

export interface ATLInterval {
  id: string;
  activityId?: string;
  category: ATLActivityType;
  startedAt: string;
  endedAt: string;
}

type Current = { status: 'running' | 'paused' | 'idle'; timers: ATLTimer[] };
type Latest = { status: 'found'; activity: ATLInterval } | { status: 'empty'; activity: null };

export type ATLCurrentState = Available<Current> | (Unavailable & { status: 'unknown'; timers: [] });
export type ATLLatestActivity = Available<Latest> | (Unavailable & { status: 'unknown'; activity: null });

export interface ATLProviderOptions {
  token?: string;
  timezone?: string;
  freshnessMs?: number;
  historyTypeIds?: readonly string[];
  fetch?: typeof fetch;
  now?: () => number;
}

interface Sample<T> {
  value: T;
  at: number;
}

class ReadError extends Error {
  constructor(readonly failure: Failure) {
    super(failure.reason);
  }
}

function invalidResponse(): never {
  throw new ReadError({ reason: 'invalid_response' });
}

/** Each query keeps one successful sample and shares pending work for the same key. */
function cachedRead<T>(
  read: (key: string) => Promise<Sample<T>>,
  now: () => number,
  freshnessMs: number,
): (key: string) => Promise<Available<T> | Unavailable> {
  type Result = Available<T> | Unavailable;
  type Slot = { key: string; sample?: Sample<T>; pending?: Promise<Result> };
  let current: Slot | undefined;

  const available = (sample: Sample<T>, readFrom: 'cloud' | 'cache'): Available<T> => ({
    ...sample.value,
    source: SOURCE,
    availability: 'available',
    observedAt: new Date(sample.at).toISOString(),
    readFrom,
  });

  return (key) => {
    if (current?.key !== key) current = { key };
    const slot = current;
    if (slot.sample) {
      const age = now() - slot.sample.at;
      if (age >= 0 && age < freshnessMs) return Promise.resolve(available(slot.sample, 'cache'));
    }
    slot.pending ??= read(key)
      .then((sample) => {
        slot.sample = sample;
        return available(sample, 'cloud');
      })
      .catch((error: unknown): Unavailable => {
        if (!(error instanceof ReadError)) throw error;
        if (slot.sample) {
          return {
            source: SOURCE,
            availability: 'stale',
            observedAt: new Date(slot.sample.at).toISOString(),
            readFrom: 'cache',
            reason: 'cache_expired',
            refreshFailure: error.failure,
          };
        }
        return {
          source: SOURCE,
          availability: 'unavailable',
          observedAt: null,
          readFrom: null,
          ...error.failure,
        };
      })
      .finally(() => {
        slot.pending = undefined;
      });
    return slot.pending;
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalidResponse();
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) return invalidResponse();
  return value;
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return invalidResponse();
  return value;
}

function epochSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(new Date(value * 1000).getTime())) return invalidResponse();
  return value * 1000;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function timestamp(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return invalidResponse();
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : invalidResponse();
}

function normalizeTimers(payload: unknown): ATLTimer[] {
  const timers: ATLTimer[] = [];
  for (const activity of asArray(asRecord(payload).activities)) {
    const { id, typeId, status, start, intervals } = asRecord(activity);
    const timerId = identifier(id);
    const category = { id: identifier(typeId) };
    if (status === 'STOPPED') continue;
    if (status !== 'RUNNING' && status !== 'PAUSED') return invalidResponse();

    const segmentStart = timestamp(start);
    let segmentEnd: number | null = null;
    let openStart: number | null = null;
    if (intervals != null) {
      for (const interval of asArray(intervals)) {
        const { from, to } = asRecord(interval);
        if (to == null) {
          if (from != null) openStart = Math.max(openStart ?? -Infinity, epochSeconds(from));
          continue;
        }
        const end = epochSeconds(to);
        segmentEnd = Math.max(segmentEnd ?? end, end);
      }
    }
    const running = status === 'RUNNING';
    // A resumed timer can retain its original activity start. Prefer the open
    // interval; if the only known start predates a closed segment, duration is unknown.
    const runningStart = Math.max(openStart ?? -Infinity, segmentStart ?? -Infinity);
    const event = running
      ? Number.isFinite(runningStart) && (segmentEnd === null || runningStart >= segmentEnd)
        ? runningStart
        : null
      : (segmentEnd ?? segmentStart);
    timers.push({
      id: timerId,
      category,
      status: running ? 'running' : 'paused',
      eventAt: event === null ? null : iso(event),
      eventKind: event === null ? null : !running && segmentEnd !== null ? 'segment_ended' : 'segment_started',
    });
  }
  return timers;
}

function normalizeHistoryPage(payload: unknown, page: number) {
  const { content, number, last } = asRecord(payload);
  if (number !== page || typeof last !== 'boolean') return invalidResponse();
  const intervals: Array<{ value: ATLInterval; end: number }> = [];
  for (const day of asArray(content)) {
    for (const interval of asArray(asRecord(day).intervals)) {
      const { id, activityId, typeId, from, to } = asRecord(interval);
      const start = epochSeconds(from);
      const end = epochSeconds(to);
      if (end < start) return invalidResponse();
      intervals.push({
        value: {
          id: identifier(id),
          ...(activityId == null ? {} : { activityId: identifier(activityId) }),
          category: { id: identifier(typeId) },
          startedAt: iso(start),
          endedAt: iso(end),
        },
        end,
      });
    }
  }
  return { intervals, last };
}

export function createATLProvider(options: ATLProviderOptions = {}) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const timezone = resolveTimezone(options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const freshnessMs = options.freshnessMs ?? DEFAULT_FRESHNESS_MS;
  const historyTypes = options.historyTypeIds && new Set(options.historyTypeIds);
  const token = options.token?.trim();
  const localDay = (ms: number) => formatLocalStamp(new Date(ms), timezone).slice(0, 10);

  async function request(path: string, range?: { from: string; to: string; timezone: string }) {
    if (!token) throw new ReadError({ reason: 'missing_token' });
    const signal = AbortSignal.timeout(5_000);
    let response: Response;
    try {
      response = await fetcher(ORIGIN + path, {
        method: range ? 'POST' : 'GET',
        headers: {
          'Cache-Control': 'no-cache, no-store',
          Authorization: `Bearer ${token}`,
          ...(range ? { 'Content-Type': 'application/json' } : {}),
        },
        body: range ? JSON.stringify(range) : undefined,
        redirect: 'error',
        signal,
      });
    } catch {
      throw new ReadError({ reason: 'request_failed' });
    }
    if (!response.ok) {
      // Retry-After is either delta-seconds or an HTTP date. Return only a parsed value.
      const header = response.headers.get('Retry-After');
      const retryMs = header && (/^\d+$/.test(header) ? now() + Number(header) * 1000 : Date.parse(header));
      const retryAfter =
        typeof retryMs === 'number' && Number.isFinite(new Date(retryMs).getTime()) ? iso(retryMs) : undefined;
      throw new ReadError({
        reason: 'request_failed',
        httpStatus: response.status,
        ...(retryAfter === undefined ? {} : { retryAfter }),
      });
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new ReadError({ reason: error instanceof SyntaxError ? 'invalid_response' : 'request_failed' });
    }
    return { payload, at: now() };
  }

  const readNames = cachedRead(
    async () => {
      const { payload, at } = await request('/api/types?includeArchived=true');
      const entries = asArray(payload).map((entry) => {
        const { id, name } = asRecord(entry);
        return [identifier(id), identifier(name)] as const;
      });
      return { value: { names: new Map(entries) }, at };
    },
    now,
    TYPE_FRESHNESS_MS,
  );

  function nameCategory(category: ATLActivityType, labels: Awaited<ReturnType<typeof readNames>>): ATLActivityType {
    const name = labels.availability === 'available' ? labels.names.get(category.id) : undefined;
    return name === undefined ? category : { ...category, name };
  }

  const current = cachedRead<Current>(
    async () => {
      const { payload, at } = await request('/api/activities');
      const timers = normalizeTimers(payload);
      if (timers.length === 0) return { value: { status: 'idle', timers }, at };
      const names = await readNames('');
      return {
        value: {
          status: timers.some((timer) => timer.status === 'running') ? 'running' : 'paused',
          timers: timers.map((timer) => ({ ...timer, category: nameCategory(timer.category, names) })),
        },
        at,
      };
    },
    now,
    freshnessMs,
  );

  const latest = cachedRead<Latest>(
    async (today) => {
      // Subtract from the wall date, not the UTC instant, to cover DST transitions.
      const yesterday = iso(Date.parse(`${today}T00:00:00Z`) - 86_400_000).slice(0, 10);
      const range = { from: yesterday, to: today, timezone };
      let newest: { value: ATLInterval; end: number } | undefined;
      for (let page = 0; page < HISTORY_PAGE_LIMIT; page += 1) {
        const { payload, at } = await request(`/api/intervals?page=${page}&size=20`, range);
        const { intervals, last } = normalizeHistoryPage(payload, page);
        for (const entry of intervals) {
          if (historyTypes && !historyTypes.has(entry.value.category.id)) continue;
          const day = localDay(entry.end);
          if (day < yesterday || day > today || entry.end > at) continue;
          if (!newest || entry.end > newest.end) newest = entry;
        }
        if (last) {
          if (!newest) return { value: { status: 'empty', activity: null }, at };
          const names = await readNames('');
          const activity = { ...newest.value, category: nameCategory(newest.value.category, names) };
          return { value: { status: 'found', activity }, at };
        }
      }
      return invalidResponse();
    },
    now,
    freshnessMs,
  );

  return {
    async getATLCurrentState(): Promise<ATLCurrentState> {
      const result = await current('');
      return result.availability === 'available' ? result : { ...result, status: 'unknown', timers: [] };
    },
    async getATLLatestActivity(): Promise<ATLLatestActivity> {
      const result = await latest(localDay(now()));
      return result.availability === 'available' ? result : { ...result, status: 'unknown', activity: null };
    },
  };
}
