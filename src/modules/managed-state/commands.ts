import { createHash, randomUUID } from 'crypto';

import type { CallerContext } from '../../cli/frame.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import { getSession } from '../../db/sessions.js';

const KINDS = ['memory', 'work_document'] as const;
type Kind = (typeof KINDS)[number];
type Operation = 'put' | 'delete';
type Args = Record<string, unknown>;

const KEY = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const REQUEST_KEY = /^[a-zA-Z0-9_-]{1,128}$/;
const CATEGORIES = ['semantic', 'episodic', 'relationship', 'prospective', 'experience'];
const BODY_LIMIT = 64 * 1024;
const MUTATION_FLAGS = [
  'group',
  'kind',
  'key',
  'expected_revision',
  'body',
  'category',
  'source_kind',
  'source_id',
  'request_key',
];

class Rejection extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function reject(code: string, message: string): never {
  throw new Rejection(code, message);
}

function validateFlags(args: Args, allowed: string[]): void {
  if (Object.keys(args).some((key) => !allowed.includes(key))) {
    reject('invalid_args', 'Unknown state flag. Use a logical key and a supported state kind.');
  }
}

function kindFrom(input: unknown): Kind {
  if (input === 'memory' || input === 'work_document') return input;
  return reject('invalid_kind', 'Select --kind memory or --kind work_document.');
}

function keyFrom(input: unknown): string {
  if (typeof input === 'string' && KEY.test(input)) return input;
  return reject('invalid_key', 'Use a key of 1–80 lowercase letters, digits, underscores or hyphens.');
}

function revisionFrom(input: unknown): number {
  const value = typeof input === 'string' && /^\d+$/.test(input) ? Number(input) : input;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return reject('invalid_revision', 'Supply a nonnegative integer revision.');
}

async function actorFor(ctx: CallerContext, args: Args) {
  if (ctx.caller === 'agent') {
    const session = await getSession(ctx.sessionId);
    if (!session || session.status !== 'active' || session.agent_group_id !== ctx.agentGroupId) {
      return reject('inactive_session', 'State requires an active session in this agent group.');
    }
    return { group: session.agent_group_id, session: session.id };
  }
  if (typeof args.group !== 'string' || !(await getAgentGroup(args.group))) {
    return reject('group_not_found', 'Supply an existing group ID with --group.');
  }
  return { group: args.group, session: '' };
}

function checkTarget(ctx: CallerContext, args: Args): void {
  if (
    ctx.caller === 'agent' &&
    (args.group !== undefined || args.agent_group_id !== undefined || args.session_id !== undefined)
  ) {
    reject('target_out_of_scope', 'This command targets your own session group. Omit group and session flags.');
  }
}

export async function listManagedState(args: Args, ctx: CallerContext) {
  checkTarget(ctx, args);
  validateFlags(args, ['group', 'kind', 'after']);
  const { group } = await actorFor(ctx, args);
  const kind = kindFrom(args.kind);
  const after = args.after === undefined ? '' : keyFrom(args.after);
  return getDb().all(
    `SELECT o.kind, o.key, o.current_revision AS revision, v.category, v.created_at
       FROM managed_state_objects o JOIN managed_state_versions v
         ON v.agent_group_id = o.agent_group_id AND v.kind = o.kind
        AND v.key = o.key AND v.revision = o.current_revision
       WHERE o.agent_group_id = ? AND o.kind = ? AND o.deleted_at IS NULL AND o.key > ?
       ORDER BY o.key LIMIT 50`,
    group,
    kind,
    after,
  );
}

export async function getManagedState(args: Args, ctx: CallerContext) {
  checkTarget(ctx, args);
  validateFlags(args, ['group', 'kind', 'key', 'revision']);
  const { group } = await actorFor(ctx, args);
  const kind = kindFrom(args.kind);
  const key = keyFrom(args.key);
  if (args.revision !== undefined && ctx.caller !== 'host') {
    return reject('operator_only', 'Historical revisions are available through the local operator CLI.');
  }
  const revision = args.revision === undefined ? null : revisionFrom(args.revision);
  const entry = await getDb().get(
    `SELECT v.kind, v.key, v.revision, v.body, v.category, v.source_kind, v.source_id, v.created_at
       FROM managed_state_objects o JOIN managed_state_versions v
         ON v.agent_group_id = o.agent_group_id AND v.kind = o.kind AND v.key = o.key
       WHERE o.agent_group_id = ? AND o.kind = ? AND o.key = ?
         AND ((? IS NULL AND o.deleted_at IS NULL AND v.revision = o.current_revision) OR v.revision = ?)`,
    group,
    kind,
    key,
    revision,
    revision,
  );
  if (!entry) return reject('not_found', 'State entry not found.');
  return entry;
}

