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
  expect(Object.keys(builtInMcpServers(src, {}))).toEqual(['nanoclaw', 'filesystem']);
  const notesOnly = builtInMcpServers(src, { NANOCLAW_AUGENT_NOTES: '1', NANOCLAW_MEMORY_TOOLS: '1' });
  expect((await catalog(notesOnly.augents!)).tools).toEqual(['working_note_patch', 'working_note_read']);
  expect((await catalog(notesOnly.nanoclaw!)).tools).toContain('memory_put');
  const wakesOnly = builtInMcpServers(src, { NANOCLAW_SELF_WAKE: '1' });
  expect((await catalog(wakesOnly.augents!)).tools).toEqual(['cancel_wake', 'list_wakes', 'schedule_wake']);
});

test('filesystem feature switches expose only their respective roots', () => {
  const build = (env: NodeJS.ProcessEnv) => builtInMcpServers('/app/src', env).filesystem;
  expect(build({})?.args[0]).toEndWith('/empty-root.mjs');
  expect(build({})?.args).toContain('--read-only');
  expect(build({})?.args.some(arg => arg.startsWith('/workspace'))).toBe(false);
  expect(build({ NANOCLAW_AUGENT_WORKSPACE: '1' })?.args).toContain('/workspace/work');
  const synced = build({ NANOCLAW_AUGENT_SYNC_FILES: '1' })?.args ?? [];
  expect(synced).toContain('/workspace/extra/synced-files');
  expect(synced).toContain('--read-only');
  expect(synced).not.toContain('/workspace/work');
  const both = build({ NANOCLAW_AUGENT_WORKSPACE: '1', NANOCLAW_AUGENT_SYNC_FILES: '1' })?.args ?? [];
  expect(both.slice(-3)).toEqual(['--read-only-dir', '/workspace/extra/synced-files', '/workspace/work']);
});


test('workspace delete/recover belong to Augents and are gated by workspace', async () => {
  const enabled = builtInMcpServers(src, { NANOCLAW_AUGENT_WORKSPACE: '1' });
  const syncOnly = builtInMcpServers(src, { NANOCLAW_AUGENT_SYNC_FILES: '1' });
  expect(syncOnly.augents).toBeUndefined();
  expect((await catalog(enabled.augents!)).tools).toEqual(['workspace_delete', 'workspace_recover']);
  expect((await catalog(enabled.nanoclaw!)).tools).not.toContain('workspace_delete');
});

test('both switches off: real filesystem server only sees an empty read-only root', async () => {
  const config = builtInMcpServers(src, {}).filesystem!;
  if (config.type === 'http') throw new Error('Expected stdio');
  const client = new Client({ name: 'empty-filesystem-test', version: '1.0' });
  try {
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args, stderr: 'pipe' }));
    const roots = await client.callTool({ name: 'list_allowed_directories', arguments: {} });
    const result = JSON.stringify(roots.content);
    expect(result).toContain('augents-filesystem-empty-');
    expect(result).not.toContain('/workspace/');
    const denied = await client.callTool({ name: 'list_directory', arguments: { path: '/workspace/work' } });
    expect(denied.isError).toBe(true);
    expect((await client.listTools()).tools.map(t => t.name)).not.toContain('write_file');
  } finally { await client.close(); }
});

test('Augent ATL registers exactly its six approved tools, opt-in only', async () => {
  const enabled = builtInMcpServers(src, { NANOCLAW_AUGENT_ATL: '1' });
  expect((await catalog(enabled.augents!)).tools).toEqual([
    'get_current_status', 'get_goal_progress', 'list_activity_types', 'list_intervals', 'log_interval', 'time_report',
  ]);
  expect((await catalog(enabled.nanoclaw!)).tools).not.toContain('log_interval');
});

test('Calendar is an independent, opt-in Augents package with two read tools', async () => {
  const enabled = builtInMcpServers(src, { NANOCLAW_AUGENT_CALENDAR: '1' });
  expect((await catalog(enabled.augents!)).tools).toEqual(['calendar_list_events', 'calendar_search_events']);
  expect((await catalog(enabled.nanoclaw!)).tools).not.toContain('calendar_search_events');
});

test('Observations controller exposes only two tools on the Augents server when enabled', async () => {
  const enabled = builtInMcpServers(src, { NANOCLAW_OBSERVATIONS_CONTROLLER: '1' });
  expect(await catalog(enabled.augents!)).toEqual({
    name: 'augents',
    tools: ['get_obs_settings', 'update_obs_settings'],
  });
  expect((await catalog(enabled.nanoclaw!)).tools).not.toContain('get_obs_settings');
  expect(builtInMcpServers(src, { NANOCLAW_OBSERVATIONS_CONTROLLER: '0' }).augents).toBeUndefined();
});
