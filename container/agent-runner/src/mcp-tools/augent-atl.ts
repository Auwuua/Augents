import { randomUUID } from 'node:crypto';
import { getAgentMailbox } from '../mailbox/index.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';
import catalog from './augent-atl.catalog.json';

if (process.env.NANOCLAW_AUGENT_ATL === '1') {
  const goal: McpToolDefinition['tool'] = {
    name: 'get_goal_progress',
    description: 'Read aTimeLogger weekly duration targets and progress. Defaults to this week; last week is evaluated using today’s goal definitions.',
    inputSchema: {
      type: 'object',
      properties: { period: { type: 'string', enum: ['this_week', 'last_week'], default: 'this_week' } },
      additionalProperties: false,
    },
  };
  registerTools([...(catalog as McpToolDefinition['tool'][]), goal].map(tool => ({
    tool,
    async handler(args, context) {
      const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
      if (context?.signal.aborted) return fail('aTimeLogger request cancelled.');
      const requestId = 'atl-' + randomUUID();
      const mailbox = getAgentMailbox().operations;
      await mailbox.writeMessageOut({
        id: requestId, kind: 'system',
        content: JSON.stringify({ action: 'augent_atl_tool', requestId, name: tool.name, args, requestedAt: Date.now() }),
      });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !context?.signal.aborted) {
        const row = mailbox.findCliResponse(requestId);
        if (row) {
          mailbox.markMessages([row.id], 'completed');
          return JSON.parse(row.content).frame.result;
        }
        await Bun.sleep(150);
      }
      return fail(tool.name === 'log_interval'
        ? 'aTimeLogger did not confirm the entry. Check recent intervals before retrying.'
        : 'No response from aTimeLogger.');
    },
  })));
}
