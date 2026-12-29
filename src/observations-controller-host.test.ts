import { beforeEach, expect, test, vi } from 'vitest';

import type { Session } from './types.js';

const boundary = vi.hoisted(() => ({
  registered: new Map<string, unknown>(),
  run: vi.fn(),
  write: vi.fn(),
}));

vi.mock('./delivery.js', () => ({
  registerDeliveryAction: (name: string, handler: unknown) => boundary.registered.set(name, handler),
}));
vi.mock('./modules/observations/host.js', () => ({ runObservationsController: boundary.run }));
vi.mock('./session-manager.js', () => ({ writeSessionMessage: boundary.write }));

import { handleObservationsController } from './observations-controller-host.js';

const session = { id: 'calling-session', agent_group_id: 'calling-group' } as Session;
const requestId = 'obsctl-00000000-0000-4000-8000-000000000001';

beforeEach(() => {
  boundary.run.mockReset();
  boundary.write.mockReset();
});

test('routes bridge ingress and replies by host-attested session only', async () => {
  expect(boundary.registered.get('observations_controller_tool')).toBe(handleObservationsController);
  const data = { intervalMinutes: 30 };
  boundary.run.mockResolvedValue(data);
  const args = { intervalMinutes: 30 };
  await handleObservationsController(
    { requestId, name: 'update_obs_settings', args, sessionId: 'forged-session', augentId: 'forged-group' },
    session,
  );
  expect(boundary.run).toHaveBeenCalledExactlyOnceWith(session, 'update_obs_settings', args);
  expect(boundary.write).toHaveBeenCalledExactlyOnceWith(
    'calling-group',
    'calling-session',
    expect.objectContaining({
      id: 'cli-resp-' + requestId,
      kind: 'system',
      trigger: false,
    }),
  );
  expect(JSON.parse(boundary.write.mock.calls[0]![2].content)).toEqual({
    type: 'cli_response', requestId, frame: { data },
  });
});

test('rejects malformed correlation IDs without calling the controller', async () => {
  for (const invalid of [undefined, '', 'obsctl-abc', requestId + '/sibling']) {
    await handleObservationsController({ requestId: invalid, name: 'get_obs_settings', args: {} }, session);
  }
  expect(boundary.run).not.toHaveBeenCalled();
  expect(boundary.write).not.toHaveBeenCalled();
});

test('returns a useful error without disclosing Host failures', async () => {
  boundary.run.mockRejectedValue(new Error('private internal state'));
  await handleObservationsController({ requestId, name: 'get_obs_settings', args: {} }, session);
  const { frame } = JSON.parse(boundary.write.mock.calls[0]![2].content);
  expect(frame.data).toMatchObject({ error: 'unavailable', message: expect.stringContaining('before retrying') });
  expect(JSON.stringify(frame)).not.toContain('private internal state');
});
