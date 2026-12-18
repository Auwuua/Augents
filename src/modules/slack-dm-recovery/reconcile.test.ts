import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openCheckpoint } from './checkpoint.js';
import { HistoryFailure, slackHistory, slackTimestamp, type HistorySource, type HistoryMessage } from './history.js';
import { reconcileSlackDm } from './reconcile.js';
import type { InboundMessage } from '../../channels/adapter.js';

const start = Date.parse('2026-12-14T23:00:00Z');
const owner = 'U123';
const history = (seconds: number, text: string, extras?: Partial<HistoryMessage>) => ({
  type: 'message',
  user: owner,
  ts: slackTimestamp(start + seconds * 1000),
  text,
  ...extras,
});
const inbound = (row: HistoryMessage): InboundMessage => ({
  id: row.ts!,
  kind: 'chat-sdk',
  content: { text: row.text },
  timestamp: new Date(Number(row.ts) * 1000).toISOString(),
  isGroup: false,
  isMention: true,
});

let dir: string;
let checkpointFile: string;
const workers: Array<ReturnType<typeof reconcileSlackDm>> = [];
function fixture(
  page: HistorySource['page'],
  options: {
    known?: (id: string) => Promise<boolean>;
    deliver?: (message: InboundMessage) => Promise<void>;
    normalize?: HistorySource['normalize'];
  } = {},
) {
  const checkpoint = openCheckpoint(checkpointFile);
  const log = { info: vi.fn(), warn: vi.fn() };
  const delivered: string[] = [];
  const ids = new Set<string>();
  const worker = reconcileSlackDm({
    owner,
    source: { page, normalize: options.normalize ?? (async (row) => inbound(row)) },
    checkpoint,
    known: options.known ?? (async (id) => ids.has(id)),
    verifyTarget: async () => {},
    onHistoryReachable: () => true,
    log,
    deliver:
      options.deliver ??
      (async (msg) => {
        ids.add(msg.id);
        delivered.push((msg.content as { text: string }).text);
      }),
  });
  workers.push(worker);
  return { worker, checkpoint, log, delivered, ids };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-slack-recovery-'));
  checkpointFile = path.join(dir, 'checkpoint.json');
});

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Slack DM reconciliation', () => {
  it('merges paginated older A/B ahead of live C and a Slack retry of B; only the owner top level after activation', async () => {
    const a = history(144, 'A');
    const b = history(151, 'B');
    const c = history(152, 'C live');
    let release!: () => void;
    const page = vi.fn<HistorySource['page']>().mockImplementation(async ({ cursor }) => {
      if (!cursor) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          messages: [
            b,
            history(145, 'thread', { thread_ts: a.ts }),
            history(148, 'bot', { bot_id: 'B1' }),
            history(147, 'another', { user: 'U555' }),
            history(146, 'edit', { subtype: 'message_changed' }),
          ],
          cursor: 'next',
          hasMore: true,
        };
      }
      return { messages: [a, history(-5, 'pre-activation')], hasMore: false };
    });
    const { worker, delivered, checkpoint } = fixture(page);
    vi.setSystemTime(start + 153_001);
    const scan = worker.poll();
    const cPending = worker.acceptLive(inbound(c));
    const bPending = worker.acceptLive(inbound(b));
    await vi.advanceTimersByTimeAsync(0);
    expect(delivered).toEqual([]);
    release();
    await Promise.all([scan, cPending, bPending]);
    expect(delivered).toEqual(['A', 'B', 'C live']);
    expect(page.mock.calls[1][0]).toMatchObject({
      oldest: slackTimestamp(start),
      latest: slackTimestamp(start + 152_001),
      cursor: 'next',
    });
    await worker.acceptLive(inbound(b));
    expect(delivered).toEqual(['A', 'B', 'C live']);
    expect(checkpoint.scannedThrough).toBe(slackTimestamp(start + 152_001));
  });

  it('preserves live content and original time but marks old redeliveries even when both paths observe them', async () => {
    const row = history(1, 'history copy');
    const deliver = vi.fn(async () => {});
    const { worker } = fixture(async () => ({ messages: [row], hasMore: false }), { deliver });
    vi.setSystemTime(start + 90_000);
    await worker.acceptLive(inbound({ ...row, text: 'Slack retry payload' }));
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        timestamp: '2026-12-14T23:00:01.000Z',
        content: { text: 'Slack retry payload', recoveredAfterSlackDelay: true },
      }),
    );
  });

  it('leaves the persistent checkpoint untouched on a second-page outage and resumes after simulated restart', async () => {
    const a = history(100, 'A');
    const b = history(110, 'B');
    const old = fixture(async ({ cursor }) => {
      if (cursor) throw new HistoryFailure('rate_limited', 95_000);
      return { messages: [b], cursor: 'next', hasMore: true };
    });
    vi.setSystemTime(start + 120_000);
    await old.worker.poll();
    expect(old.delivered).toEqual([]);
    expect(old.log.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ retryInMs: 95_000 }));
    await old.worker.close();

    const next = fixture(async ({ cursor }) =>
      cursor ? { messages: [a], hasMore: false } : { messages: [b], cursor: 'next', hasMore: true },
    );
    expect(next.checkpoint.activation).toBe(slackTimestamp(start));
    expect(next.checkpoint.scannedThrough).toBe(slackTimestamp(start));
    await next.worker.poll();
    expect(next.delivered).toEqual(['A', 'B']);
  });

  it('resumes the same page after a rate limit rather than repeatedly consuming the first request', async () => {
    const page = vi
      .fn<HistorySource['page']>()
      .mockResolvedValueOnce({ messages: [history(110, 'B')], cursor: 'older-page', hasMore: true })
      .mockRejectedValueOnce(new HistoryFailure('rate_limited', 90_000))
      .mockResolvedValueOnce({ messages: [history(100, 'A')], hasMore: false });
    const { worker, delivered, checkpoint } = fixture(page);
    vi.setSystemTime(start + 120_000);
    await worker.poll();
    expect(checkpoint.scannedThrough).toBe(slackTimestamp(start));
    await vi.advanceTimersByTimeAsync(89_999);
    expect(page).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, 'older-page', 'older-page']);
    expect(delivered).toEqual(['A', 'B']);
    expect(checkpoint.scannedThrough).toBe(slackTimestamp(start + 119_000));
  });

  it('retries failed writes without marking an unseen message as recovered', async () => {
    const a = history(100, 'A');
    const b = history(110, 'B');
    const durable = new Set<string>();
    let fail = true;
    const deliver = vi.fn(async (msg: InboundMessage) => {
      if (msg.id === a.ts && fail) {
        fail = false;
        throw new Error('temporary mailbox write failure');
      }
      durable.add(msg.id);
    });
    const { worker, checkpoint } = fixture(async () => ({ messages: [a, b], hasMore: false }), {
      deliver,
      known: async (id) => durable.has(id),
    });
    vi.setSystemTime(start + 120_000);
    await worker.poll();
    expect(checkpoint.scannedThrough).toBe(slackTimestamp(start));
    await vi.advanceTimersByTimeAsync(15_000);
    expect([...durable]).toEqual([a.ts, b.ts]);
    expect(deliver.mock.calls.map(([message]) => message.id)).toEqual([a.ts, a.ts, b.ts]);
    expect(checkpoint.scannedThrough > a.ts).toBe(true);
  });

  it('continues taking live input after a bounded wait even if history is blocked', async () => {
    const row = history(100, 'new live');
    let finish!: () => void;
    const { worker, delivered } = fixture(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { messages: [], hasMore: false };
    });
    vi.setSystemTime(start + 120_000);
    const scan = worker.poll();
    const pending = worker.acceptLive(inbound(row));
    await vi.advanceTimersByTimeAsync(1999);
    expect(delivered).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(delivered).toEqual(['new live']);
    finish();
    await scan;
  });

  it('polls independently of any Socket Mode delivery, without invoking normalization/routing for empty history', async () => {
    const normalize = vi.fn(async (row) => inbound(row));
    const page = vi
      .fn<HistorySource['page']>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce({ messages: [history(100, 'via HTTPS fallback')], hasMore: false })
      .mockResolvedValue({ messages: [], hasMore: false });
    const { worker, delivered } = fixture(page, { normalize });
    vi.setSystemTime(start + 120_000);
    await worker.poll();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(delivered).toEqual(['via HTTPS fallback']);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(delivered).toHaveLength(1);
    expect(normalize).toHaveBeenCalledTimes(1);
  });

  it('uses conversations.history with original bounds and defers a Slack 429 for its requested delay', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('', { status: 429, headers: { 'Retry-After': '91' } }));
    const source = slackHistory('D123', 'fixture-not-a-real-token', request);
    await expect(
      source.page({
        oldest: slackTimestamp(start),
        latest: slackTimestamp(start + 5000),
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 91_000 });
    const url = request.mock.calls[0][0] as URL;
    expect(url.href).toMatch(/^https:\/\/slack\.com\/api\/conversations\.history\?/);
    expect(url.searchParams.get('channel')).toBe('D123');
    expect(url.searchParams.get('oldest')).toBe(slackTimestamp(start));

    const normalized = await source.normalize(history(2, 'original <https://example.test|a link>'));
    expect(normalized.timestamp).toBe('2026-12-14T23:00:02.000Z');
    expect(normalized.content).toMatchObject({ senderId: owner });
    expect(normalized.content).not.toHaveProperty('raw', expect.anything());
    expect(request).toHaveBeenCalledTimes(1);
  });
});
