import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { builtInMcpServers } from './built-in-servers.js';
import type { McpServerConfig } from '../providers/types.js';

const src = fileURLToPath(new URL('../', import.meta.url));
const owned = ['cancel_wake', 'list_wakes', 'schedule_wake', 'working_note_patch', 'working_note_read'];
async function catalog(config: McpServerConfig) {
  if (config.type === 'http') throw new Error('Expected local stdio');
  const client = new Client({ name: 'namespace-test', version: '1.0' });
  const transport = new StdioClientTransport({
    command: config.command, args: config.args, env: config.env || {}, stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    return { name: client.getServerVersion()?.name, tools: (await client.listTools()).tools.map(t => t.name).sort() };
  } finally {
    await client.close();
  }
}

test('native and Augents stdio entry points advertise separate catalogs', async () => {
  const env = { NANOCLAW_AUGENT_NOTES: '1', NANOCLAW_SELF_WAKE: '1' };
  const servers = builtInMcpServers(src, env);
  const [native, custom] = await Promise.all([catalog(servers.nanoclaw!), catalog(servers.augents!)]);
  expect(native.name).toBe('nanoclaw');
  expect(native.tools).toContain('send_message');
  expect(native.tools.filter(t => owned.includes(t))).toEqual([]);
  expect(custom).toEqual({ name: 'augents', tools: owned });
});

test('keeps each switch independent and does not spawn an empty Augents server', async () => {
  expect(Object.keys(builtInMcpServers(src, {}))).toEqual(['nanoclaw']);
  const notesOnly = builtInMcpServers(src, { NANOCLAW_AUGENT_NOTES: '1', NANOCLAW_MEMORY_TOOLS: '1' });
  expect((await catalog(notesOnly.augents!)).tools).toEqual(['working_note_patch', 'working_note_read']);
  expect((await catalog(notesOnly.nanoclaw!)).tools).toContain('memory_put');
  const wakesOnly = builtInMcpServers(src, { NANOCLAW_SELF_WAKE: '1' });
  expect((await catalog(wakesOnly.augents!)).tools).toEqual(['cancel_wake', 'list_wakes', 'schedule_wake']);
});
