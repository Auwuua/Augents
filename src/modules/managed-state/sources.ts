import { getDb } from '../../db/connection.js';
import type { Session } from '../../types.js';

export type SourceKind = 'message' | 'task_result';

export async function recordManagedStateSource(session: Session, kind: SourceKind, id: string): Promise<void> {
  await getDb().run(
    `INSERT INTO managed_state_sources (agent_group_id, session_id, kind, id, created_at)
       SELECT agent_group_id, id, ?, ?, ? FROM sessions WHERE id = ? AND agent_group_id = ?
       ON CONFLICT (agent_group_id, session_id, kind, id) DO NOTHING`,
    kind,
    id,
    new Date().toISOString(),
    session.id,
    session.agent_group_id,
  );
}
