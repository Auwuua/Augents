import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerAgentMailbox, resetAgentMailboxForTesting, type AgentMailbox } from '../mailbox/index.js';
import { createMcpServer } from './server.js';

test('registers the three scoped tools and sends their requests via the inline mailbox', async () => {
  const previous = resetAgentMailboxForTesting();
  let request: Record<string, unknown> = {};
  registerAgentMailbox(() => ({
    operations: {
      async writeMessageOut(row: { content: string }) { request = JSON.parse(row.content); },
      findCliResponse(id: string) {
        expect(id).toBe(request.requestId);
        return { id: 'reply', content: JSON.stringify({ frame: { ok: true, data: { status: 'confirmed' } } }) };
      },
      markMessages() {},
    },
  }) as unknown as AgentMailbox);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'self-wake-test', version: '1.0' });
  const server = createMcpServer();
  try {
    await import('./augents-scheduler.js');
    await server.connect(s);
    await client.connect(c);
    const tools = (await client.listTools()).tools;
    if (process.env.NANOCLAW_SELF_WAKE === '1') {
      expect(tools.map(tool => tool.name).sort()).toEqual(['cancel_wake', 'list_wakes', 'schedule_wake']);
      const schema = tools.find(tool => tool.name === 'schedule_wake')!.inputSchema;
      expect(schema.required).toEqual(['scheduledFor', 'content']);
      expect(Object.keys(schema.properties ?? {})).toEqual(['scheduledFor', 'expiresAt', 'content']);
      const input = { scheduledFor: '2026-12-08T17:23:00-08:00', content: 'Remember to check' };
      await client.callTool({ name: 'schedule_wake', arguments: input });
      expect(request).toMatchObject({ action: 'augents_self_wake_request', operation: 'schedule', args: input });
      await client.callTool({ name: 'list_wakes', arguments: {} });
      expect(request).toMatchObject({ operation: 'list', args: {} });
      await client.callTool({ name: 'cancel_wake', arguments: { id: 'wake-fixture' } });
      expect(request).toMatchObject({ operation: 'cancel', args: { id: 'wake-fixture' } });
    } else {
      expect(tools).toEqual([]);
    }
  } finally {
    await client.close();
    await server.close();
    resetAgentMailboxForTesting();
    if (previous) registerAgentMailbox(previous);
  }
});
