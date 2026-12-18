import type { InboundMessage } from '../../channels/adapter.js';
import {
  HistoryFailure,
  isOwnerTopLevel,
  slackTimestamp,
  slackTsPattern,
  type HistorySource,
  type HistoryMessage,
} from './history.js';

type Hit = HistoryMessage & { ts: string };
type Checkpoint = { readonly activation: string; readonly scannedThrough: string; advance(ts: string): void };
type Live = { message: InboundMessage; resolve(): void; reject(error: unknown): void };
type ScanWindow = {
  oldest: string;
  through: string;
  latest: string;
  cursor?: string;
  cursors: Set<string>;
  hits: Map<string, Hit>;
  pages: number;
  adapterReady: boolean;
};

interface Options {
  owner: string;
  source: HistorySource;
  checkpoint: Checkpoint;
  deliver(message: InboundMessage): Promise<void>;
  known(id: string): Promise<boolean>;
  verifyTarget(): Promise<void>;
  onHistoryReachable(): boolean;
  log: {
    info(msg: string, fields: Record<string, unknown>): void;
    warn(msg: string, fields: Record<string, unknown>): void;
  };
  now?: () => number;
}

const STEADY_MS = 5 * 60_000;
const OVERLAP_MS = 2 * 60_000;
const RECHECK_ON_LIVE_MS = 60_000;
const HOLD_MS = 2_000;
const SETTLE_MS = 1_000;
const DELAYED_LIVE_MS = 60_000;

