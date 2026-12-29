import { randomUUID } from 'node:crypto';

import { getAgentMailbox } from '../mailbox/index.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

const clockTime = { type: 'string', pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' };
const tools: McpToolDefinition['tool'][] = [
  {
    name: 'get_obs_settings',
    description:
      'Read your own Observations routine schedule and editing limits. nextCheckAt is local YYYY-MM-DD HH:mm or null.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'update_obs_settings',
    description:
      'Atomically update your own Observations routine schedule. Pass only changed fields. Read get_obs_settings first for writable fields and limits. A check does not guarantee a wake.',
    inputSchema: {
      type: 'object',
      minProperties: 1,
      additionalProperties: false,
      properties: {
        intervalMinutes: { type: 'integer', minimum: 15, maximum: 90, description: 'Minutes between routine checks.' },
        window: {
          type: 'object',
          minProperties: 1,
          additionalProperties: false,
          description:
            'Daily routine window in the reported local timezone. Pass only the boundary you want to change.',
          properties: {
            start: {
              anyOf: [clockTime, { type: 'null' }],
              description: 'Local HH:mm. Use null only for a route that starts after morning.',
            },
            end: { ...clockTime, description: 'Exclusive end in local HH:mm; 00:00 means midnight.' },
          },
        },
        nextCheckAt: {
          type: 'string',
          pattern: '^\\d{4}-\\d{2}-\\d{2} (?:[01][0-9]|2[0-3]):[0-5][0-9]$',
          description:
            'If permitted, set the unstarted check directly: YYYY-MM-DD HH:mm in the read-only timezone from get_obs_settings. Must be future, inside the routine window, and within one effective interval of the currently scheduled check. Resubmitting the same time leaves it unchanged.',
        },
      },
    },
  },
];

function unavailable(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ error: 'unavailable', message }) }],
  };
}

if (process.env.NANOCLAW_OBSERVATIONS_CONTROLLER === '1') {
  registerTools(
    tools.map((tool) => ({
      tool,
      async handler(args, context) {
        if (context?.signal.aborted) return unavailable('Observations request canceled.');
        const requestId = 'obsctl-' + randomUUID();
        const mailbox = getAgentMailbox().operations;
        await mailbox.writeMessageOut({
          id: requestId,
          kind: 'system',
          content: JSON.stringify({ action: 'observations_controller_tool', requestId, name: tool.name, args }),
        });
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline && !context?.signal.aborted) {
          const row = mailbox.findCliResponse(requestId);
          if (row) {
            mailbox.markMessages([row.id], 'completed');
            const data = JSON.parse(row.content).frame.data;
            return {
              ...(typeof data.error === 'string' && { isError: true }),
              content: [{ type: 'text', text: JSON.stringify(data) }],
            };
          }
          await Bun.sleep(150);
        }
        return unavailable('No confirmation from Host. Read get_obs_settings before retrying an update.');
      },
    })),
  );
}
