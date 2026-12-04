import { getInboundDb, getOutboundDb } from '../mailbox/sqlite/connection.js';
import type { ObservationDecision } from '../assistant-observation.js';

export function claimObservationSkip(
  inboundId: string,
  platformId: string,
  decision: Extract<ObservationDecision, { action: 'skip' }>,
): boolean {
  const event = getInboundDb()
    .prepare(
      `
    SELECT event.timestamp FROM messages_in event JOIN messages_in instruction
     ON instruction.seq = ? AND instruction.seq < event.seq
    WHERE event.id = ? AND event.kind = 'webhook' AND event.platform_id = ?
      AND instruction.kind = 'chat-sdk' AND instruction.platform_id = event.platform_id
      AND instruction.channel_type = 'slack' AND instruction.trigger = 1
  `,
    )
    .get(decision.instructionId, inboundId, platformId) as { timestamp: string } | null;
  if (!event) return false;
  const db = getOutboundDb();
  const key = 'observations:used-skip:' + decision.instructionId;
  return db.transaction(() => {
    const used = db.prepare('SELECT value FROM session_state WHERE key = ?').get(key) as { value: string } | null;
    if (used) return used.value === inboundId; // Runner retry of that same observation.
    if (decision.skipUntil) return Date.parse(event.timestamp) < Date.parse(decision.skipUntil);
    db.prepare('INSERT INTO session_state (key, value, updated_at) VALUES (?, ?, ?)').run(
      key,
      inboundId,
      new Date().toISOString(),
    );
    return true;
  })();
}
