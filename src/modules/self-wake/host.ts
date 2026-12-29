import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getChannelAdapterExact } from '../../channels/channel-registry.js';
import { DATA_DIR } from '../../config.js';
import { registerDeliveryAction } from '../../delivery.js';
import { getGatewayProvider } from '../../gateway-providers/index.js';
import { unguarded } from '../../guard/index.js';
import { onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { log } from '../../log.js';
import { codexQuotaDecision } from '../../observations/quota.js';
import { sessionDir, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { observationRoutes, type ObservationsConfig } from '../observations/config.js';
import { selfWakeEnabled } from '../../augent-tool-policy.js';
import { originalDM } from '../observations/host.js';
import { openWakeQueue, wakePacket, type WakeQueue } from './queue.js';

const retryDelay = 60_000;
const wakePrefix = 'augents-self-awaken:';

function inboxContains(session: Session, id: string) {
  const file = path.join(sessionDir(session.agent_group_id, session.id), 'inbound.db');
  if (!fs.existsSync(file)) return false;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return Boolean(db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(id));
  } finally {
    db.close();
  }
}

export async function enqueueDueWake(queue: WakeQueue, config: ObservationsConfig, signal: AbortSignal) {
  const { target } = config;
  const row = queue.due(target.sessionId, Date.now());
  if (!row) return;
  const id = wakePrefix + row.id;
  const address = await originalDM(target);
  if (signal.aborted) return;
  if (!address) {
    queue.defer(row.session, row.id, Date.now() + retryDelay);
    return;
  }
  // Reconcile the same durable id first, including a crash after mailbox insertion.
  if (inboxContains(address.session, id)) {
    queue.settle(row.session, row.id, 'enqueued');
    return;
  }
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    queue.settle(row.session, row.id, 'expired');
    return;
  }
  if (!getChannelAdapterExact(address.instance)?.isConnected()) {
    queue.defer(row.session, row.id, Date.now() + retryDelay);
    return;
  }
  if (config.quota) {
    const provider = getGatewayProvider();
    const window = await provider.readCodexQuota?.(target.augentId, config.quota.proxyHost).catch(() => undefined);
    const quota = codexQuotaDecision(window, Date.now(), config.quota.minimumRemainingPercent);
    if (quota.status !== 'available') {
      queue.defer(row.session, row.id, quota.retryAt);
      return;
    }
  }
  if (signal.aborted) return;
  const now = Date.now();
  if (row.expires_at !== null && now >= row.expires_at) {
    queue.settle(row.session, row.id, 'expired');
    return;
  }
  const timezone = config.readSettings().timezone;
  if (!queue.claim(row.session, row.id, now)) return;
  try {
    await writeSessionMessage(target.augentId, row.session, {
      id,
      kind: 'webhook',
      timestamp: new Date(now).toISOString(),
      platformId: address.group.platform_id,
      channelType: 'slack',
      content: JSON.stringify(wakePacket(row, now, timezone)),
    });
    // writeSessionMessage already requests the host's mailbox reconcile.
    queue.settle(row.session, row.id, 'enqueued');
  } catch {
    queue.defer(row.session, row.id, Date.now() + retryDelay);
    log.warn('Self-awaken mailbox write will be retried');
  }
}

interface Runtime {
  config: ObservationsConfig;
  queue: WakeQueue;
  timer: NodeJS.Timeout;
  running?: Promise<void>;
}
const runtimes = new Map<string, Runtime>();
let sharedQueue: WakeQueue | undefined;

export async function handleSelfWakeRequest(content: Record<string, unknown>, session: Session) {
  const { requestId, operation, args } = content;
  if (typeof requestId !== 'string' || !/^wake-[a-f0-9-]{36}$/.test(requestId)) return;
  const current = runtimes.get(session.id);
  const input = args as Record<string, unknown> | undefined;
  let frame: { ok: true; data: unknown } | { ok: false; error: string };
  try {
    const target = current?.config.target;
    if (
      !target ||
      session.id !== target.sessionId ||
      session.agent_group_id !== target.augentId ||
      !(await originalDM(target))
    ) {
      frame = { ok: false, error: 'Self-awaken is not enabled for this session.' };
    } else if (runtimes.get(session.id) !== current || !selfWakeEnabled(session.agent_group_id, session.id)) {
      frame = { ok: false, error: 'Self-awaken is not available right now.' };
    } else if (operation === 'schedule' && input && typeof input === 'object' && !Array.isArray(input)) {
      frame = { ok: true, data: current!.queue.schedule(session.id, requestId, input, Date.now()) };
    } else if (operation === 'list') {
      frame = { ok: true, data: current!.queue.list(session.id, Date.now()) };
    } else if (operation === 'cancel' && typeof input?.id === 'string') {
      frame = { ok: true, data: current!.queue.cancel(session.id, input.id, Date.now()) };
    } else {
      frame = { ok: false, error: 'Invalid self-awaken request.' };
    }
  } catch (error) {
    frame = { ok: false, error: error instanceof RangeError ? error.message : 'Self-awaken queue unavailable.' };
  }
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: 'cli-resp-' + requestId,
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'cli_response', requestId, frame }),
    trigger: false,
  });
}

registerDeliveryAction(
  'augents_self_wake_request',
  handleSelfWakeRequest,
  unguarded('transport envelope; queue access is checked against the enabled, currently bound private session'),
);

onHostStart(({ signal }) => {
  const configs = observationRoutes().filter(({ target }) => selfWakeEnabled(target.augentId, target.sessionId));
  if (!configs.length) return;
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const queue = openWakeQueue(path.join(DATA_DIR, 'augents-self-wake.sqlite'));
  sharedQueue = queue;
  for (const config of configs) {
    const { sessionId } = config.target;
    const timer = setInterval(() => {
      const current = runtimes.get(sessionId);
      if (!current || current.running || signal.aborted) return;
      current.running = enqueueDueWake(queue, config, signal)
        .catch(() => log.warn('Self-awaken queue check failed'))
        .finally(() => {
          current.running = undefined;
        });
    }, 1000).unref();
    runtimes.set(sessionId, { config, queue, timer });
  }
});
onHostShutdown(async () => {
  const running = [...runtimes.values()];
  runtimes.clear();
  const queue = sharedQueue;
  sharedQueue = undefined;
  for (const current of running) clearInterval(current.timer);
  await Promise.all(running.map((current) => current.running));
  queue?.close();
});
