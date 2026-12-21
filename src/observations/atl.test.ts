import { describe, expect, it, vi } from 'vitest';

import { createATLProvider } from './atl.js';

const NOW = Date.parse('2026-12-02T08:06:00Z'); // 00:06 in Los Angeles
const TYPE = { id: 'synthetic-focus', name: 'Synthetic focus' };
const RUNNING = {
  id: 'running-fixture',
  typeId: TYPE.id,
  status: 'RUNNING',
  start: '2026-12-02T07:56:00.000Z',
};
const PAUSED = {
  id: 'paused-fixture',
  typeId: TYPE.id,
  status: 'PAUSED',
  intervals: [{ to: Date.parse('2026-12-02T07:59:00Z') / 1000 }],
};

function page(intervals: unknown[], number = 0, last = true) {
  return { number, last, content: [{ title: 'Synthetic day', intervals }] };
}

function interval(id: string, from: string, to: string) {
  return {
    id,
    typeId: TYPE.id,
    activityId: 'fixture-parent',
    from: Date.parse(from) / 1000,
    to: Date.parse(to) / 1000,
  };
}

function apiFixture(start: number = NOW) {
  let now = start;
  const responses = new Map<string, Response | Error | (() => Response)>();
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://app.atimelogger.pro');
    const response = responses.get(url.pathname + url.search) ?? responses.get(url.pathname);
    if (response instanceof Error) throw response;
    if (typeof response === 'function') return response();
    if (response) return response.clone();
    throw new Error('Unexpected endpoint');
  });
  const set = (path: string, body: unknown, status = 200) => responses.set(path, () => Response.json(body, { status }));
  const provider = createATLProvider({
    token: 'fixture-auth-value',
    timezone: 'America/Los_Angeles',
    now: () => now,
    fetch,
  });
  const paths = () => fetch.mock.calls.map(([input]) => new URL(String(input)).pathname);
  const advance = (ms: number) => {
    now += ms;
  };
  return { set, paths, provider, fetch, advance, responses };
}

