import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { registerAgentMailbox, resetAgentMailboxForTesting, type AgentMailbox } from '../mailbox/index.js';
import { createMcpServer } from './server.js';

test('routes the two controller calls to Host through the local mailbox', async () => {
  const previous = resetAgentMailboxForTesting();
  let request: Record<string, unknown> = {};
  let data: Record<string, unknown> = { intervalMinutes: 30, nextCheckAt: '2026-12-03 20:00' };
  let consumed = 0;
  registerAgentMailbox(
    () =>
      ({
        operations: {
          async writeMessageOut(row: { id: string; kind: string; content: string }) {
            request = JSON.parse(row.content);
            expect(row).toMatchObject({ id: request.requestId, kind: 'system' });
          },
          findCliResponse(id: string) {
            expect(id).toBe(request.requestId);
            expect(id).toMatch(/^obsctl-/);
            return { id: 'reply', content: JSON.stringify({ frame: { data } }) };
          },
          markMessages(ids: string[], state: string) {
            expect(ids).toEqual(['reply']);
            expect(state).toBe('completed');
            consumed++;
          },
        },
      }) as unknown as AgentMailbox,
  );
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'observations-controller-test', version: '1.0' });
  const server = createMcpServer(undefined, 'augents');
  const enabled = process.env.NANOCLAW_OBSERVATIONS_CONTROLLER;
  try {
    process.env.NANOCLAW_OBSERVATIONS_CONTROLLER = '1';
    await import('./observations-controller.js');
    await server.connect(s);
    await client.connect(c);

    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual(['get_obs_settings', 'update_obs_settings']);
    expect(tools[0]!.inputSchema).toMatchObject({ properties: {}, additionalProperties: false });
    expect(Object.keys(tools[1]!.inputSchema.properties ?? {})).toEqual(['intervalMinutes', 'window', 'nextCheckAt']);
    const reply = await client.callTool({ name: 'get_obs_settings', arguments: {} });
    expect(reply).toMatchObject({ content: [{ type: 'text', text: JSON.stringify(data) }] });
    expect(reply.isError).toBeUndefined();
    expect(request).toMatchObject({ action: 'observations_controller_tool', name: 'get_obs_settings', args: {} });

    const args = { intervalMinutes: 40, nextCheckAt: '2026-12-03 19:59' };
    data = { ...args, previousNextCheckAt: '2026-12-03 20:00' };
    const updated = await client.callTool({ name: 'update_obs_settings', arguments: args });
    expect(updated).toMatchObject({ content: [{ type: 'text', text: JSON.stringify(data) }] });
    expect(updated.isError).toBeUndefined();
    expect(request).toMatchObject({ action: 'observations_controller_tool', name: 'update_obs_settings', args });

    data = { error: 'invalid_time', message: 'Choose a future check.' };
    const rejected = await client.callTool({
      name: 'update_obs_settings',
      arguments: { nextCheckAt: '2026-12-03 19:35' },
    });
    expect(rejected).toMatchObject({ isError: true, content: [{ type: 'text', text: JSON.stringify(data) }] });
    expect(consumed).toBe(3);
  } finally {
    if (enabled === undefined) delete process.env.NANOCLAW_OBSERVATIONS_CONTROLLER;
    else process.env.NANOCLAW_OBSERVATIONS_CONTROLLER = enabled;
    await client.close();
    await server.close();
    resetAgentMailboxForTesting();
    if (previous) registerAgentMailbox(previous);
  }
});
