import { configuredAugentRoutes } from './augent-route-policy.js';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { sessionsBaseDir, writeSessionMessage } from './session-manager.js';
import { onHostShutdown, onHostStart } from './host-lifecycle.js';
import { log } from './log.js';
import { deleteWorkspaceEntry, purgeWorkspaceDeletes, recoverWorkspaceEntry, validDeletionId } from './augent-workspace-delete.js';
import { augentFilesEnabled } from './augent-synced-files.js';
import { registerDeliveryAction } from './delivery.js';
import { unguarded } from './guard/index.js';

const storage = path.join(DATA_DIR, 'augents-workspace-deletions');
let timer: NodeJS.Timeout | undefined;
onHostStart(({ signal }) => {
  const group = process.env.NANOCLAW_AUGENT_FILES_GROUP_ID;
  const session = process.env.NANOCLAW_AUGENT_FILES_SESSION_ID;
  const configured = configuredAugentRoutes();
  const scopes = configured === undefined
    ? group && session ? [{augentId: group, sessionId: session}] : []
    : configured.map((route) => route.target);
  if (!scopes.length) return;
  const sweep = () => {
    if (signal.aborted) return;
    try {
      const removed = scopes.reduce((count, scope) =>
        count + purgeWorkspaceDeletes(storage, scope.augentId, scope.sessionId), 0);
      if (removed) log.info('Expired workspace deletions purged', { count: removed });
    } catch { log.warn('Workspace deletion maintenance deferred'); }
  };
  sweep();
  timer = setInterval(sweep, 5 * 60_000).unref();
});
onHostShutdown(() => {
  clearInterval(timer);
  timer = undefined;
});
registerDeliveryAction('augent_workspace_delete', async (content, session) => {
  const { requestId, operation, relativePath, deletionId } = content;
  if (typeof requestId !== 'string' || !requestId.startsWith('workspace-') || !validDeletionId(requestId.slice(10))) return;
  let frame: object = { ok: false, error: 'Workspace deletion tools are not enabled for this session.' };
  const group = session.agent_group_id;
  if (augentFilesEnabled('WORKSPACE', group, session.id)) {
    try {
      if (operation === 'delete' && typeof relativePath === 'string') {
        frame = { ok: true, ...deleteWorkspaceEntry(sessionsBaseDir(), storage, group, session.id, relativePath, requestId.slice(10)) };
      } else if (operation === 'recover' && validDeletionId(deletionId)) {
        frame = { ok: true, ...recoverWorkspaceEntry(sessionsBaseDir(), storage, group, session.id, deletionId) };
      } else frame = { ok: false, error: 'Invalid workspace deletion or recovery request.' };
    } catch (error) {
      // Syscall failures can contain absolute host paths; never return those.
      const err = error as NodeJS.ErrnoException;
      frame = { ok: false, error: err.code || err.cause || err instanceof SyntaxError
        ? 'Workspace operation failed. Check that the path exists, is inside the workspace, and contains no links.'
        : err.message };
    }
  }
  await writeSessionMessage(group, session.id, {
    id: 'cli-resp-' + requestId, kind: 'system', timestamp: new Date().toISOString(), trigger: false,
    content: JSON.stringify({ type: 'cli_response', requestId, frame }),
  });
}, unguarded('Moves entries only between the enabled session workspace and its private seven-day hold'));
