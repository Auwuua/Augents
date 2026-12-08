import { randomUUID } from 'node:crypto';
import { getAgentMailbox } from '../mailbox/index.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function tool(
  name: string,
  operation: string,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): McpToolDefinition {
  return {
    tool: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } },
    async handler(args, context) {
      const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
      if (context?.signal.aborted) return fail('Self-awaken request canceled.');
      const mailbox = getAgentMailbox();
      const requestId = 'wake-' + randomUUID();
      await mailbox.operations.writeMessageOut({
        id: requestId,
        kind: 'system',
        content: JSON.stringify({ action: 'augents_self_wake_request', requestId, operation, args }),
      });
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline && !context?.signal.aborted) {
        const row = mailbox.operations.findCliResponse(requestId);
        if (row) {
          mailbox.operations.markMessages([row.id], 'completed');
          const { frame } = JSON.parse(row.content);
          if (!frame.ok) return fail(frame.error);
          return { content: [{ type: 'text', text: JSON.stringify(frame.data) }] };
        }
        await Bun.sleep(250);
      }
      return fail('No confirmation from Host. Use list_wakes before retrying a change.');
    },
  };
}

if (process.env.NANOCLAW_SELF_WAKE === '1') {
  registerTools([
    tool(
      'schedule_wake',
      'schedule',
      'Schedule a single future self-awaken. Returns the wake ID and saved time.',
      {
        scheduledFor: { type: 'string', description: 'Future ISO 8601 timestamp with explicit UTC offset or Z.' },
        expiresAt: {
          type: 'string',
          description: 'Optional ISO 8601 timestamp with offset after scheduledFor. Omit for no expiry.',
        },
        content: { type: 'string', minLength: 1, description: 'A self-contained note for the future Augent.' },
      },
      ['scheduledFor', 'content'],
    ),
    tool('list_wakes', 'list', 'List upcoming or deferred self-awaken events for this session.'),
    tool('cancel_wake', 'cancel', 'Cancel a pending self-awaken event by ID.', { id: { type: 'string' } }, ['id']),
  ]);
}
