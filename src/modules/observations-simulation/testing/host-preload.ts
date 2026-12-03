/** Explicit test preload for the real Host entry point. All runtime work stays in the fixture's SQLite files. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { registerSessionDriver } from '../../../drivers/driver-registry.js';
import type { SessionHandle, SessionSnapshot } from '../../../drivers/types.js';
import { registerGatewayProvider } from '../../../gateway-providers/gateway-provider-registry.js';
import { sessionMailboxPath } from '../../../mailbox/sqlite/paths.js';
import { getDeploymentRoot } from '../../../paths.js';
import { OBSERVATION_RESULT_ACTION, registerObservationsSimulation } from '../host.js';

const MODE = 'observations-fixture';

registerObservationsSimulation(() => {
  const file = path.join(getDeploymentRoot(), 'observations-simulation.json');
  if (!existsSync(file)) return undefined;
  const { assistantAugentId } = JSON.parse(readFileSync(file, 'utf8'));
  return typeof assistantAugentId === 'string' ? assistantAugentId : undefined;
});

registerGatewayProvider({
  kind: MODE,
  agentSkills: [],
  sessions: {
    async ensure() {
      return { contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' } } } };
    },
  },
  approvals: {
    async subscribe(_decide, signal) {
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  },
});

function processTasks(key: SessionHandle['key']): void {
  const inbound = new Database(sessionMailboxPath(key, 'inbound'), { readonly: true, fileMustExist: true });
  const outbound = new Database(sessionMailboxPath(key, 'outbound'), { fileMustExist: true });
  try {
    const tasks = inbound
      .prepare("SELECT id, content FROM messages_in WHERE kind = 'task' AND status = 'pending' ORDER BY seq")
      .all() as Array<{ id: string; content: string }>;
    const inputSeq = (inbound.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM messages_in').get() as { n: number }).n;
    for (const task of tasks) {
      outbound.transaction(() => {
        if (outbound.prepare('SELECT 1 FROM processing_ack WHERE message_id = ?').get(task.id)) return;
        const summary = JSON.parse(JSON.parse(task.content).prompt);
        if (summary.purpose !== 'assess_reminder') throw new Error('Unexpected task in the offline assistant.');

        const prior = outbound.prepare("SELECT COUNT(*) AS n FROM processing_ack WHERE status = 'completed'").get() as {
          n: number;
        };
        const decision = prior.n === 0 ? 'silent' : 'would_send';
        const previous = outbound.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM messages_out').get() as { n: number };
        const seq = 2 * Math.ceil(Math.max(inputSeq, previous.n) / 2) + 1;
        const timestamp = new Date().toISOString();
        outbound
          .prepare(
            `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content)
          VALUES (?, ?, ?, ?, 'system', ?)`,
          )
          .run(
            `${task.id}-result`,
            seq,
            task.id,
            timestamp,
            JSON.stringify({ action: OBSERVATION_RESULT_ACTION, taskId: task.id, decision }),
          );
        // The result and processing receipt become visible together, even across a Host restart.
        outbound
          .prepare("INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, 'completed', ?)")
          .run(task.id, timestamp);
      })();
    }
  } finally {
    inbound.close();
    outbound.close();
  }
}

registerSessionDriver(MODE, () => {
  const sessions = new Map<string, SessionSnapshot>();
  return {
    kind: MODE,
    capabilities: () => ({
      isolationTiers: ['container'],
      admissionEnforced: false,
      networkPolicy: 'topology',
      encryptedVolumes: false,
      unrealized: ['memoryMb', 'cpus', 'pidsLimit', 'shmSizeMb'],
      sharedNetworkNamespace: false,
      auxiliaryContainers: false,
      imageBuild: false,
    }),
    async prepare({ key }) {
      const existing = sessions.get(key.sessionId);
      if (existing) return existing.handle;
      let phase: 'ready' | 'running' | 'stopped' = 'ready';
      let poll: ReturnType<typeof setInterval> | undefined;
      const handle: SessionHandle = {
        key,
        name: `offline-${key.sessionId}`,
        async start() {
          phase = 'running';
          sessions.set(key.sessionId, { handle, phase: 'running' });
          processTasks(key);
          poll = setInterval(() => processTasks(key), 100);
          poll.unref();
        },
        async status() {
          return { phase };
        },
        async stop() {
          clearInterval(poll);
          phase = 'stopped';
          sessions.delete(key.sessionId);
        },
        execSpec() {
          throw new Error('The offline fixture has no shell.');
        },
      };
      sessions.set(key.sessionId, { handle, phase: 'starting' });
      return handle;
    },
    async listSessions() {
      return [...sessions.values()];
    },
    watchSessions() {
      return { stop() {} };
    },
  };
});
