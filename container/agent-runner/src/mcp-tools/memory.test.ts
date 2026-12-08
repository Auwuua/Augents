import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { registerAgentMailbox, resetAgentMailboxForTesting, type AgentMailbox } from '../mailbox/index.js';
import { createMcpServer } from './server.js';

test('narrow memory MCP uses the mailbox and binds tool inputs to memory', async () => {
  const originalEnv = process.env.NANOCLAW_MEMORY_TOOLS;
  const previous = resetAgentMailboxForTesting();
  let request: Record<string, unknown>;
  let acknowledged = false;
  registerAgentMailbox(() => ({
    operations: {
      writeMessageOut(row: { content: string }) { request = JSON.parse(row.content); },
      findCliResponse() {
        return { id: 'reply', content: JSON.stringify({ frame: { ok: true, data: { revision: 2 } } }) };
      },
      markMessages() { acknowledged = true; },
    },
  }) as unknown as AgentMailbox);

  process.env.NANOCLAW_MEMORY_TOOLS = '1';
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'memory-test', version: '1.0' });
  const server = createMcpServer();
  try {
    await import('./memory.js');
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      'memory_get', 'memory_list', 'memory_put', 'memory_sources',
    ]);
    const args = { key: 'example', expected_revision: 1, source_kind: 'message', source_id: 'fixture',
      body: 'update', category: 'semantic' };
    const result = await client.callTool({ name: 'memory_put', arguments: { ...args, kind: 'work_document' } });
    expect(request!).toMatchObject({ action: 'cli_request', command: 'state-put', args: { ...args, kind: 'memory' } });
    expect(acknowledged).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: '{"revision":2}' }]);
  } finally {
    await client.close();
    await server.close();
    resetAgentMailboxForTesting();
    if (previous) registerAgentMailbox(previous);
    if (originalEnv === undefined) delete process.env.NANOCLAW_MEMORY_TOOLS;
    else process.env.NANOCLAW_MEMORY_TOOLS = originalEnv;
  }
});
