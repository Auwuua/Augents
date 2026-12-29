/**
 * NanoClaw — main entry point.
 *
 * Thin orchestrator: init DB, run migrations, start channel adapters,
 * start delivery polls, start sweep, handle shutdown.
 */
import { backfillContainerConfigs } from './backfill-container-configs.js';
import { CENTRAL_DB_PATH } from './config.js';
import { enforceStartupBackoff, resetCircuitBreaker } from './circuit-breaker.js';
import {
  abortGatewaySessionObservers,
  adoptRunningSessions,
  refreshStaleGroupImages,
  resumeGatewaySessionAdmission,
  stopGatewaySessionsForUnavailability,
} from './container-runner.js';
import { closeDb, initDb } from './db/connection.js';
import { runMigrations } from './db/migrations/index.js';
import { getSessionDriver } from './drivers/index.js';
import { startActiveDeliveryPoll, startSweepDeliveryPoll, setDeliveryAdapter, stopDeliveryPolls } from './delivery.js';
import { startHostInstanceLease, stopHostInstanceLease } from './host-instance.js';
import { startHostSweep, stopHostSweep } from './host-sweep.js';
import { startHostModules, stopHostModules } from './host-lifecycle.js';
import { startGatewayApprovalCoordinator, stopGatewayApprovalCoordinator } from './gateway-approval-coordinator.js';
import { startGatewayAvailabilityMonitor } from './gateway-availability.js';
import { getGatewayProvider } from './gateway-providers/index.js';
import { routeInbound } from './router.js';
import { log } from './log.js';
import { enforceUpgradeTripwire } from './upgrade-state.js';
import { selfWakeEnabled } from './augent-tool-policy.js';
import { observationRoutes } from './modules/observations/config.js';
import { configuredAugentRoutes } from './augent-route-policy.js';
import type { createSlackDmRecovery } from './modules/slack-dm-recovery/host.js';

// Response registry lives in response-registry.ts to break the
// circular import cycle: src/index.ts imports src/modules/index.js for side
// effects, and the modules call registerResponseHandler at top level — which
// would hit a TDZ error if the array lived here.
import { dispatchResponse } from './response-registry.js';

const hostAbortController = new AbortController();

// Channel barrel — each enabled channel self-registers on import.
// Channel skills uncomment lines in channels/index.ts to enable them.
import './channels/index.js';

// Modules barrel — imports registration modules, including the singular
// mailbox composition slot. Imported for side effects.
import './modules/index.js';

// CLI command barrel — populates the `ncl` registry before the CLI server
// accepts connections.
import './cli/commands/index.js';
import './cli/delivery-action.js';
import './augent-notes-delivery.js';
import './augent-files-delivery.js';
import './augent-atl-host.js';
import './augent-calendar-host.js';
import './augent-workspace-delete-host.js';
import { startCliServer, stopCliServer } from './cli/socket-server.js';

import type { ChannelAdapter, ChannelSetup } from './channels/adapter.js';
import {
  initChannelAdapters,
  teardownChannelAdapters,
  createChannelDeliveryAdapter,
} from './channels/channel-registry.js';

let stopGatewayAvailabilityMonitor: (() => void) | undefined;
const slackRecoveries: ReturnType<typeof createSlackDmRecovery>[] = [];

