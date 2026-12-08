import { augentNotesEnabled, patchAugentNote, readAugentNote } from './augent-notes.js';
import { registerDeliveryAction } from './delivery.js';
import { unguarded } from './guard/index.js';
import { log } from './log.js';
import { writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

export async function handleAugentNoteRequest(content: Record<string, unknown>, session: Session) {
  const { requestId, operation, args } = content;
  if (typeof requestId !== 'string' || !/^note-[a-f0-9-]{36}$/.test(requestId)) return;

  let frame: { ok: true; data: unknown } | { ok: false; error: string };
  // Use the live mailbox identity, never identifiers or paths supplied by the model.
  if (!augentNotesEnabled(session.agent_group_id, session.id)) {
    frame = { ok: false, error: 'Working notes are not enabled for this session.' };
  } else {
    const file = process.env.NANOCLAW_AUGENT_NOTES_FILE!;
    try {
      if (operation === 'read') {
        frame = { ok: true, data: readAugentNote(file) };
      } else if (operation === 'patch' && args && typeof args === 'object' && !Array.isArray(args)) {
        frame = { ok: true, data: patchAugentNote(file, args as Record<string, unknown>) };
      } else {
        frame = { ok: false, error: 'Invalid working note operation.' };
      }
    } catch {
      log.warn('Working note storage unavailable', { sessionId: session.id });
      frame = { ok: false, error: 'Working note storage is unavailable.' };
    }
  }

  // Reuse the mailbox's non-triggering inline reply transport, not CLI dispatch.
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `cli-resp-${requestId}`,
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'cli_response', requestId, frame }),
    trigger: false,
  });
}

registerDeliveryAction(
  'augent_note_request',
  handleAugentNoteRequest,
  unguarded('transport envelope — access is checked against the configured group/session before reading or writing'),
);
