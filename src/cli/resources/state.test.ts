import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createSession, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../../db/container-configs.js';
import { recordManagedStateSource } from '../../modules/managed-state/sources.js';
import type { Session } from '../../types.js';
import { dispatch } from '../dispatch.js';
import type { CallerContext } from '../frame.js';
import './state.js';

const host = { caller: 'host' } as const;
const groupA = 'ag-1796181344163-test-a';
const groupB = 'ag-b';
const agentA = { caller: 'agent', agentGroupId: groupA, sessionId: 'session-a', messagingGroupId: '' } as const;
const agentB = { caller: 'agent', agentGroupId: groupB, sessionId: 'session-b', messagingGroupId: '' } as const;
const at = '2026-12-02T00:00:00.000Z';

function send(command: string, args: Record<string, unknown>, caller: CallerContext = agentA, id = 'request') {
  return dispatch({ command: `state-${command}`, args, id }, caller);
}

const memory = {
  kind: 'memory',
  key: 'preference',
  expected_revision: 0,
  category: 'semantic',
  body: 'fixture only',
  source_kind: 'message',
  source_id: 'message-session-a',
};

beforeEach(async () => {
  await runMigrations(await initTestDb());
  for (const { agentGroupId, sessionId } of [agentA, agentB]) {
    await createAgentGroup({
      id: agentGroupId,
      folder: sessionId,
      name: 'Same name',
      agent_provider: null,
      created_at: at,
    });
    const session: Session = {
      id: sessionId,
      agent_group_id: agentGroupId,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: at,
      created_at: at,
    };
    await createSession(session);
    await recordManagedStateSource(session, 'message', `message-${sessionId}`);
  }
});

afterEach(closeDb);

