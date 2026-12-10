import { randomUUID } from 'node:crypto';
import { getAgentMailbox } from '../mailbox/index.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const range = { startDate: date, endDate: date };
const tools: McpToolDefinition['tool'][] = [
  { name: 'calendar_list_events', description: 'List approved Apple Calendar events for a local date (today by default), or an inclusive range of up to 7 days.',
    inputSchema: { type: 'object', properties: { date, ...range }, additionalProperties: false } },
  { name: 'calendar_search_events', description: 'Find Apple Calendar events by a case-insensitive title substring, in 15 local days starting today by default, or an inclusive range of up to 30 days.',
    inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string', minLength: 1, maxLength: 200 }, ...range }, additionalProperties: false } },
];

if (process.env.NANOCLAW_AUGENT_CALENDAR === '1') {
  registerTools(tools.map(tool => ({
    tool,
    async handler(args, context) {
      const unavailable = { content: [{ type: 'text' as const, text: '{"status":"unavailable"}' }] };
      if (context?.signal.aborted) return unavailable;
      const requestId = 'cal-' + randomUUID();
      const mailbox = getAgentMailbox().operations;
      await mailbox.writeMessageOut({
        id: requestId, kind: 'system',
        content: JSON.stringify({ action: 'augent_calendar_tool', requestId, name: tool.name, args }),
      });
      const deadline = Date.now() + 27_000;
      while (Date.now() < deadline && !context?.signal.aborted) {
        const row = mailbox.findCliResponse(requestId);
        if (row) {
          mailbox.markMessages([row.id], 'completed');
          return JSON.parse(row.content).frame.result;
        }
        await Bun.sleep(150);
      }
      return unavailable;
    },
  })));
}
