import { randomUUID } from 'node:crypto';
import { getAgentMailbox } from '../mailbox/index.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function noteTool(
  name: string,
  operation: 'read' | 'patch',
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): McpToolDefinition {
  return {
    tool: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } },
    async handler(args, context) {
      const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
      if (context?.signal.aborted) return fail('Working note request canceled.');
      const mailbox = getAgentMailbox();
      const requestId = 'note-' + randomUUID();
      await mailbox.operations.writeMessageOut({
        id: requestId,
        kind: 'system',
        content: JSON.stringify({ action: 'augent_note_request', requestId, operation, args }),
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
      return fail('No confirmation. Read the current note before retrying an edit.');
    },
  };
}

if (process.env.NANOCLAW_AUGENT_NOTES === '1') {
  registerTools([
    noteTool('working_note_read', 'read', 'Read the full text and last-modified timestamp of working-note.md.'),
    noteTool(
      'working_note_patch',
      'patch',
      'Apply a Codex-style patch to working-note.md. Pass the patch text, including *** Begin Patch and *** End Patch. No timestamp required.',
      { patch: { type: 'string', minLength: 1 } },
      ['patch'],
    ),
  ]);
}
