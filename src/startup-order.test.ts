import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  adopted: false,
  approvalReady: false,
  releaseAdoption: undefined as (() => void) | undefined,
  routeInbound: vi.fn(),
  startChannels: vi.fn(),
  ready: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('./backfill-container-configs.js', () => ({ backfillContainerConfigs: vi.fn() }));
vi.mock('./config.js', () => ({ CENTRAL_DB_PATH: ':memory:' }));
vi.mock('./modules/observations/host.js', () => ({}));
vi.mock('./circuit-breaker.js', () => ({ enforceStartupBackoff: vi.fn(), resetCircuitBreaker: vi.fn() }));
vi.mock('./upgrade-state.js', () => ({ enforceUpgradeTripwire: vi.fn() }));
vi.mock('./db/connection.js', () => ({ initDb: async () => ({ dialect: 'sqlite' }), closeDb: vi.fn() }));
vi.mock('./db/migrations/index.js', () => ({ runMigrations: vi.fn() }));
vi.mock('./drivers/index.js', () => ({ getSessionDriver: () => ({ ensureReady: vi.fn() }) }));
vi.mock('./container-runner.js', () => ({
  adoptRunningSessions: async () => {
    expect(state.approvalReady).toBe(true);
    await new Promise<void>((resolve) => {
      state.releaseAdoption = resolve;
    });
    state.adopted = true;
  },
  abortGatewaySessionObservers: vi.fn(),
  refreshStaleGroupImages: vi.fn(async () => {}),
  resumeGatewaySessionAdmission: vi.fn(),
  stopGatewaySessionsForUnavailability: vi.fn(),
}));
vi.mock('./host-instance.js', () => ({ startHostInstanceLease: vi.fn(), stopHostInstanceLease: vi.fn() }));
vi.mock('./gateway-providers/index.js', () => ({ getGatewayProvider: () => ({}), resetGatewayProvider: vi.fn() }));
vi.mock('./gateway-availability.js', () => ({
  startGatewayAvailabilityMonitor: async () => {
    expect(state.approvalReady).toBe(true);
  },
}));
vi.mock('./gateway-approval-coordinator.js', () => ({
  startGatewayApprovalCoordinator: async (
    _provider: unknown,
    _delivery: unknown,
    _unavailable: unknown,
    options: { waitUntilReady?: boolean },
  ) => {
    expect(options.waitUntilReady).toBe(true);
    state.approvalReady = true;
  },
  stopGatewayApprovalCoordinator: vi.fn(),
}));
vi.mock('./delivery.js', () => ({
  startActiveDeliveryPoll: vi.fn(),
  startSweepDeliveryPoll: vi.fn(),
  setDeliveryAdapter: vi.fn(),
  stopDeliveryPolls: vi.fn(),
}));
vi.mock('./host-sweep.js', () => ({ startHostSweep: vi.fn(), stopHostSweep: vi.fn() }));
vi.mock('./host-lifecycle.js', () => ({ startHostModules: vi.fn(), stopHostModules: vi.fn() }));
vi.mock('./router.js', () => ({ routeInbound: state.routeInbound }));
vi.mock('./response-registry.js', () => ({ getResponseHandlers: () => [] }));
vi.mock('./channels/index.js', () => ({}));
vi.mock('./modules/index.js', () => ({}));
vi.mock('./cli/commands/index.js', () => ({}));
vi.mock('./cli/delivery-action.js', () => ({}));
// Keep unrelated tool registrations out of this Host-startup test's synthetic DB.
vi.mock('./augent-notes-delivery.js', () => ({}));
vi.mock('./augent-files-delivery.js', () => ({}));
vi.mock('./augent-atl-host.js', () => ({}));
vi.mock('./augent-calendar-host.js', () => ({}));
vi.mock('./augent-workspace-delete-host.js', () => ({}));
vi.mock('./cli/socket-server.js', () => ({ startCliServer: state.ready, stopCliServer: vi.fn() }));
vi.mock('./log.js', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: state.warn, fatal: vi.fn() } }));
vi.mock('./channels/channel-registry.js', () => ({
  createChannelDeliveryAdapter: () => ({}),
  teardownChannelAdapters: vi.fn(),
  initChannelAdapters: state.startChannels,
}));

afterEach(() => vi.restoreAllMocks());

it('finishes adoption and routes inbound with an optional Calendar file missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observations-startup-'));
  vi.stubEnv('NANOCLAW_DEPLOYMENT_ROOT', root);
  vi.stubEnv('NANOCLAW_OBSERVATIONS_CONFIG', 'observations-live.json');
  vi.stubEnv('OBSERVATIONS_SLACK_WEBHOOK', '');
  fs.writeFileSync(path.join(root, '.env'), '');
  fs.writeFileSync(path.join(root, 'observations-settings.json'), '{}');
  fs.writeFileSync(
    path.join(root, 'observations-live.json'),
    JSON.stringify({
      target: {
        augentId: 'synthetic-au',
        messagingGroupId: 'synthetic-group',
        sessionId: 'synthetic-session',
        ownerUserId: 'slack:UFIXTURE',
        platformId: 'slack:DFIXTURE',
        instance: 'fixture',
      },
      sleepTypeIds: ['sleep'],
      calendarFile: 'missing-calendar.json',
    }),
  );
  vi.spyOn(process, 'on').mockReturnValue(process);
  state.routeInbound.mockImplementation(async () => {
    expect(state.adopted).toBe(true);
  });
  state.startChannels.mockImplementation(async (setup) => {
    setup({ channelType: 'fixture' }).onInbound('chat', null, {
      id: 'message',
      kind: 'text',
      content: 'hello',
      timestamp: new Date().toISOString(),
    });
  });
  try {
    await import('./index.js');
    await vi.waitFor(() => expect(state.releaseAdoption).toBeDefined());
    expect(state.routeInbound).not.toHaveBeenCalled();
    state.releaseAdoption!();
    await vi.waitFor(() => expect(state.ready).toHaveBeenCalled());
    expect(state.routeInbound).toHaveBeenCalledOnce();
    expect(state.warn).toHaveBeenCalledWith('Observations Calendar configuration unavailable', { reason: 'missing' });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { force: true, recursive: true });
  }
});