export async function listManagedStateSources(args: Args, ctx: CallerContext) {
  validateFlags(args, []);
  if (ctx.caller !== 'agent') return reject('session_required', 'Use this command inside a session.');
  const { group, session } = await actorFor(ctx, args);
  return getDb().all(
    `SELECT kind, id, created_at FROM managed_state_sources
       WHERE agent_group_id = ? AND (session_id = ? OR kind = 'task_result')
       ORDER BY created_at DESC, id DESC LIMIT 30`,
    group,
    session,
  );
}

export async function setManagedStateGrant(args: Args, ctx: CallerContext, enabled: boolean) {
  if (ctx.caller !== 'host') return reject('operator_only', 'Only the local operator can manage write grants.');
  validateFlags(args, ['group', 'kind']);
  const { group } = await actorFor(ctx, args);
  const kind = kindFrom(args.kind);
  const capability = `${kind}.write`;
  const db = getDb();
  return db.transaction(async () => {
    const changes = await db.run(
      `INSERT INTO managed_state_grants (agent_group_id, capability, enabled, policy_revision)
       VALUES (?, ?, ?, 1)
       ON CONFLICT (agent_group_id, capability) DO UPDATE SET
         enabled = excluded.enabled, policy_revision = managed_state_grants.policy_revision + 1
       WHERE managed_state_grants.enabled <> excluded.enabled`,
      group,
      capability,
      Number(enabled),
    );
    const grant = await db.get<{ policy_revision: number }>(
      'SELECT policy_revision FROM managed_state_grants WHERE agent_group_id = ? AND capability = ?',
      group,
      capability,
    );
    if (!grant) throw new Error('Managed state grant disappeared.');
    if (changes.changes) {
      await db.run(
        `INSERT INTO managed_state_audit
           (event_id, agent_group_id, caller_session, op, kind, policy_revision, result, at)
         VALUES (?, ?, '', ?, ?, ?, 'committed', ?)`,
        randomUUID(),
        group,
        enabled ? 'grant' : 'revoke',
        kind,
        grant.policy_revision,
        new Date().toISOString(),
      );
    }
    return { group, capability, enabled, policy_revision: grant.policy_revision };
  });
}