describe('ATL current state', () => {
  it('keeps simultaneous running and paused timers and actual event and observation times', async () => {
    const f = apiFixture();
    f.set('/api/activities', { activities: [RUNNING, PAUSED] });
    f.responses.set('/api/types', () => {
      f.advance(200);
      return Response.json([TYPE]);
    });
    expect(await f.provider.getATLCurrentState()).toEqual({
      source: 'atimelogger-cloud',
      status: 'running',
      availability: 'available',
      observedAt: '2026-12-02T08:06:00.000Z',
      readFrom: 'cloud',
      timers: [
        { id: RUNNING.id, category: TYPE, status: 'running', eventKind: 'segment_started', eventAt: RUNNING.start },
        {
          id: PAUSED.id,
          category: TYPE,
          status: 'paused',
          eventKind: 'segment_ended',
          eventAt: '2026-12-02T07:59:00.000Z',
        },
      ],
    });
    expect(f.paths()).toEqual(['/api/activities', '/api/types']);
    expect(f.fetch.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });
  });

  it('uses the reopened segment, not the old timer age; no history query', async () => {
    const f = apiFixture();
    const previousEnd = Date.parse('2026-12-02T08:00:00Z') / 1000,
      resume = previousEnd + 120;
    f.set('/api/activities', {
      activities: [{ ...RUNNING, intervals: [{ to: previousEnd }, { from: resume, to: null }] }],
    });
    expect((await f.provider.getATLCurrentState()).timers[0]?.eventAt).toBe(new Date(resume * 1000).toISOString());
    expect(f.paths()).toEqual(['/api/activities', '/api/types']);
    const g = apiFixture();
    g.set('/api/activities', { activities: [{ ...RUNNING, intervals: [{ to: previousEnd }] }] });
    expect((await g.provider.getATLCurrentState()).timers[0]?.eventAt).toBeNull();
  });

  it('keeps paused as a separate state and allows an absent event timestamp', async () => {
    const f = apiFixture();
    f.set('/api/activities', { activities: [{ ...PAUSED, intervals: null, start: null }] });
    f.set('/api/types', [], 503);
    expect(await f.provider.getATLCurrentState()).toMatchObject({
      status: 'paused',
      availability: 'available',
      timers: [{ category: { id: TYPE.id }, eventAt: null, eventKind: null }],
    });
    expect(f.paths()).toEqual(['/api/activities', '/api/types']);
  });

  it.each([[], [{ ...RUNNING, status: 'STOPPED' }]])(
    'returns idle for a valid response with no active timer',
    async (...rows) => {
      const f = apiFixture();
      f.set('/api/activities', { activities: rows });
      expect(await f.provider.getATLCurrentState()).toMatchObject({
        status: 'idle',
        timers: [],
        availability: 'available',
      });
      expect(f.paths()).toEqual(['/api/activities']);
    },
  );

  it.each([
    {},
    { activities: null },
    { activities: [null] },
    { activities: [{ id: RUNNING.id, typeId: TYPE.id }] },
    { activities: [{ ...RUNNING, status: 'NEW' }] },
    { activities: [{ ...RUNNING, start: 'not-a-time' }] },
  ])('returns unknown for HTTP 200 with invalid structure (%j)', async (response) => {
    const f = apiFixture();
    f.set('/api/activities', response);
    expect(await f.provider.getATLCurrentState()).toMatchObject({
      status: 'unknown',
      availability: 'unavailable',
      reason: 'invalid_response',
      observedAt: null,
    });
    expect(f.paths()).toEqual(['/api/activities']);
  });

  it('reports failed requests and keeps response bodies and thrown errors out of the result', async () => {
    const f = apiFixture();
    f.responses.set(
      '/api/activities',
      new Response('private detail', { status: 429, headers: { 'Retry-After': '10' } }),
    );
    expect(await f.provider.getATLCurrentState()).toEqual({
      source: 'atimelogger-cloud',
      availability: 'unavailable',
      observedAt: null,
      readFrom: null,
      status: 'unknown',
      timers: [],
      reason: 'request_failed',
      httpStatus: 429,
      retryAfter: '2026-12-02T08:06:10.000Z',
    });
    f.responses.set('/api/activities', new Error('private detail'));
    expect(await f.provider.getATLCurrentState()).toMatchObject({ status: 'unknown', reason: 'request_failed' });
  });

  it('separates malformed JSON and a missing token from connection errors', async () => {
    const f = apiFixture();
    f.responses.set('/api/activities', new Response('not JSON'));
    expect(await f.provider.getATLCurrentState()).toMatchObject({ status: 'unknown', reason: 'invalid_response' });
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(await createATLProvider({ fetch }).getATLCurrentState()).toMatchObject({ reason: 'missing_token' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('coalesces requests, preserves cached observation time and rejects expired evidence', async () => {
    const f = apiFixture();
    f.set('/api/activities', { activities: [RUNNING] });
    f.set('/api/types', [TYPE]);
    const [first, parallel] = await Promise.all([f.provider.getATLCurrentState(), f.provider.getATLCurrentState()]);
    expect(first).toEqual(parallel);
    f.advance(59_999);
    expect(await f.provider.getATLCurrentState()).toEqual({ ...first, readFrom: 'cache' });
    expect(f.paths()).toEqual(['/api/activities', '/api/types']);

    f.advance(1);
    f.set('/api/activities', {});
    expect(await f.provider.getATLCurrentState()).toEqual({
      status: 'unknown',
      timers: [],
      availability: 'stale',
      reason: 'cache_expired',
      readFrom: 'cache',
      source: 'atimelogger-cloud',
      observedAt: first.observedAt,
      refreshFailure: { reason: 'invalid_response' },
    });
    f.set('/api/activities', { activities: [] });
    expect(await f.provider.getATLCurrentState()).toMatchObject({
      readFrom: 'cloud',
      availability: 'available',
      status: 'idle',
      observedAt: '2026-12-02T08:07:00.000Z',
    });
  });
});

describe('ATL latest saved activity', () => {
  it('can select the latest saved sleep even when a newer activity has ended', async () => {
    const f = apiFixture();
    f.set(
      '/api/intervals',
      page([
        interval('newer-work', '2026-12-02T08:04:00Z', '2026-12-02T08:05:00Z'),
        { ...interval('night-sleep', '2026-12-02T03:00:00Z', '2026-12-02T08:03:00Z'), typeId: 'sleep' },
      ]),
    );
    f.set('/api/types', [TYPE, { id: 'sleep', name: 'Synthetic sleep' }]);
    const morning = createATLProvider({
      token: 'fixture-auth-value',
      timezone: 'America/Los_Angeles',
      historyTypeIds: ['sleep'],
      now: () => NOW,
      fetch: f.fetch,
    });
    expect(await morning.getATLLatestActivity()).toMatchObject({ status: 'found', activity: { id: 'night-sleep' } });
    expect(await f.provider.getATLLatestActivity()).toMatchObject({ status: 'found', activity: { id: 'newer-work' } });
  });

  it('queries yesterday and today in the deployment timezone and sorts across pages by end time', async () => {
    const f = apiFixture();
    f.set('/api/types', [TYPE]);
    f.set(
      '/api/intervals?page=0&size=20',
      page(
        [
          interval('most-recent-start', '2026-12-02T08:00:00Z', '2026-12-02T08:01:00Z'),
          interval('future-end', '2026-12-02T08:02:00Z', '2026-12-02T08:07:00Z'),
        ],
        0,
        false,
      ),
    );
    f.set(
      '/api/intervals?page=1&size=20',
      page(
        [
          interval('cross-midnight', '2026-12-02T07:55:00Z', '2026-12-02T08:05:00Z'),
          interval('previous-day', '2026-12-02T07:50:00Z', '2026-12-02T07:54:00Z'),
        ],
        1,
      ),
    );
    const result = await f.provider.getATLLatestActivity();
    expect(result).toMatchObject({
      status: 'found',
      source: 'atimelogger-cloud',
      observedAt: '2026-12-02T08:06:00.000Z',
      activity: { id: 'cross-midnight', endedAt: '2026-12-02T08:05:00.000Z', category: TYPE },
    });
    expect(f.paths()).toEqual(['/api/intervals', '/api/intervals', '/api/types']);
    for (const [, init] of f.fetch.mock.calls.slice(0, 2)) {
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
      expect(JSON.parse(String(init?.body))).toEqual({
        from: '2026-12-01',
        to: '2026-12-02',
        timezone: 'America/Los_Angeles',
      });
    }
    f.advance(1000);
    expect(await f.provider.getATLLatestActivity()).toEqual({ ...result, readFrom: 'cache' });
    expect(f.fetch).toHaveBeenCalledTimes(3);
  });

  it('distinguishes successful empty history from HTTP failure and later returns an expired cache', async () => {
    const f = apiFixture();
    f.set('/api/intervals', { error: 'private' }, 503);
    expect(await f.provider.getATLLatestActivity()).toMatchObject({
      status: 'unknown',
      reason: 'request_failed',
      httpStatus: 503,
      activity: null,
    });
    f.set('/api/intervals', { number: 0, last: true, content: [] });
    const empty = await f.provider.getATLLatestActivity();
    expect(empty).toMatchObject({ status: 'empty', availability: 'available', activity: null });
    f.advance(60_000);
    f.set('/api/intervals', 'private', 503);
    expect(await f.provider.getATLLatestActivity()).toMatchObject({
      availability: 'stale',
      reason: 'cache_expired',
      status: 'unknown',
      activity: null,
      observedAt: empty.observedAt,
      refreshFailure: { reason: 'request_failed', httpStatus: 503 },
    });
  });

  it('rejects missing, invalid or incomplete history data instead of calling the window empty', async () => {
    const f = apiFixture();
    f.set('/api/intervals', { number: 0, last: true });
    expect(await f.provider.getATLLatestActivity()).toMatchObject({ status: 'unknown', reason: 'invalid_response' });
    f.set('/api/intervals', page([{ id: 'missing-time', typeId: TYPE.id }]));
    expect(await f.provider.getATLLatestActivity()).toMatchObject({ status: 'unknown', reason: 'invalid_response' });
    f.set('/api/intervals?page=0&size=20', page([], 0, false));
    f.set('/api/intervals?page=1&size=20', page([], 1, false));
    expect(await f.provider.getATLLatestActivity()).toMatchObject({ status: 'unknown', reason: 'invalid_response' });
    expect(f.fetch).toHaveBeenCalledTimes(4);
  });

  it('opens a new history window when crossing local midnight even within the freshness period', async () => {
    const f = apiFixture(Date.parse('2026-12-02T07:59:59Z'));
    f.set('/api/intervals', page([]));
    await f.provider.getATLLatestActivity();
    f.advance(1000);
    expect(await f.provider.getATLLatestActivity()).toMatchObject({ readFrom: 'cloud', status: 'empty' });
    expect(f.fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).to)).toEqual([
      '2026-12-01',
      '2026-12-02',
    ]);
  });
});
