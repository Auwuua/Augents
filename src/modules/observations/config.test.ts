import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const target = (id: string) => ({
  augentId: 'ag-' + id,
  messagingGroupId: 'mg-' + id,
  sessionId: 'sess-' + id,
  ownerUserId: 'slack:OWNER',
  platformId: 'slack:D' + id.toUpperCase(),
  instance: 'slack',
});
let dir: string;
beforeEach(() => {
  vi.resetModules();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-routes-'));
  fs.writeFileSync(path.join(dir, '.env'), '');
  fs.writeFileSync(
    path.join(dir, 'observations-settings.json'),
    JSON.stringify({
      routineWindows: {
        friend: { windowStart: '19:00', windowEnd: '22:00' },
      },
    }),
  );
  vi.stubEnv('NANOCLAW_DEPLOYMENT_ROOT', dir);
  vi.stubEnv('NANOCLAW_OBSERVATIONS_CONFIG', 'observation-wiring.json');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
function setRoutes(value: unknown) {
  fs.writeFileSync(path.join(dir, 'observation-wiring.json'), JSON.stringify(value));
}
it('supports a pure periodic install without ATL, sleep IDs or a caretaker account', async () => {
  setRoutes({ routineTargets: [{ ruleId: 'friend', target: target('b') }] });
  const { observationsConfig, observationRoutes } = await import('./config.js');
  expect(observationsConfig()).toBe(null);
  const [route] = observationRoutes();
  expect(route).toMatchObject({ ruleId: 'friend', target: target('b'), calendarAuthorized: false, sleepTypeIds: [] });
  expect(route!.readSettings().routineWindows?.friend.intervalMinutes).toBe(30);
});
it.each(['augentId', 'messagingGroupId', 'sessionId', 'platformId'] as const)(
  'rejects sharing a caretaker %s with the friend',
  async (field) => {
    const a = target('a'),
      b = { ...target('b'), [field]: a[field] };
    setRoutes({ target: a, sleepTypeIds: ['sleep'], routineTargets: [{ ruleId: 'friend', target: b }] });
    expect((await import('./config.js')).observationRoutes).toThrow('overlapping');
  },
);

it('does not turn off the friend when caretaker checks are disabled', async () => {
  setRoutes({
    target: target('a'),
    sleepTypeIds: ['sleep'],
    scheduleEnabled: false,
    routineTargets: [{ ruleId: 'friend', target: target('b') }],
  });
  const { observationRoutes } = await import('./config.js');
  expect(observationRoutes().map((r) => r.scheduleEnabled !== false)).toEqual([false, true]);
});

it('exposes the controller only to enabled original routes; calendar and next-check edits are separate', async () => {
  const a = target('a'),
    b = target('b');
  setRoutes({
    target: a,
    sleepTypeIds: ['sleep'],
    routineTargets: [{ ruleId: 'friend', target: b, controllerEnabled: true }],
  });
  const { observationsControllerEnabled } = await import('./config.js');
  expect(observationsControllerEnabled(a.augentId, a.sessionId)).toBe(false);
  expect(observationsControllerEnabled(b.augentId, a.sessionId)).toBe(false);
  expect(observationsControllerEnabled(b.augentId, b.sessionId)).toBe(true);
});

it('preserves per-route quota and allows independent tools when routine scheduling is disabled', async () => {
  const a = target('a'),
    b = target('b'),
    c = target('c');
  setRoutes({
    target: a,
    sleepTypeIds: ['sleep'],
    quota: { minimumRemainingPercent: 2 },
    routineTargets: [
      { ruleId: 'friend', target: b, scheduleEnabled: false, quota: { minimumRemainingPercent: 5 }, leanCodex: true },
      { ruleId: 'none', target: c, scheduleEnabled: false, quota: null },
    ],
  });
  const { observationRoute, observationsConfig } = await import('./config.js');
  expect(observationsConfig()?.quota?.minimumRemainingPercent).toBe(2);
  expect(observationRoute(b.augentId, b.sessionId)).toMatchObject({
    scheduleEnabled: false,
    quota: { minimumRemainingPercent: 5 },
    leanCodex: true,
  });
  expect(observationRoute(c.augentId, c.sessionId)?.quota).toBeUndefined();
  expect(observationRoute(b.augentId, a.sessionId)).toBeUndefined();
});

it.each([false, true])(
  'checks generated observation wiring against active compiled routes (stale=%s)',
  async (stale) => {
    const a = { ...target('a'), ownerUserId: 'slack:UOWNER', instance: 'slack-a' };
    const b = { ...target('b'), ownerUserId: 'slack:UOWNER', instance: 'slack-b' };
    const manifestRoute = (id: string, target: typeof a, observationMode: string) => ({
      id,
      target,
      observationMode,
      features: {
        augent_notes: true,
        nanoclaw_memory: false,
        self_awaken: true,
        workspace: false,
        sync_files: false,
        atl: observationMode === 'caretaker',
        calendar: false,
        web_search: 'provider',
      },
      paths: {
        notes: path.join(dir, id, 'note'),
        manifest: path.join(dir, id, 'manifest'),
        output: path.join(dir, id, 'export'),
      },
      modelParams: {},
    });
    fs.writeFileSync(
      path.join(dir, 'augents-host.json'),
      JSON.stringify({
        routes: [
          manifestRoute('AugentA', a, 'caretaker'),
          ...(!stale ? [manifestRoute('AugentB', b, 'periodic')] : []),
        ],
      }),
    );
    vi.stubEnv('NANOCLAW_AUGENTS_CONFIG', 'augents-host.json');
    setRoutes({ target: a, sleepTypeIds: ['sleep'], routineTargets: [{ ruleId: 'AugentB', target: b, quota: null }] });
    const { observationRoutes } = await import('./config.js');
    if (stale) expect(observationRoutes).toThrow('does not match');
    else expect(observationRoutes()).toHaveLength(2);
  },
);