describe('managed state CLI', () => {
  it('opens only the memory surface for the opted-in private session with CLI disabled', async () => {
    for (const group of [groupA, groupB]) {
      await ensureContainerConfig(group);
      await updateContainerConfigScalars(group, { cli_scope: 'disabled' });
    }
    vi.stubEnv('NANOCLAW_MEMORY_GROUP_ID', groupA);
    vi.stubEnv('NANOCLAW_MEMORY_SESSION_ID', agentA.sessionId);
    try {
      expect(await send('sources', {})).toMatchObject({ ok: true, data: [expect.objectContaining({ id: memory.source_id })] });
      expect(await send('list', { kind: 'memory' })).toMatchObject({ ok: true, data: [] });
      expect((await send('put', memory)).ok).toBe(false);
      expect((await send('grant', { group: groupA, kind: 'memory' })).ok).toBe(false);
      expect((await send('grant', { group: groupA, kind: 'memory' }, host)).ok).toBe(true);
      expect((await send('put', memory)).ok).toBe(true);
      expect(await send('get', { kind: 'memory', key: memory.key })).toMatchObject({ ok: true, data: { revision: 1 } });
      expect(await send('put', { ...memory, expected_revision: 1, body: 'updated' }, agentA, 'update')).toMatchObject({ ok: true, data: { revision: 2 } });
      expect((await send('list', { kind: 'work_document' })).ok).toBe(false);
      expect((await send('list', { kind: 'memory', group: groupB })).ok).toBe(false);
      expect((await send('list', { kind: 'memory' }, agentB)).ok).toBe(false);
      expect((await send('list', { kind: 'memory' }, { ...agentA, sessionId: 'other' })).ok).toBe(false);
      expect((await send('delete', { ...memory, expected_revision: 2 })).ok).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('deletes a current entry while preserving the historical version for the operator', async () => {
    await send('grant', { group: groupA, kind: 'memory' }, host);
    expect((await send('put', memory)).ok).toBe(true);
    const target = { kind: 'memory', key: 'preference' };
    expect(
      await send(
        'delete',
        {
          ...target,
          expected_revision: 1,
          source_kind: memory.source_kind,
          source_id: memory.source_id,
        },
        agentA,
        'delete',
      ),
    ).toMatchObject({ ok: true, data: { revision: 2 } });
    expect((await send('get', target)).ok).toBe(false);
    expect(await send('get', { ...target, group: groupA, revision: 1 }, host)).toMatchObject({
      ok: true,
      data: { body: memory.body },
    });
  });

  it('rolls back the head and body when a committed-write audit cannot be inserted', async () => {
    await send('grant', { group: groupA, kind: 'memory' }, host);
    await getDb().exec(`
      CREATE TRIGGER reject_put_audit BEFORE INSERT ON managed_state_audit
      WHEN NEW.op = 'put' AND NEW.result = 'committed'
      BEGIN SELECT RAISE(ABORT, 'fixture audit fault'); END;
    `);
    expect((await send('put', memory)).ok).toBe(false);
    expect(await getDb().all('SELECT * FROM managed_state_objects')).toEqual([]);
    expect(await getDb().all('SELECT * FROM managed_state_versions')).toEqual([]);
  });

  it('scopes reads and writes to the trusted session and keeps grants separate', async () => {
    expect(await send('put', memory)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('grant') },
    });
    expect((await send('grant', { group: groupA, kind: 'memory' })).ok).toBe(false);
    expect((await send('grant', { group: groupA, kind: 'memory' }, host)).ok).toBe(true);
    expect((await send('put', { ...memory, group: groupB })).ok).toBe(false);
    expect((await send('put', { ...memory, source_id: 'message-session-b' })).ok).toBe(false);
    expect((await send('put', { ...memory, key: '../instructions.prepend.md' })).ok).toBe(false);
    expect((await send('put', { ...memory, kind: 'work_document', category: undefined })).ok).toBe(false);
    expect((await send('put', memory)).ok).toBe(true);
    expect(await send('get', { kind: 'memory', key: 'preference' })).toMatchObject({
      ok: true,
      data: { body: memory.body },
    });
    expect(await send('list', { kind: 'memory' }, agentB)).toMatchObject({ ok: true, data: [] });
    expect((await send('get', { kind: 'memory', key: 'preference', group: groupA }, agentB)).ok).toBe(false);
    expect(
      await getDb().all("SELECT reason_code FROM managed_state_audit WHERE result = 'denied' ORDER BY reason_code"),
    ).toEqual([
      { reason_code: 'invalid_key' },
      { reason_code: 'source_not_found' },
      { reason_code: 'target_out_of_scope' },
      { reason_code: 'write_not_granted' },
      { reason_code: 'write_not_granted' },
    ]);
  });

  it('uses one version for a replay, rejects conflicting input and rechecks revocation', async () => {
    await send('grant', { group: groupA, kind: 'memory' }, host);
    expect(await send('put', memory)).toMatchObject({ ok: true, data: { revision: 1, replayed: false } });
    expect(await send('put', memory)).toMatchObject({ ok: true, data: { revision: 1, replayed: true } });
    expect((await send('put', { ...memory, body: 'different' })).ok).toBe(false);
    const concurrent = await Promise.all([
      send('put', { ...memory, expected_revision: 1, body: 'first' }, agentA, 'first'),
      send('put', { ...memory, expected_revision: 1, body: 'second' }, agentA, 'second'),
    ]);
    expect(concurrent.filter((row) => row.ok)).toHaveLength(1);
    expect(await getDb().all('SELECT revision FROM managed_state_versions ORDER BY revision')).toEqual([
      { revision: 1 },
      { revision: 2 },
    ]);
    await send('revoke', { group: groupA, kind: 'memory' }, host);
    expect((await send('put', memory)).ok).toBe(false);
    expect(
      await getDb().all(
        "SELECT before_revision, after_revision FROM managed_state_audit WHERE op = 'put' AND result = 'committed' ORDER BY before_revision",
      ),
    ).toEqual([
      { before_revision: 0, after_revision: 1 },
      { before_revision: 1, after_revision: 2 },
    ]);
  });
});
