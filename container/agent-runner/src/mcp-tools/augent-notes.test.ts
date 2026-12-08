import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerAgentMailbox, resetAgentMailboxForTesting, type AgentMailbox } from '../mailbox/index.js';
import { createMcpServer } from './server.js';

test('working-note tools use inline mailbox replies without enabling structured memory', async () => {
  const previous = resetAgentMailboxForTesting();
  let request: Record<string, unknown> | undefined;
  let acknowledged = false;
  registerAgentMailbox(
    () =>
      ({
        operations: {
          async writeMessageOut(row: { content: string }) {
            request = JSON.parse(row.content);
          },
          findCliResponse() {
            const data = request?.operation === 'read' ? { text: '', updatedAt: null } : { status: 'ok' };
            return { id: 'reply', content: JSON.stringify({ frame: { ok: true, data } }) };
          },
          markMessages() {
            acknowledged = true;
          },
        },
      }) as unknown as AgentMailbox,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'note-test', version: '1.0' });
  const server = createMcpServer();
  const enabled = process.env.NANOCLAW_AUGENT_NOTES === '1';
  try {
    await import('./augent-notes.js');
    await import('./memory.js');
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(
      enabled ? ['working_note_patch', 'working_note_read'] : [],
    );
    if (enabled) {
      const edit = (await client.listTools()).tools.find((tool) => tool.name === 'working_note_patch');
      expect(Object.keys(edit?.inputSchema.properties ?? {})).toEqual(['patch']);
      const read = await client.callTool({ name: 'working_note_read', arguments: {} });
      expect(read.content).toEqual([{ type: 'text', text: '{"text":"","updatedAt":null}' }]);
      const args = { patch: '*** Begin Patch\n*** Add File: working-note.md\n+Weekend deadline\n*** End Patch' };
      const patch = await client.callTool({ name: 'working_note_patch', arguments: args });
      expect(request).toMatchObject({ action: 'augent_note_request', operation: 'patch', args });
      expect(acknowledged).toBe(true);
      expect(patch.content).toEqual([{ type: 'text', text: '{"status":"ok"}' }]);
    }
  } finally {
    await client.close();
    await server.close();
    resetAgentMailboxForTesting();
    if (previous) registerAgentMailbox(previous);
  }
});
