import { randomUUID } from 'node:crypto';
import { getAgentMailbox } from './mailbox/index.js';

export async function syncedFilesStatus(): Promise<string | undefined> {
  if (process.env.NANOCLAW_AUGENT_SYNC_FILES !== '1') return;
  const requestId = 'syncfiles-' + randomUUID();
  try {
    const mailbox = getAgentMailbox().operations;
    await mailbox.writeMessageOut({
      id: requestId, kind: 'system',
      content: JSON.stringify({ action: 'augent_files_refresh', requestId }),
    });
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const row = mailbox.findCliResponse(requestId);
      if (row) {
        mailbox.markMessages([row.id], 'completed');
        const { frame } = JSON.parse(row.content);
        if (frame.ok) {
          return frame.unavailable
            ? 'Some synced reference files were unavailable and omitted. Do not infer their contents.'
            : undefined;
        }
        break;
      }
      await Bun.sleep(100);
    }
  } catch { /* A filesystem refresh failure must not block the conversation. */ }
  return 'Synced reference files could not be refreshed this turn. Do not read or rely on them this turn.';
}
