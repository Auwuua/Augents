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
  expect(route!.readSettings().routineWindows?.friend.intervalMinutes).toBe(180);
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
