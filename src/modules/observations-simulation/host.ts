import { register } from '../../cli/registry.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import { isUniqueViolation } from '../../db/errors.js';
import { registerMigration } from '../../db/migrations/index.js';
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { parseIsoTimestamp } from '../../mailbox/model.js';
import { enqueueSessionReconcile } from '../../reconcile-feeds.js';
import { resolveSystemSession, withExistingMailboxSession, writeSessionMessage } from '../../session-manager.js';

const THREAD = 'system:observations';
export const OBSERVATION_RESULT_ACTION = 'observations_simulation_result';
const PURPOSE = 'assess_reminder';
const STATUS = ['running', 'paused', 'idle', 'unknown', 'found', 'empty'] as const;
const AVAILABILITY = ['available', 'unavailable', 'stale'] as const;
const UNCERTAINTY = ['atl_device_sync_unverified', 'sleep_may_be_unlogged', 'sleep_end_is_wake_proxy'] as const;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${field}.`);
  return value as Record<string, unknown>;
}

function choice<T extends string>(value: unknown, values: readonly T[], field: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) throw new Error(`Invalid ${field}.`);
  return value as T;
}

function opportunityTaskId(value: unknown, lane: 'bedtime' | 'morning'): string {
  const parts = typeof value === 'string' ? value.split('/') : [];
  const [kind, date, instant] = parts;
  if (kind !== lane || !DATE.test(date) || parts.length !== (lane === 'morning' ? 2 : 3)) {
    throw new Error('Invalid scheduler opportunity.');
  }
  const suffix = lane === 'bedtime' ? `-${parseIsoTimestamp(instant).replace(/[:.]/g, '-').toLowerCase()}` : '';
  return `obs-${lane}-${date}${suffix}`;
}

const nullableTime = (value: unknown) => (value === null ? null : parseIsoTimestamp(value));

/** Project the scheduler output to the data the offline assistant actually needs. */
function parseDecision(value: unknown) {
  const decision = record(value, 'scheduler decision');
  const outcome = choice(decision.outcome, ['wake', 'skip', 'defer'], 'scheduler outcome');
  if (outcome !== 'wake') return { outcome } as const;

  const wake = record(decision.wake, 'scheduler wake');
  if (wake.kind !== 'simulated' || typeof wake.targetAugentId !== 'string' || !wake.targetAugentId) {
    throw new Error('Invalid scheduler wake target.');
  }
  const reason = choice(wake.reason, ['bedtime_sleep_timer_missing', 'morning_sleep_interval_ended'], 'wake reason');
  const taskId = opportunityTaskId(
    wake.opportunityId,
    reason === 'bedtime_sleep_timer_missing' ? 'bedtime' : 'morning',
  );
  if (!Array.isArray(wake.evidence) || wake.evidence.length < 1 || wake.evidence.length > 2) {
    throw new Error('Invalid wake evidence.');
  }
  const evidence = wake.evidence.map((value: unknown) => {
    const item = record(value, 'wake evidence');
    return {
      source: choice(item.source, ['atimelogger-cloud'], 'evidence source'),
      status: choice(item.status, STATUS, 'evidence status'),
      availability: choice(item.availability, AVAILABILITY, 'evidence availability'),
      observedAt: nullableTime(item.observedAt),
      eventAt: nullableTime(item.eventAt),
    };
  });
  if (!Array.isArray(wake.uncertainty) || wake.uncertainty.length > UNCERTAINTY.length) {
    throw new Error('Invalid wake uncertainty.');
  }
  const uncertainty = wake.uncertainty.map((item: unknown) => choice(item, UNCERTAINTY, 'wake uncertainty'));
  const evaluatedAt = parseIsoTimestamp(decision.evaluatedAt);
  return {
    outcome,
    target: wake.targetAugentId,
    taskId,
    evaluatedAt,
    summary: { purpose: PURPOSE, reason, evidence, uncertainty },
  } as const;
}

/** Loaded explicitly by the isolated simulation host. Normal Host startup does not register it. */
export function registerObservationsSimulation(assistantId: () => string | undefined): void {
  registerMigration({
    version: 1,
    name: 'module:observations-simulation:results',
    up: (db) =>
      db.exec(`CREATE TABLE observation_simulation_results (
      agent_group_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('silent', 'would_send')),
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (agent_group_id, task_id)
    )`),
  });

  register({
    name: 'observations-apply',
    description: 'Apply one simulated scheduler decision supplied as --stdin-json {"decision": ...}.',
    access: 'open',
    hostOnly: true,
    parseArgs: (args) => parseDecision(args.decision),
    async handler(decision) {
      if (decision.outcome !== 'wake') return { status: 'ignored', reason: decision.outcome };
      function ignore(reason: string) {
        log.info('Observations simulation skipped', { reason });
        return { status: 'ignored', reason };
      }
      const groupId = assistantId();
      if (!groupId) return ignore('assistant_not_configured');
      if (!(await getAgentGroup(groupId))) return ignore('assistant_group_missing');
      if (decision.target !== groupId) return ignore('scheduler_target_mismatch');

      const { session } = await resolveSystemSession(groupId, THREAD);
      const hasTask = () =>
        withExistingMailboxSession(groupId, session.id, (mailbox) => mailbox.getTask(decision.taskId));
      const receipt = { groupId, sessionId: session.id, taskId: decision.taskId };
      const duplicate = () => {
        // Recover a wake hint lost between the original durable insert and enqueue.
        enqueueSessionReconcile(session.id);
        return { status: 'duplicate', ...receipt };
      };
      if (await hasTask()) return duplicate();

      try {
        await writeSessionMessage(groupId, session.id, {
          id: decision.taskId,
          kind: 'task',
          timestamp: decision.evaluatedAt,
          content: JSON.stringify({ prompt: JSON.stringify(decision.summary), script: null, originSessionId: null }),
        });
      } catch (error) {
        if (!isUniqueViolation(error) || !(await hasTask())) throw error;
        return duplicate();
      }
      return { status: 'queued', ...receipt };
    },
  });

  registerDeliveryAction(
    OBSERVATION_RESULT_ACTION,
    async (content, session) => {
      const { agent_group_id: groupId, id: sessionId } = session;
      if (session.thread_id !== THREAD || session.messaging_group_id !== null || groupId !== assistantId()) {
        throw new Error('Observation result must come from the configured assistant simulation session.');
      }
      const { taskId } = content;
      const decision = choice(content.decision, ['silent', 'would_send'], 'simulation result');
      if (
        typeof taskId !== 'string' ||
        !(await withExistingMailboxSession(groupId, sessionId, (box) => box.getTask(taskId)))
      ) {
        throw new Error('Observation result requires a task from the same session.');
      }
      await getDb().run(
        `INSERT INTO observation_simulation_results (agent_group_id, task_id, session_id, decision, recorded_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (agent_group_id, task_id) DO NOTHING`,
        groupId,
        taskId,
        sessionId,
        decision,
        new Date().toISOString(),
      );
    },
    unguarded('Records a local simulation result for a trusted same-session task.'),
  );
}
