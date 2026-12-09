import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session } from './types.js';

const fixture = vi.hoisted(() => ({
  path: '', spawn: vi.fn(), write: vi.fn(), attest: vi.fn().mockResolvedValue(true),
}));
vi.mock('node:child_process', () => ({ spawn: fixture.spawn }));
vi.mock('./config.js', async () => {
  fixture.path = fs.mkdtempSync(path.join(os.tmpdir(), 'augent-atl-host-test-'));
  return { DATA_DIR: fixture.path };
});
vi.mock('./delivery.js', () => ({ registerDeliveryAction: vi.fn() }));
vi.mock('./env.js', () => ({ readEnvFile: () => ({ ATL_TOKEN: 'fixture-only-token' }) }));
vi.mock('./session-manager.js', () => ({ writeSessionMessage: fixture.write }));
vi.mock('./modules/observations/host.js', () => ({ originalDM: fixture.attest }));
vi.mock('./modules/observations/config.js', () => ({
  observationsConfig: () => ({ target: { augentId: 'fixture-group', sessionId: 'fixture-session' } }),
}));
import { handleAugentAtl } from './augent-atl-host.js';

const bound = { id: 'fixture-session', agent_group_id: 'fixture-group' } as Session;
const request = (name: string, n: number) => ({
  name, args: { example: true }, requestedAt: Date.now(), requestId: 'atl-00000000-0000-4000-8000-00000000000' + n,
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(fixture.path, { recursive: true, force: true }); });

it('enforces the five-tool allowlist and exact session, and never retries a claimed log write', async () => {
  vi.stubEnv('NANOCLAW_AUGENT_ATL', '1');
  vi.stubEnv('NANOCLAW_AUGENT_ATL_GROUP_ID', bound.agent_group_id);
  vi.stubEnv('NANOCLAW_AUGENT_ATL_SESSION_ID', bound.id);
  fixture.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    child.stdin.resume();
    child.stdin.once('end', () => {
      child.stdout.write(JSON.stringify({ content: [{ type: 'text', text: 'fixture confirmed' }], isError: false }));
      child.emit('close', 0);
    });
    return child;
  });
  await handleAugentAtl(request('start_activity', 1), bound);
  await handleAugentAtl(request('get_current_status', 2), { ...bound, id: 'other' });
  expect(fixture.spawn).not.toHaveBeenCalled();

  const write = request('log_interval', 3);
  await handleAugentAtl(write, bound);
  await handleAugentAtl(write, bound);
  expect(fixture.spawn).toHaveBeenCalledTimes(1);
  expect(fixture.spawn.mock.calls[0]?.[2]?.env).toEqual({ ATL_TOKEN: 'fixture-only-token' });
  const frames = fixture.write.mock.calls.map(call => JSON.parse(call[2].content).frame.result);
  expect(frames[2]).toMatchObject({ isError: false });
  expect(frames[3]).toMatchObject({ isError: true });
});
