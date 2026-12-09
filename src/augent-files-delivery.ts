import { augentFilesEnabled, syncAugentFiles } from './augent-synced-files.js';
import { registerDeliveryAction } from './delivery.js';
import { unguarded } from './guard/index.js';
import { log } from './log.js';
import { writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

export async function refreshAugentFiles(content: Record<string, unknown>, session: Session) {
  const { requestId } = content;
  if (typeof requestId !== 'string' || !/^syncfiles-[a-f0-9-]{36}$/.test(requestId)) return;
  const manifest = process.env.NANOCLAW_AUGENT_FILES_MANIFEST;
  const output = process.env.NANOCLAW_AUGENT_FILES_OUTPUT;
  let frame = { ok: false, unavailable: 0 };
  if (manifest && output && augentFilesEnabled('SYNC_FILES', session.agent_group_id, session.id)) {
    try {
      frame = { ok: true, ...syncAugentFiles(manifest, output) };
    } catch {
      log.warn('Augent synced files refresh failed', { sessionId: session.id });
    }
  }
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: 'cli-resp-' + requestId,
    kind: 'system',
    timestamp: new Date().toISOString(),
    trigger: false,
    content: JSON.stringify({ type: 'cli_response', requestId, frame }),
  });
}
registerDeliveryAction('augent_files_refresh', refreshAugentFiles,
  unguarded('Operator-defined export only; exact session binding is checked before refreshing'));
