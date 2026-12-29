import { closeSync, openSync } from 'node:fs';
import Database from 'better-sqlite3';

import type { ObservationEvent } from '../../observations/event.js';
import type { Overrides } from './controller.js';
import type { LiveScheduleState } from '../../observations/live-schedule.js';
import type { ObservationStatusEntry } from '../../observations/status.js';
import type { InboundEvent } from '../../channels/adapter.js';

interface WakeRow {
  id: string;
  session: string;
  payload: string;
  admission: 'pending' | 'admitted';
  response: 'attempted' | 'posted' | 'skipped' | null;
}
export interface DeferredRow {
  id: string;
  session: string;
  payload: string | null;
  retry_at: number;
  noticed: 0 | 1;
}

export function openObservationStore(file: string) {
  closeSync(openSync(file, 'a', 0o600));
  const db = new Database(file);
  db.pragma('secure_delete = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wakes (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, payload TEXT NOT NULL,
      admission TEXT NOT NULL DEFAULT 'pending', response TEXT
    );
    CREATE TABLE IF NOT EXISTS deferred_inbox (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, payload TEXT, retry_at INTEGER NOT NULL,
      noticed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS status_outbox (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
  `);
  function get<T>(key: string): T | undefined {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }
  function put(key: string, value: unknown) {
    db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, JSON.stringify(value));
  }
  function append(entry: ObservationStatusEntry) {
    db.prepare('INSERT INTO status_outbox (payload) VALUES (?)').run(JSON.stringify(entry));
  }
  function wake(id: string) {
    return db.prepare('SELECT * FROM wakes WHERE id = ?').get(id) as WakeRow | undefined;
  }
  const save = db.transaction((state: LiveScheduleState, entry?: ObservationStatusEntry) => {
    put('schedule', state);
    if (entry) append(entry);
  });
  const persistControls = db.transaction((scope: string, overrides: Overrides, state: LiveScheduleState) => {
    put('routine-controls:' + scope, overrides);
    put('schedule', state);
  });
  const finish = db.transaction((id: string, outcome: 'posted' | 'skipped', entry: ObservationStatusEntry) => {
    const expected = outcome === 'posted' ? 'attempted' : null;
    if (
      db
        .prepare("UPDATE wakes SET response=? WHERE id=? AND admission='admitted' AND response IS ?")
        .run(outcome, id, expected).changes === 1
    )
      append(entry);
  });
  return {
    close() {
      db.close();
    },

    readSchedule: (owner?: string): LiveScheduleState => {
      // Pre-controller checkpoints have no owner and belong to the installed route.
      // On operator rebind, never apply the old agent's pending edits to the new route.
      if (owner) {
        const previous = get<string>('schedule-owner');
        if (previous !== owner) {
          db.transaction(() => {
            if (previous) put('schedule', {});
            put('schedule-owner', owner);
          })();
        }
      }
      return get<LiveScheduleState>('schedule') ?? {};
    },
    readOverrides: (scope: string): Overrides => get<Overrides>('routine-controls:' + scope) ?? {},
    saveControls: (scope: string, overrides: Overrides, state: LiveScheduleState): void =>
      persistControls(scope, overrides, state),
    saveCheck: (state: LiveScheduleState, entry?: ObservationStatusEntry) => save(state, entry),
    wake,
    reserve(event: ObservationEvent, session: string) {
      db.prepare(
        `INSERT INTO wakes (id, session, payload) VALUES (?,?,?)
        ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
        WHERE wakes.admission = 'pending' AND wakes.session = excluded.session`,
      ).run(event.opportunityId, session, JSON.stringify(event));
    },
    admit(id: string) {
      db.prepare("UPDATE wakes SET admission='admitted' WHERE id=?").run(id);
    },
    claim(id: string) {
      return (
        db
          .prepare("UPDATE wakes SET response='attempted' WHERE id=? AND admission='admitted' AND response IS NULL")
          .run(id).changes === 1
      );
    },
    finish: (id: string, outcome: 'posted' | 'skipped', entry: ObservationStatusEntry) => finish(id, outcome, entry),
    defer(id: string, session: string, event: InboundEvent, retryAt: number) {
      db.prepare('INSERT OR IGNORE INTO deferred_inbox (id,session,payload,retry_at) VALUES (?,?,?,?)').run(
        id,
        session,
        JSON.stringify(event),
        retryAt,
      );
    },
    deferred(id: string) {
      return db.prepare('SELECT * FROM deferred_inbox WHERE id=?').get(id) as DeferredRow | undefined;
    },
    due(at: number) {
      return db
        .prepare('SELECT * FROM deferred_inbox WHERE payload IS NOT NULL AND retry_at<=? ORDER BY retry_at,id LIMIT 1')
        .get(at) as DeferredRow | undefined;
    },
    reschedule(id: string, retryAt: number) {
      db.prepare('UPDATE deferred_inbox SET retry_at=? WHERE id=?').run(retryAt, id);
    },
    claimNotice(id: string) {
      return db.prepare('UPDATE deferred_inbox SET noticed=1 WHERE id=? AND noticed=0').run(id).changes === 1;
    },
    clearDeferred(id: string) {
      db.prepare('UPDATE deferred_inbox SET payload=NULL WHERE id=?').run(id);
    },
    initializeStatusCursor() {
      if (get<number>('slack-cursor') === undefined) {
        const row = db.prepare('SELECT COALESCE(max(id),0) AS id FROM status_outbox').get() as { id: number };
        put('slack-cursor', row.id);
      }
    },
    statusCursor: () => get<number>('slack-cursor') ?? 0,
    markStatus: (id: number) => put('slack-cursor', id),
    nextStatus(cursor: number) {
      const row = db.prepare('SELECT * FROM status_outbox WHERE id>? ORDER BY id LIMIT 1').get(cursor) as
        { id: number; payload: string } | undefined;
      return row && { id: row.id, entry: JSON.parse(row.payload) as ObservationStatusEntry };
    },
  };
}
