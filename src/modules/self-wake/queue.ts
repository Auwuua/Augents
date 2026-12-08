import Database from 'better-sqlite3';
import { localContactTime } from '../../observations/contact.js';

interface WakeInput {
  scheduledFor: string;
  expiresAt?: string;
  content: string;
}
interface WakeRow {
  id: string;
  session: string;
  scheduled_for: number;
  expires_at: number | null;
  content: string;
  state: 'pending' | 'sending' | 'enqueued' | 'cancelled' | 'expired';
}

const isoTime = /^((\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function absoluteTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return;
  const match = isoTime.exec(value);
  if (!match) return;
  const local = Date.parse(match[1]! + 'Z');
  const instant = Date.parse(value);
  if (Number.isFinite(local) && Number.isFinite(instant) && new Date(local).toISOString().slice(0, 19) === match[1]) {
    return instant;
  }
}

function wakePayload(row: WakeRow): WakeInput & { id: string } {
  return {
    id: row.id,
    scheduledFor: new Date(row.scheduled_for).toISOString(),
    ...(row.expires_at === null ? {} : { expiresAt: new Date(row.expires_at).toISOString() }),
    content: row.content,
  };
}

export function wakePacket(row: WakeRow, now: number, timezone: string) {
  return {
    source: 'augents-scheduler',
    event: 'self-awaken',
    eventTime: localContactTime(now, timezone),
    timezone,
    payload: wakePayload(row),
  };
}

export function openWakeQueue(file: string) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS augent_wakes (
      id TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      scheduled_for INTEGER NOT NULL,
      expires_at INTEGER,
      content TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      next_attempt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS augent_wakes_due ON augent_wakes (session, state, next_attempt, scheduled_for);
  `);
  const row = (session: string, id: string) =>
    db.prepare('SELECT * FROM augent_wakes WHERE session = ? AND id = ?').get(session, id) as WakeRow | undefined;
  const expire = (session: string, now: number) => {
    db.prepare(
      "UPDATE augent_wakes SET state = 'expired' WHERE session = ? AND state = 'pending' AND expires_at <= ?",
    ).run(session, now);
  };
  return {
    schedule(session: string, id: string, args: Record<string, unknown>, now: number) {
      const existing = row(session, id);
      if (existing) return { status: existing.state, ...wakePayload(existing) };
      const { scheduledFor, expiresAt, content } = args;
      const due = absoluteTime(scheduledFor);
      const end = absoluteTime(expiresAt);
      if (due === undefined || due <= now)
        throw new RangeError('scheduledFor must be a future ISO 8601 timestamp with an explicit UTC offset.');
      if (expiresAt !== undefined && (end === undefined || end <= due))
        throw new RangeError('expiresAt must include an explicit UTC offset and be after scheduledFor.');
      if (typeof content !== 'string' || !content.trim()) throw new RangeError('content must be non-empty text.');
      if (Object.keys(args).some((k) => k !== 'scheduledFor' && k !== 'expiresAt' && k !== 'content'))
        throw new RangeError('Only scheduledFor, expiresAt, and content are accepted.');
      db.prepare(
        'INSERT INTO augent_wakes (id, session, scheduled_for, expires_at, content, next_attempt) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, session, due, end ?? null, content.trim(), due);
      return { status: 'pending', ...wakePayload(row(session, id)!) };
    },
    list(session: string, now: number) {
      expire(session, now);
      const rows = db
        .prepare(
          "SELECT * FROM augent_wakes WHERE session = ? AND state IN ('pending', 'sending') ORDER BY scheduled_for, id",
        )
        .all(session) as WakeRow[];
      return rows.map((wake) => ({ status: wake.state, ...wakePayload(wake) }));
    },
    cancel(session: string, id: string, now: number) {
      expire(session, now);
      db.prepare("UPDATE augent_wakes SET state = 'cancelled' WHERE session = ? AND id = ? AND state = 'pending'").run(
        session,
        id,
      );
      return { status: row(session, id)?.state ?? 'not_found', id };
    },
    due(session: string, now: number) {
      expire(session, now);
      return db
        .prepare(
          `SELECT * FROM augent_wakes WHERE session = ?
        AND state IN ('pending', 'sending') AND next_attempt <= ?
        ORDER BY scheduled_for, id LIMIT 1`,
        )
        .get(session, now) as WakeRow | undefined;
    },
    defer(session: string, id: string, retryAt: number) {
      db.prepare(
        "UPDATE augent_wakes SET next_attempt = ? WHERE session = ? AND id = ? AND state IN ('pending', 'sending')",
      ).run(retryAt, session, id);
    },
    claim(session: string, id: string, now: number) {
      expire(session, now);
      // A sending row may survive host shutdown between the queue and mailbox writes.
      db.prepare("UPDATE augent_wakes SET state = 'sending' WHERE session = ? AND id = ? AND state = 'pending'").run(
        session,
        id,
      );
      return row(session, id)?.state === 'sending';
    },
    settle(session: string, id: string, state: 'enqueued' | 'expired') {
      db.prepare(
        "UPDATE augent_wakes SET state = ? WHERE session = ? AND id = ? AND state IN ('pending', 'sending')",
      ).run(state, session, id);
    },
    close() {
      db.close();
    },
  };
}

export type WakeQueue = ReturnType<typeof openWakeQueue>;