async function main(): Promise<void> {
  log.info('NanoClaw starting');

  // A present compiled manifest is authoritative, not a hint. Validate it
  // before starting adapters or falling back to any legacy permissions.
  const compiledRoutes = configuredAugentRoutes();
  const obsRoutes = observationRoutes();

  // 0. Circuit breaker — backoff on rapid restarts
  await enforceStartupBackoff();

  // 0.5 Upgrade tripwire — refuse to start if this install was updated
  // outside the sanctioned path (raw `git pull` instead of /update-nanoclaw).
  enforceUpgradeTripwire();

  // Select once and fail before serving if the configured package is absent.
  const gatewayProvider = getGatewayProvider();

  // 1. Init central DB
  const db = await initDb(CENTRAL_DB_PATH, { role: 'host' });
  await runMigrations(db, undefined, { mode: 'auto' });
  log.info('Central DB ready', { dialect: db.dialect });

  // 1b. Backfill container_configs from legacy container.json files.
  // Idempotent — skips groups that already have a config row.
  if (db.dialect === 'sqlite') await backfillContainerConfigs();
  else log.info('Skipping local container.json backfill for non-local central DB');

  // Prepare the runtime; inbound routing waits until approval health and adoption are ready.
  await getSessionDriver().ensureReady?.();
  await startHostInstanceLease();
  let releaseInbound!: () => void;
  const inboundReady = new Promise<void>((resolve) => {
    releaseInbound = resolve;
  });

  // Recovery is opt-in and independent of observations and model providers.
  const recoveryFile = process.env.NANOCLAW_SLACK_DM_RECOVERY_CONFIG;
  if (recoveryFile) {
    const { createSlackDmRecovery } = await import('./modules/slack-dm-recovery/host.js');
    // Independent histories and cursors; failure in one route does not
    // block recovery of the other routes.
    for (const route of compiledRoutes ?? [undefined]) {
      try {
        slackRecoveries.push(createSlackDmRecovery(recoveryFile, route?.target));
        // eslint-disable-next-line no-catch-all/no-catch-all -- optional recovery must not disable the normal channel
      } catch (err) {
        log.warn('Slack DM recovery unavailable; normal channel setup remains enabled', {
          error: (err as Error)?.name,
        });
      }
    }
  }

  // 2. Channel adapters
  await initChannelAdapters(
    (adapter: ChannelAdapter): ChannelSetup => {
      return {
        onInbound(platformId, threadId, message) {
          const instance = adapter.instance ?? adapter.channelType;
          const recovery = slackRecoveries.find((candidate) =>
            candidate.acceptsLive(instance, platformId, threadId, message),
          );
          if (recovery) {
            return inboundReady
              .then(() => recovery.acceptLive(message))
              .catch((err) => {
                log.error('Failed to route recoverable Slack DM', { error: (err as Error)?.name });
                throw err;
              });
          }
          inboundReady
            .then(() =>
              routeInbound({
                channelType: adapter.channelType,
                // The one host-side stamping seam: adapters stay instance-blind,
                // the host stamps the receiving instance on every inbound event.
                instance,
                platformId,
                threadId,
                message: {
                  id: message.id,
                  kind: message.kind,
                  content: JSON.stringify(message.content),
                  timestamp: message.timestamp,
                  isMention: message.isMention,
                  isGroup: message.isGroup,
                },
              }),
            )
            .catch((err) => {
              log.error('Failed to route inbound message', { channelType: adapter.channelType, err });
            });
        },
        onInboundEvent(event) {
          inboundReady
            .then(() => routeInbound(event))
            .catch((err) => {
              log.error('Failed to route inbound event', {
                sourceAdapter: adapter.channelType,
                targetChannelType: event.channelType,
                err,
              });
            });
        },
        onMetadata(platformId, name, isGroup) {
          log.info('Channel metadata discovered', {
            channelType: adapter.channelType,
            platformId,
            name,
            isGroup,
          });
        },
        onAction(questionId, selectedOption, userId, address) {
          return dispatchResponse({
            questionId,
            value: selectedOption,
            userId,
            channelType: adapter.channelType,
            instance: address?.instance ?? adapter.instance ?? adapter.channelType,
            messageId: address?.messageId,
            platformId: address?.platformId ?? '',
            threadId: address?.threadId ?? null,
          });
        },
      };
    },
    slackRecoveries.map((recovery) => recovery.instance),
  );

  // 3. Delivery adapter bridge — dispatches to channel adapters by EXACT
  // registry key (instance ?? channelType): a named instance with an
  // offline adapter is never rerouted through a sibling bot. See
  // createChannelDeliveryAdapter in channels/channel-registry.ts.
  const deliveryAdapter = createChannelDeliveryAdapter();
  setDeliveryAdapter(deliveryAdapter);

  // 4. Core starts the selected gateway's normalized approval subscription
  // only after persistence and delivery are ready.
  await startGatewayApprovalCoordinator(gatewayProvider, deliveryAdapter, stopGatewaySessionsForUnavailability, {
    onAvailable: resumeGatewaySessionAdmission,
    waitUntilReady: true,
  });
  stopGatewayAvailabilityMonitor = await startGatewayAvailabilityMonitor(
    gatewayProvider,
    stopGatewaySessionsForUnavailability,
    resumeGatewaySessionAdmission,
  );
  await adoptRunningSessions();

  // 6. Start registered host modules. Imports only registered callbacks; the
  // actual work begins here, after DB + delivery are ready and before polls.
  if (obsRoutes.length) {
    await import('./modules/observations/host.js');
    if (obsRoutes.some((route) => route.controllerEnabled)) await import('./observations-controller-host.js');
    if (obsRoutes.some(({ target }) => selfWakeEnabled(target.augentId, target.sessionId)))
      await import('./modules/self-wake/host.js');
  }
  await startHostModules({ db, deliveryAdapter, signal: hostAbortController.signal });
  releaseInbound();

  // 6. Start delivery polls
  startActiveDeliveryPoll();
  startSweepDeliveryPoll();
  log.info('Delivery polls started');

  // 8. Start host sweep
  startHostSweep();
  log.info('Host sweep started');

  // 9. Start the `ncl` CLI socket server (data/ncl.sock).
  await startCliServer();

  log.info('NanoClaw running');
  for (const recovery of slackRecoveries) void recovery.poll();

  // In the background, one group at a time: after an update the agent image is
  // new but groups with extra packages still run images built on the old one.
  void refreshStaleGroupImages();
}

/** Graceful shutdown. */
async function shutdown(signal: string): Promise<void> {
  log.info('Shutdown signal received', { signal });
  hostAbortController.abort();
  await Promise.all(slackRecoveries.map((recovery) => recovery.close()));
  stopGatewayAvailabilityMonitor?.();
  await stopGatewayApprovalCoordinator();
  await abortGatewaySessionObservers();
  await stopHostModules();
  // Stamp the durable stop before the DB closes below.
  await stopHostInstanceLease();
  stopDeliveryPolls();
  stopHostSweep();
  await stopCliServer();
  try {
    await teardownChannelAdapters();
  } finally {
    await closeDb();
    // Always reset on graceful shutdown — even if teardown threw, we got here
    // via SIGTERM/SIGINT, not a crash, so the next start shouldn't be counted
    // as one.
    resetCircuitBreaker();
    process.exit(0);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch((err) => {
  log.fatal('Startup failed', { err });
  process.exit(1);
});
