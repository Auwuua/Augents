/** Real Host startup orchestration, fake gateway/Slack transports, no Docker. */
import { expect, it, vi } from 'vitest';
import type { ChannelSetup } from './channels/adapter.js';

const hooks = vi.hoisted(() => ({
  poll: vi.fn(),
  acceptLive: vi.fn(),
  close: vi.fn(),
  adopted: vi.fn(),
  routes: [{ target: { instance: 'slack-test' } }, { target: { instance: 'slack-friend' } }],
  friendPoll: vi.fn(),
  friendAccept: vi.fn(),
}));
vi.mock('./modules/slack-dm-recovery/host.js', () => ({
  createSlackDmRecovery: (_file: string, target: { instance: string }) => ({
    instance: target.instance,
    acceptsLive: (instance: string) => instance === target.instance,
    poll: target.instance === 'slack-test' ? hooks.poll : hooks.friendPoll,
    acceptLive: target.instance === 'slack-test' ? hooks.acceptLive : hooks.friendAccept,
    close: hooks.close,
  }),
}));
vi.mock('./augent-route-policy.js', () => ({
  configuredAugentRoutes: () => hooks.routes,
  augentRoute: () => undefined,
}));
vi.mock('./config.js', () => ({ CENTRAL_DB_PATH: '/no-real-deployment' }));
vi.mock('./db/connection.js', () => ({ initDb: async () => ({ dialect: 'sqlite' }), closeDb: vi.fn() }));
vi.mock('./db/migrations/index.js', () => ({ runMigrations: vi.fn() }));
vi.mock('./modules/observations/config.js', () => ({ observationRoutes: () => [], observationsConfig: () => null }));
vi.mock('./circuit-breaker.js', () => ({ enforceStartupBackoff: vi.fn(), resetCircuitBreaker: vi.fn() }));
vi.mock('./upgrade-state.js', () => ({ enforceUpgradeTripwire: vi.fn() }));
vi.mock('./backfill-container-configs.js', () => ({ backfillContainerConfigs: vi.fn() }));
vi.mock('./container-runner.js', () => ({
  adoptRunningSessions: hooks.adopted,
  refreshStaleGroupImages: vi.fn(),
  abortGatewaySessionObservers: vi.fn(),
  stopGatewaySessionsForUnavailability: vi.fn(),
  resumeGatewaySessionAdmission: vi.fn(),
}));
vi.mock('./drivers/index.js', () => ({ getSessionDriver: () => ({}) }));
vi.mock('./delivery.js', () => ({
  startActiveDeliveryPoll: vi.fn(),
  startSweepDeliveryPoll: vi.fn(),
  setDeliveryAdapter: vi.fn(),
  stopDeliveryPolls: vi.fn(),
}));
vi.mock('./host-instance.js', () => ({ startHostInstanceLease: vi.fn(), stopHostInstanceLease: vi.fn() }));
vi.mock('./host-sweep.js', () => ({ startHostSweep: vi.fn(), stopHostSweep: vi.fn() }));
vi.mock('./gateway-approval-coordinator.js', () => ({
  startGatewayApprovalCoordinator: vi.fn(),
  stopGatewayApprovalCoordinator: vi.fn(),
}));
vi.mock('./gateway-availability.js', () => ({ startGatewayAvailabilityMonitor: vi.fn() }));
vi.mock('./router.js', () => ({ routeInbound: vi.fn() }));
vi.mock('./channels/index.js', () => ({}));
vi.mock('./modules/index.js', () => ({}));
vi.mock('./cli/commands/index.js', () => ({}));
vi.mock('./cli/delivery-action.js', () => ({}));
vi.mock('./augent-notes-delivery.js', () => ({}));
vi.mock('./augent-files-delivery.js', () => ({}));
vi.mock('./augent-atl-host.js', () => ({}));
vi.mock('./augent-calendar-host.js', () => ({}));
vi.mock('./augent-workspace-delete-host.js', () => ({}));
vi.mock('./cli/socket-server.js', () => ({ startCliServer: vi.fn(), stopCliServer: vi.fn() }));

it('starts both enabled histories independently while one socket is blocked and routes each callback', async () => {
  let adopted!: () => void;
  let connectionOpened!: () => void;
  let routed!: () => void;
  hooks.adopted.mockReturnValue(
    new Promise<void>((resolve) => {
      adopted = resolve;
    }),
  );
  hooks.acceptLive.mockReturnValue(
    new Promise<void>((resolve) => {
      routed = resolve;
    }),
  );
  const socketBlocked = new Promise<void>((resolve) => {
    connectionOpened = resolve;
  });
  const { getChannelAdapterExact, registerChannelAdapter, startChannelAdapter, teardownChannelAdapters } =
    await import('./channels/channel-registry.js');
  let setup: ChannelSetup | undefined;
  let friendSetup: ChannelSetup | undefined;
  registerChannelAdapter('slack-test', {
    factory: () => ({
      name: 'slack-test',
      channelType: 'slack',
      instance: 'slack-test',
      supportsThreads: true,
      async setup(config) {
        setup = config;
        await socketBlocked;
      },
      async teardown() {},
      isConnected() {
        return false;
      },
      async deliver() {
        throw new Error('No real Slack send');
      },
    }),
  });
  registerChannelAdapter('slack-friend', {
    factory: () => ({
      name: 'slack-friend',
      channelType: 'slack',
      instance: 'slack-friend',
      supportsThreads: true,
      async setup(config) {
        friendSetup = config;
      },
      async teardown() {},
      isConnected: () => true,
      async deliver() {
        throw new Error('No real Slack send');
      },
    }),
  });
  vi.stubEnv('NANOCLAW_SLACK_DM_RECOVERY_CONFIG', 'synthetic-only.json');
  const signalListeners = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') };
  try {
    await import('./index.js');
    await vi.waitFor(() => expect(hooks.adopted).toHaveBeenCalledOnce());
    const callback = setup!.onInbound('slack:DFIXTURE', null, {
      id: '1797289600.000000',
      kind: 'chat-sdk',
      timestamp: '2026-12-14T00:00:00.000Z',
      content: {},
    });
    expect(callback).toBeInstanceOf(Promise);
    expect(hooks.acceptLive).not.toHaveBeenCalled();
    adopted();
    await vi.waitFor(() => expect(hooks.poll).toHaveBeenCalledOnce());
    expect(hooks.friendPoll).toHaveBeenCalledOnce();
    const friendMessage = {
      id: '1797289601.000000',
      kind: 'chat-sdk' as const,
      timestamp: '2026-12-14T00:00:01.000Z',
      content: {},
    };
    await friendSetup!.onInbound('slack:DFRIEND', null, friendMessage);
    expect(hooks.friendAccept).toHaveBeenCalledExactlyOnceWith(friendMessage);
    expect(getChannelAdapterExact('slack-test')).toBeUndefined();
    let done = false;
    const completion = callback!.then(() => {
      done = true;
    });
    await vi.waitFor(() => expect(hooks.acceptLive).toHaveBeenCalledOnce());
    expect(done).toBe(false);
    routed();
    await completion;
    connectionOpened();
    await startChannelAdapter('slack-test');
    expect(getChannelAdapterExact('slack-test')).toBeDefined();
  } finally {
    adopted();
    routed();
    connectionOpened();
    await teardownChannelAdapters();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      for (const listener of process.listeners(signal)) {
        if (!signalListeners[signal].includes(listener)) process.removeListener(signal, listener);
      }
    }
    vi.unstubAllEnvs();
  }
});