export function reconcileSlackDm(options: Options) {
  const { owner, source, checkpoint, deliver, known, verifyTarget, log } = options;
  const now = options.now ?? Date.now;
  const stop = new AbortController();
  const pending = new Map<string, Live[]>();
  let lastSuccess = -Infinity;
  let retryAfter = 0;
  let failures = 0;
  let scan: Promise<void> | undefined;
  let throttledWindow: ScanWindow | undefined;
  let writes = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hold: ReturnType<typeof setTimeout> | undefined;

  function later(ms: number) {
    clearTimeout(timer);
    if (!stop.signal.aborted) timer = setTimeout(() => void poll(), ms);
  }

  function drain(history: Map<string, Hit> = new Map()) {
    clearTimeout(hold);
    hold = undefined;
    const byId = new Map(pending);
    pending.clear();
    const ids = [...new Set([...history.keys(), ...byId.keys()])].sort();
    let earlierInBatch: Promise<unknown> = writes;
    const results = ids.map((id) => {
      const live = byId.get(id);
      const run = earlierInBatch.then(async () => {
        if (stop.signal.aborted) throw new Error('Slack DM recovery stopping');
        if (await known(id)) return false;
        const message = live ? live[0].message : await source.normalize(history.get(id)!);
        // A late Slack retry may beat (or overlap) history. Keep the better
        // live payload, but use Slack's original timestamp to assess freshness.
        const delayed = !live || now() - Number(id) * 1_000 >= DELAYED_LIVE_MS;
        await deliver(
          delayed
            ? {
                ...message,
                content: { ...(message.content as Record<string, unknown>), recoveredAfterSlackDelay: true },
              }
            : message,
        );
        return !live;
      });
      // Preserve message order on partial failure. A later live batch can
      // still proceed after its own bounded wait; history will retry this range.
      earlierInBatch = run;
      writes = run.then(
        () => {
          for (const entry of live ?? []) entry.resolve();
        },
        (error: unknown) => {
          for (const entry of live ?? []) entry.reject(error);
        },
      );
      return run;
    });
    return Promise.allSettled(results).then((settled) => {
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      return settled.filter((result) => result.status === 'fulfilled' && result.value).length;
    });
  }

  function drainLive() {
    void drain().catch(() => {
      /* live callbacks log their own routing failure */
    });
  }

  async function check() {
    // Fixed bounds across pages. Advancing only to the start-of-scan fence
    // keeps a newer Socket Mode event from skipping older unseen messages.
    const through = slackTimestamp(now() - SETTLE_MS);
    const floor = slackTimestamp(Math.floor(Number(checkpoint.scannedThrough) * 1000) - OVERLAP_MS);
    const window: ScanWindow = throttledWindow ?? {
      oldest: floor > checkpoint.activation ? floor : checkpoint.activation,
      through,
      latest: through,
      cursors: new Set(),
      hits: new Map(),
      pages: 0,
      adapterReady: false,
    };
    // Keep partial pagination in memory only on a rate limit. Otherwise a
    // one-request-per-minute app could restart at page one forever. A process
    // restart or expired cursor re-reads from the last durable checkpoint.
    throttledWindow = undefined;
    await verifyTarget();
    const { oldest, hits, cursors } = window;
    while (window.latest > oldest) {
      stop.signal.throwIfAborted();
      const { latest, cursor } = window;
      const page = await source.page({ oldest, latest, cursor, signal: stop.signal }).catch((err: unknown) => {
        if (err instanceof HistoryFailure && err.code === 'rate_limited') throttledWindow = window;
        throw err;
      });
      if (++window.pages === 1) window.adapterReady = options.onHistoryReachable();
      for (const row of page.messages) {
        if (isOwnerTopLevel(row, owner) && row.ts > oldest && row.ts < window.through) hits.set(row.ts, row);
      }
      if (page.cursor) {
        if (cursors.has(page.cursor)) throw new HistoryFailure('repeated_cursor');
        cursors.add(page.cursor);
        window.cursor = page.cursor;
      } else if (page.hasMore) {
        // Slack also supports time pagination when it omits a cursor.
        const next = page.messages
          .map((row) => row.ts)
          .filter((ts): ts is string => typeof ts === 'string' && slackTsPattern.test(ts) && ts < latest && ts > oldest)
          .sort()[0];
        if (!next) throw new HistoryFailure('missing_pagination_boundary');
        window.latest = next;
        window.cursor = undefined;
      } else {
        break;
      }
    }
    const recovered = await drain(hits);
    checkpoint.advance(window.through);
    lastSuccess = now();
    retryAfter = 0;
    const { pages, adapterReady } = window;
    if (recovered || failures)
      log.info('Slack DM history reconciled', { recovered, pages, previousFailures: failures });
    failures = 0;
    return pages === 0 ? SETTLE_MS : adapterReady ? STEADY_MS : 60_000;
  }

  function poll(): Promise<void> {
    if (scan) return scan;
    if (stop.signal.aborted) return Promise.resolve();
    if (now() < retryAfter) {
      later(retryAfter - now());
      return Promise.resolve();
    }
    clearTimeout(timer);
    scan = check()
      .then(
        (next) => later(next),
        (error: unknown) => {
          if (stop.signal.aborted) return;
          failures++;
          const delay = Math.max(
            Math.min(60_000, 15_000 * 2 ** (failures - 1)),
            error instanceof HistoryFailure ? error.retryAfterMs : 0,
          );
          retryAfter = now() + delay;
          // Redact bodies, URLs, tokens, message contents and request objects.
          log.warn('Slack DM history reconciliation failed', {
            reason: error instanceof HistoryFailure ? error.code : error instanceof Error ? error.name : 'unknown',
            failures,
            retryInMs: delay,
          });
          later(delay);
        },
      )
      .finally(() => {
        scan = undefined;
        if (pending.size) drainLive();
      });
    return scan;
  }

  return {
    poll,
    acceptLive(message: InboundMessage): Promise<void> {
      const result = new Promise<void>((resolve, reject) => {
        const entry = { message, resolve, reject };
        const batch = pending.get(message.id);
        if (batch) batch.push(entry);
        else pending.set(message.id, [entry]);
      });
      if (!scan && now() >= retryAfter && now() - lastSuccess >= RECHECK_ON_LIVE_MS) void poll();
      if (!scan) drainLive();
      else if (!hold) hold = setTimeout(drainLive, HOLD_MS);
      return result;
    },
    async close() {
      stop.abort();
      throttledWindow = undefined;
      clearTimeout(timer);
      clearTimeout(hold);
      for (const batch of pending.values()) for (const entry of batch) entry.resolve();
      pending.clear();
      await writes;
    },
  };
}
