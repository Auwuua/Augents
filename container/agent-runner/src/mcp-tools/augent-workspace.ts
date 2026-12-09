import { randomUUID } from 'node:crypto';
import { getAgentMailbox } from '../mailbox/index.js';
import { registerTools } from './server.js';

function workspaceTool(operation: 'delete' | 'recover', key: 'path' | 'deletionId', description: string) {
  return {
    tool: {
      name: 'workspace_' + operation,
      description,
      inputSchema: {
        type: 'object' as const, properties: { [key]: { type: 'string' } },
        required: [key], additionalProperties: false,
      },
    },
    async handler(args: Record<string, unknown>, context?: { signal: AbortSignal }) {
      const id = randomUUID();
      const requestId = 'workspace-' + id;
      const mailbox = getAgentMailbox().operations;
      const reply = (text: string, isError = false) => ({ isError, content: [{ type: 'text' as const, text }] });
      if (context?.signal.aborted) return reply('Cancelled.', true);
      await mailbox.writeMessageOut({
        id: requestId, kind: 'system', content: JSON.stringify({
          action: 'augent_workspace_delete', requestId, operation,
          ...(operation === 'delete' ? { relativePath: args.path } : { deletionId: args.deletionId }),
        }),
      });
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline && !context?.signal.aborted) {
        const row = mailbox.findCliResponse(requestId);
        if (row) {
          mailbox.markMessages([row.id], 'completed');
          const { frame } = JSON.parse(row.content);
          return reply(frame.ok ? JSON.stringify(frame) : frame.error, !frame.ok);
        }
        await Bun.sleep(150);
      }
      return reply(operation === 'delete'
        ? 'Not confirmed. Check whether the entry is still in the workspace before retrying. If it was deleted, the recovery ID is ' + id
        : 'Recovery not confirmed. Check the original path before retrying.', true);
    },
  };
}
if (process.env.NANOCLAW_AUGENT_WORKSPACE === '1') {
  registerTools([
    workspaceTool('delete', 'path',
      'Remove a file or folder from /workspace/work/ using a relative path such as drafts/old.md. Returns deletionId and expiresAt. Host retains the entry privately for seven days.'),
    workspaceTool('recover', 'deletionId',
      'Immediately restore a workspace deletion by its deletionId before expiry. Restores to the original path without overwriting other entries.'),
  ]);
}