export async function mutateManagedState(op: Operation, args: Args, ctx: CallerContext) {
  const db = getDb();
  const outcome = await db.transaction(async () => {
    const { group, session } = await actorFor(ctx, args);
    const at = new Date().toISOString();
    const audit = {
      event: randomUUID(),
      group,
      session,
      op,
      at,
      request: null as string | null,
      digest: null as string | null,
      kind: null as Kind | null,
      key: null as string | null,
      policy: null as number | null,
      before: null as number | null,
      after: null as number | null,
      sourceKind: null as string | null,
      sourceId: null as string | null,
    };
    const record = (result: 'committed' | 'denied', reason: string | null) =>
      db.run(
        `INSERT INTO managed_state_audit
           (event_id, agent_group_id, caller_session, request_id, request_digest, op, kind, key,
            source_kind, source_id, policy_revision, result, reason_code, before_revision, after_revision, at)
         VALUES (@event, @group, @session, @request, @digest, @op, @kind, @key,
            @sourceKind, @sourceId, @policy, @result, @reason, @before, @after, @at)`,
        { ...audit, result, reason },
      );

    let changes;
    try {
      checkTarget(ctx, args);
      validateFlags(args, MUTATION_FLAGS);
      const kind = (audit.kind = kindFrom(args.kind));
      const key = (audit.key = keyFrom(args.key));
      const request = args.request_key ?? ctx.requestId;
      if (typeof request !== 'string' || !REQUEST_KEY.test(request)) {
        reject('invalid_request_id', 'Use a request key of up to 128 letters, digits, underscores or hyphens.');
      }
      audit.request = request;
      const expected = revisionFrom(args.expected_revision);
      const body = args.body;
      const category = args.category;
      if (op === 'put' && (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body) > BODY_LIMIT)) {
        reject('invalid_body', 'Supply a nonempty text body of at most 64 KiB.');
      }
      if (op === 'delete' && (body !== undefined || category !== undefined)) {
        reject('invalid_args', 'A delete does not take body or category.');
      }
      if (
        op === 'put' &&
        (kind === 'memory' ? typeof category !== 'string' || !CATEGORIES.includes(category) : category !== undefined)
      ) {
        reject('invalid_category', 'Memories require a category. Work documents have no category.');
      }

      const grant = await db.get<{ enabled: number; policy_revision: number }>(
        'SELECT enabled, policy_revision FROM managed_state_grants WHERE agent_group_id = ? AND capability = ?',
        group,
        `${kind}.write`,
      );
      audit.policy = grant?.policy_revision ?? 0;
      if (ctx.caller === 'agent' && grant?.enabled !== 1) {
        reject('write_not_granted', `This group has no ${kind}.write grant.`);
      }

      const sourceKind = args.source_kind;
      const sourceId = args.source_id;
      if (ctx.caller === 'agent') {
        if (
          (sourceKind !== 'message' && sourceKind !== 'task_result') ||
          typeof sourceId !== 'string' ||
          !sourceId ||
          sourceId.length > 512 ||
          !(await db.get(
            `SELECT 1 FROM managed_state_sources WHERE agent_group_id = ?
                 AND kind = ? AND id = ? AND (session_id = ? OR kind = 'task_result')`,
            group,
            sourceKind,
            sourceId,
            session,
          ))
        ) {
          reject('source_not_found', 'Use a source returned by ncl state sources.');
        }
        audit.sourceKind = sourceKind;
        audit.sourceId = sourceId;
      } else {
        if (sourceKind !== undefined || sourceId !== undefined) {
          reject('invalid_source', 'Operator edits use the local operator as their source.');
        }
        audit.sourceKind = 'operator';
      }
      const digest = (audit.digest = createHash('sha512')
        .update(JSON.stringify([op, kind, key, expected, body, category, audit.sourceKind, audit.sourceId]))
        .digest('hex'));
      const previous = await db.get<{ request_digest: string; after_revision: number }>(
        `SELECT request_digest, after_revision FROM managed_state_audit
           WHERE agent_group_id = ? AND caller_session = ? AND request_id = ? AND result = 'committed'`,
        group,
        session,
        request,
      );
      if (previous) {
        if (previous.request_digest !== digest)
          reject('request_reused', 'Request key already belongs to different input.');
        return { kind, key, revision: previous.after_revision, replayed: true } as const;
      }

      const head = await db.get<{ current_revision: number; deleted_at: string | null }>(
        'SELECT current_revision, deleted_at FROM managed_state_objects WHERE agent_group_id = ? AND kind = ? AND key = ?',
        group,
        kind,
        key,
      );
      const before = (audit.before = head?.current_revision ?? 0);
      if (before !== expected) reject('version_conflict', `Version conflict. Current revision is ${before}.`);
      if (op === 'delete' && (!head || head.deleted_at)) reject('not_found', 'State entry not found.');
      const revision = before + 1;
      changes = { kind, key, revision, body: body ?? null, category: category ?? null };
    } catch (error) {
      if (!(error instanceof Rejection)) throw error;
      await record('denied', error.code);
      return { error } as const;
    }

    const { kind, key, revision, body, category } = changes;
    await db.run(
      `INSERT INTO managed_state_objects (agent_group_id, kind, key, current_revision, deleted_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (agent_group_id, kind, key) DO UPDATE SET
         current_revision = excluded.current_revision, deleted_at = excluded.deleted_at`,
      group,
      kind,
      key,
      revision,
      op === 'delete' ? at : null,
    );
    await db.run(
      `INSERT INTO managed_state_versions
         (agent_group_id, kind, key, revision, body, category, source_kind, source_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      group,
      kind,
      key,
      revision,
      body,
      category,
      audit.sourceKind,
      audit.sourceId,
      at,
    );
    audit.after = revision;
    await record('committed', null);
    return { kind, key, revision, replayed: false } as const;
  });
  if ('error' in outcome) throw outcome.error;
  return outcome;
}
