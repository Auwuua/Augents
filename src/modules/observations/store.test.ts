import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

import type { InboundEvent } from '../../channels/adapter.js';
import type { ObservationEvent } from '../../observations/event.js';
import { openObservationStore } from './store.js';

it('retains the original private message and its reset boundary across restart', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-obs-store-'));
  let store = openObservationStore(path.join(tmp, 'observations.sqlite'));
  try {
    const event: InboundEvent = {
      channelType: 'slack',
      instance: 'slack-example',
      platformId: 'slack:DTEST',
      threadId: null,
      message: {
        id: 'synthetic-slack-message',
        kind: 'chat-sdk',
        content: '{"text":"synthetic"}',
        timestamp: '2026-12-04T03:00:00Z',
        isMention: true,
        isGroup: false,
      },
    };
    const id = event.message.id + ':group-example';
    const reset = Date.parse('2026-12-04T05:01:00Z');
    store.defer(id, 'original-session', event, reset);
    expect(store.claimNotice(id)).toBe(true);
    store.close();
    store = openObservationStore(path.join(tmp, 'observations.sqlite'));
    expect(store.due(reset - 1)).toBeUndefined();
    const due = store.due(reset)!;
    expect(due.session).toBe('original-session');
    expect(JSON.parse(due.payload!)).toEqual(event);
    expect(store.claimNotice(id)).toBe(false);
    store.clearDeferred(id);
    expect(store.deferred(id)?.payload).toBeNull();
    expect(store.due(reset)).toBeUndefined();
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('journals admitted responses exactly once and keeps the schedule checkpoint', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-obs-store-'));
  const store = openObservationStore(path.join(tmp, 'observations.sqlite'));
  try {
    const event: ObservationEvent = {
      opportunityId: 'morning-2026-12-03',
      phase: 'morning',
      source: 'atimelogger-cloud',
      reason: 'morning_sleep_interval_ended',
      status: 'idle',
      observedAt: '2026-12-03T15:30:00Z',
      expiresAt: '2026-12-03T15:33:00Z',
      endedAt: '2026-12-03T15:29:00Z',
    };
    const id = event.opportunityId;
    const response = { type: 'response' as const, role: 'Assistant', at: event.observedAt, outcome: 'posted' as const };
    store.reserve(event, 'original-session');
    store.finish(id, 'posted', response);
    expect(store.nextStatus(0)).toBeUndefined();
    store.admit(id);
    expect(store.claim(id)).toBe(true);
    expect(store.claim(id)).toBe(false);
    store.finish(id, 'posted', response);
    store.finish(id, 'posted', response);
    store.finish(id, 'skipped', { ...response, outcome: 'skipped' });
    expect(store.nextStatus(0)?.entry).toEqual(response);
    expect(store.nextStatus(1)).toBeUndefined();
    store.saveCheck({ morningComplete: '2026-12-03', nextAt: 10 });
    expect(store.readSchedule()).toEqual({ morningComplete: '2026-12-03', nextAt: 10 });
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('preserves per-check admission before the next schedule checkpoint without blocking later slots', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-focus-receipt-')),
    file = path.join(tmp, 'state.sqlite');
  let store = openObservationStore(file);
  try {
    const event: ObservationEvent = {
      opportunityId: 'day-1796400000000',
      phase: 'day',
      source: 'atimelogger-cloud',
      reason: 'routine_awaken',
      observedAt: '2026-12-03T18:00:00Z',
      expiresAt: '2026-12-03T18:03:00Z',
      nextCheckAt: '2026-12-03T18:30:00Z',
      status: 'running',
      activeTimers: [{ activityType: 'Focus-Work', startedAt: '2026-12-03T17:00:00Z', elapsedMinutes: 60 }],
    };
    store.reserve(event, 'session');
    expect(store.wake(event.opportunityId)?.admission).toBe('pending');
    store.admit(event.opportunityId);
    store.close();
    store = openObservationStore(file);
    store.reserve({ ...event, status: 'idle' }, 'session');
    expect(store.wake(event.opportunityId)).toMatchObject({ admission: 'admitted', payload: JSON.stringify(event) });
    const next = { ...event, opportunityId: 'day-1796401800000' };
    store.reserve(next, 'session');
    expect(store.wake(next.opportunityId)?.admission).toBe('pending');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
