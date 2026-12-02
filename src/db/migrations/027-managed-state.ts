import type { Migration } from './index.js';

export const migration027: Migration = {
  version: 27,
  name: 'managed-state',
  async up(db) {
    await db.exec(`
      CREATE TABLE managed_state_grants (
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        capability TEXT NOT NULL CHECK (capability IN ('memory.write', 'work_document.write')),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        policy_revision INTEGER NOT NULL,
        PRIMARY KEY (agent_group_id, capability)
      );

      CREATE TABLE managed_state_sources (
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('message', 'task_result')),
        id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, session_id, kind, id)
      );
      CREATE INDEX managed_state_sources_by_session ON managed_state_sources(session_id);

      CREATE TABLE managed_state_objects (
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('memory', 'work_document')),
        key TEXT NOT NULL,
        current_revision INTEGER NOT NULL,
        deleted_at TEXT,
        PRIMARY KEY (agent_group_id, kind, key)
      );

      CREATE TABLE managed_state_versions (
        agent_group_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        body TEXT,
        category TEXT,
        source_kind TEXT NOT NULL,
        source_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, kind, key, revision),
        FOREIGN KEY (agent_group_id, kind, key)
          REFERENCES managed_state_objects(agent_group_id, kind, key) ON DELETE CASCADE
      );

      CREATE TABLE managed_state_audit (
        event_id TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        caller_session TEXT NOT NULL,
        request_id TEXT,
        request_digest TEXT,
        op TEXT NOT NULL,
        kind TEXT,
        key TEXT,
        source_kind TEXT,
        source_id TEXT,
        policy_revision INTEGER,
        result TEXT NOT NULL CHECK (result IN ('committed', 'denied')),
        reason_code TEXT,
        before_revision INTEGER,
        after_revision INTEGER,
        at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX managed_state_committed_requests
        ON managed_state_audit(agent_group_id, caller_session, request_id)
        WHERE result = 'committed' AND request_id IS NOT NULL;
    `);
  },
};
