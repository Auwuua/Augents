import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ObservationsConfig } from '../observations/config.js';

const fixture = vi.hoisted(() => ({
  dir: '',
  connected: true,
  quota: vi.fn(),
  write: vi.fn(),
  address: vi.fn(),
}));
vi.mock('../../delivery.js', () => ({ registerDeliveryAction: vi.fn() }));
vi.mock('../../session-manager.js', () => ({ sessionDir: () => fixture.dir, writeSessionMessage: fixture.write }));
vi.mock('../../channels/channel-registry.js', () => ({
  getChannelAdapterExact: () => ({ isConnected: () => fixture.connected }),
}));
vi.mock('../../gateway-providers/index.js', () => ({ getGatewayProvider: () => ({ readCodexQuota: fixture.quota }), resetGatewayProvider: vi.fn() }));
vi.mock('../observations/host.js', () => ({ originalDM: fixture.address }));

import { enqueueDueWake } from './host.js';
import { openWakeQueue, type WakeQueue } from './queue.js';

const group = 'fixture-group';
const session = 'fixture-session';
const base = Date.parse('2026-12-09T01:00:00Z');
const target = { augentId: group, sessionId: session };
const config = {
  target,
  readSettings: () => ({ timezone: 'America/Los_Angeles' }),
  quota: { minimumRemainingPercent: 2 },
} as ObservationsConfig;
const signal = new AbortController().signal;
const iso = (n: number) => new Date(n).toISOString();
let queue: WakeQueue;
let file: string;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(base);
  vi.clearAllMocks();
  fixture.connected = true;
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-self-wake-'));
  file = path.join(fixture.dir, 'queue.sqlite');
  queue = openWakeQueue(file);
  fixture.address.mockResolvedValue({
    session: { id: session, agent_group_id: group },
    group: { platform_id: 'slack:DFIXTURE' },
    instance: 'test',
  });
  fixture.quota.mockResolvedValue({ usedPercent: 1, resetsAt: base + 3600_000 });
});
afterEach(() => {
  queue.close();
  fs.rmSync(fixture.dir, { recursive: true, force: true });
  vi.useRealTimers();
});

it('persists and dispatches a deferred no-expiry wake once, with the unified envelope', async () => {
  const args = { scheduledFor: '2026-12-08T17:00:01-08:00', content: 'Draft a reminder' };
  expect(queue.schedule(session, 'id-1', args, base)).toMatchObject({ id: 'id-1', status: 'pending' });
  expect(queue.schedule(session, 'id-1', args, base)).toMatchObject({ id: 'id-1' });
  expect(queue.list(session, base)).toHaveLength(1);
  expect(queue.list('other-session', base)).toEqual([]);
  await enqueueDueWake(queue, config, signal);
  expect(fixture.write).not.toHaveBeenCalled();
  queue.close();
  queue = openWakeQueue(file);
  vi.setSystemTime(base + 1000);
  fixture.connected = false;
  await enqueueDueWake(queue, config, signal);
  expect(fixture.write).not.toHaveBeenCalled();
  expect(fixture.quota).not.toHaveBeenCalled();
  fixture.connected = true;
  const now = base + 61_000;
  vi.setSystemTime(now);
  await enqueueDueWake(queue, config, signal);
  await enqueueDueWake(queue, config, signal);
  expect(fixture.write).toHaveBeenCalledTimes(1);
  const message = fixture.write.mock.calls[0]![2];
  expect(message).toMatchObject({ id: 'augents-self-awaken:id-1', channelType: 'slack', kind: 'webhook' });
  expect(JSON.parse(message.content)).toEqual({
    source: 'augents-scheduler',
    event: 'self-awaken',
    eventTime: '2026-12-08T17:01:01',
    timezone: 'America/Los_Angeles',
    payload: { id: 'id-1', scheduledFor: iso(base + 1000), content: 'Draft a reminder' },
  });
});

it('honors quota, end of validity, and cancellation', async () => {
  expect(() => queue.schedule(session, 'invalid', { scheduledFor: '2026-02-30T11:00:00Z', content: 'x' }, 0)).toThrow();
  expect(() =>
    queue.schedule(session, 'invalid', { scheduledFor: '2026-12-08T17:00:01', content: 'x' }, base),
  ).toThrow();
  expect(() =>
    queue.schedule(session, 'invalid', { scheduledFor: iso(base + 1000), expiresAt: iso(base), content: 'x' }, base),
  ).toThrow();
  queue.schedule(
    session,
    'a',
    { scheduledFor: iso(base + 1000), expiresAt: iso(base + 2000), content: 'Expires' },
    base,
  );
  queue.schedule(session, 'b', { scheduledFor: iso(base + 1000), content: 'Cancelled' }, base);
  expect(queue.cancel('other-session', 'b', base).status).toBe('not_found');
  expect(queue.cancel(session, 'b', base).status).toBe('cancelled');
  vi.setSystemTime(base + 1000);
  fixture.quota.mockResolvedValue({ usedPercent: 100, resetsAt: base + 3000 });
  await enqueueDueWake(queue, config, signal);
  expect(fixture.quota).toHaveBeenCalledTimes(1);
  expect(fixture.write).not.toHaveBeenCalled();
  expect(queue.list(session, base + 2000)).toEqual([]);
  expect(queue.cancel(session, 'a', base + 2000).status).toBe('expired');
});

it('reconciles a crash after the mailbox insert without another write', async () => {
  const due = base + 1000;
  queue.schedule(session, 'written', { scheduledFor: iso(due), content: 'Once' }, base);
  expect(queue.claim(session, 'written', due)).toBe(true);
  const inbox = new Database(path.join(fixture.dir, 'inbound.db'));
  inbox.exec(
    "CREATE TABLE messages_in(id TEXT PRIMARY KEY); INSERT INTO messages_in VALUES ('augents-self-awaken:written');",
  );
  inbox.close();
  queue.close();
  queue = openWakeQueue(file);
  vi.setSystemTime(due);
  await enqueueDueWake(queue, config, signal);
  expect(fixture.write).not.toHaveBeenCalled();
  expect(queue.list(session, due)).toEqual([]);
});
