import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import type { ATLScheduleDecision } from './scheduler.js';

function run(fetch: string, ...args: string[]): ATLScheduleDecision[] {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      'data:text/javascript,' + encodeURIComponent(fetch),
      'src/observations/schedule-cli.ts',
      ...args,
    ],
    {
      env: { ...process.env, ATL_TOKEN: undefined },
      encoding: 'utf8',
      timeout: 10_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

it('replays two local nights through the real ATL normalizer with synthetic HTTP and calendar', () => {
  const decisions = run(
    'globalThis.fetch = () => { throw Error("unexpected external fetch") }',
    'replay',
    '--fixture',
    'docs/fixtures/atl-schedule.json',
  );
  expect(decisions).toHaveLength(14);
  const [
    regular,
    blocked,
    early,
    bedtime,
    duplicateBedtime,
    nextBedtime,
    confirmed,
    asleep,
    oldMorning,
    morning,
    ended,
    duplicateMorning,
    nextNight,
    nextMorning,
  ] = decisions;
  expect(regular).toMatchObject({ checks: { regular: 'atl_running' }, nextQueryAt: '2026-12-03T08:15:00.000Z' });
  expect(blocked).toMatchObject({
    checks: { bedtime: 'calendar_busy', regular: 'calendar_busy' },
    nextQueryAt: '2026-12-03T08:40:00.000Z',
    evidence: [],
  });
  expect(early.checks.scheduler).toBe('not_due');
  expect(bedtime).toMatchObject({
    outcome: 'wake',
    nextQueryAt: '2026-12-03T08:58:00.000Z',
    wake: {
      targetAugentId: 'synthetic-assistant',
      reason: 'bedtime_sleep_timer_missing',
      evidence: [
        {
          status: 'running',
          observedAt: '2026-12-03T08:40:00.000Z',
          source: 'atimelogger-cloud',
          eventAt: '2026-12-03T06:30:00.000Z',
        },
      ],
      uncertainty: ['atl_device_sync_unverified', 'sleep_may_be_unlogged'],
    },
  });
  expect(duplicateBedtime.wake).toBeUndefined();
  expect(nextBedtime.wake?.opportunityId).not.toBe(bedtime.wake?.opportunityId);
  expect(confirmed.checks).toEqual({ regular: 'atl_running' });
  expect(asleep.checks.scheduler).toBe('not_due');
  expect(oldMorning.checks.morning).toBeUndefined();
  expect(morning).toMatchObject({
    outcome: 'defer',
    checks: { morning: 'sleep_running' },
    nextQueryAt: '2026-12-03T16:20:00.000Z',
  });
  expect(ended.wake?.opportunityId).toBe('morning/2026-12-03');
  expect(duplicateMorning.wake).toBeUndefined();
  expect(nextNight.checks.bedtime).toBe('sleep_running');
  expect(nextMorning).toMatchObject({
    evaluatedAt: '2026-12-04T15:30:00.000Z',
    wake: {
      opportunityId: 'morning/2026-12-04',
      reason: 'morning_sleep_interval_ended',
      evidence: [{ status: 'idle' }, { status: 'found', categoryId: 'sleep', eventAt: '2026-12-04T15:12:00.000Z' }],
    },
  });
  expect(decisions.filter((decision) => decision.wake)).toHaveLength(4);
});

it('connects the live entry to the read-only deployment provider and exits watch on denied credentials', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'augents-atl-schedule-'));
  try {
    const file = path.join(root, 'config.json');
    writeFileSync(file, JSON.stringify({ timezone: 'America/Los_Angeles', sleepTypeIds: ['sleep'] }));
    writeFileSync(path.join(root, '.env'), 'ATL_TOKEN=synthetic-cli-schedule\nTZ=Asia/Tokyo\n', { mode: 0o600 });
    const fetch = `
      globalThis.fetch = async (input, init) => {
        const url = new URL(input);
        if (url.origin !== 'https://app.atimelogger.pro' || init.method !== 'GET' || init.headers.Authorization !== 'Bearer synthetic-cli-schedule')
          return new Response(null, { status: 400 });
        if (url.pathname === '/api/activities') return ACTIVITY_RESPONSE;
        if (url.pathname === '/api/types') return Response.json([]);
        return new Response(null, { status: 400 });
      };
    `;
    const args = ['--config', file, '--deployment-root', root];
    const [once] = run(
      fetch.replace(
        'ACTIVITY_RESPONSE',
        `Response.json({ activities: [{ id: 'timer', typeId: 'sleep', status: 'RUNNING' }] })`,
      ),
      'once',
      ...args,
    );
    expect(once.checks.regular).toBe('atl_running');
    expect(once.wake).toBeUndefined();
    expect(JSON.stringify(once)).not.toContain('synthetic-cli-schedule');
    const [halted] = run(fetch.replace('ACTIVITY_RESPONSE', 'new Response(null, { status: 401 })'), 'watch', ...args);
    expect(halted).toMatchObject({ outcome: 'defer', nextQueryAt: null, checks: { regular: 'atl_current_unknown' } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
