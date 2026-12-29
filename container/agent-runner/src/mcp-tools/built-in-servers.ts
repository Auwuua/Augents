import { existsSync } from 'node:fs';
import path from 'node:path';
import type { McpServerConfig } from '../providers/types.js';

/** Keep the server names stable: the model provider derives tool namespaces from these keys. */
export function builtInMcpServers(sourceDir: string, env: NodeJS.ProcessEnv): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {
    nanoclaw: {
      command: 'bun',
      args: ['run', path.join(sourceDir, 'mcp-tools', 'index.ts')],
      env: env.NANOCLAW_MEMORY_TOOLS === '1' ? { NANOCLAW_MEMORY_TOOLS: '1' } : {},
    },
  };
  const augentsEnv: Record<string, string> = {};
  for (const key of ['NANOCLAW_SELF_WAKE', 'NANOCLAW_AUGENT_NOTES', 'NANOCLAW_AUGENT_WORKSPACE', 'NANOCLAW_AUGENT_ATL', 'NANOCLAW_AUGENT_CALENDAR', 'NANOCLAW_OBSERVATIONS_CONTROLLER']) {
    if (env[key] === '1') augentsEnv[key] = '1';
  }
  if (Object.keys(augentsEnv).length) {
    servers.augents = {
      command: 'bun',
      args: ['run', path.join(sourceDir, 'mcp-tools', 'augents.ts')],
      env: augentsEnv,
    };
  }
  const work = env.NANOCLAW_AUGENT_WORKSPACE === '1';
  const sync = env.NANOCLAW_AUGENT_SYNC_FILES === '1';
  const entrypoint = ['node_modules', '@modelcontextprotocol', 'server-filesystem', 'dist', 'index.js'];
  const installed = path.join(sourceDir, 'filesystem-mcp', ...entrypoint);
  const bundled = path.join('/opt/augents-filesystem-mcp', ...entrypoint);
  const filesystem = existsSync(bundled) ? bundled : installed;
  const args = [filesystem, '--confine-roots'];
  if (sync) args.push('--read-only-dir', '/workspace/extra/synced-files');
  if (work) args.push('/workspace/work');
  else args.push('--read-only');
  servers.filesystem = work || sync
    ? { command: 'node', args, env: {} }
    : { command: 'node', args: [path.join(sourceDir, 'filesystem-mcp', 'empty-root.mjs'), ...args], env: {} };
  return servers;
}
