import path from 'node:path';
import type { McpServerConfig } from '../providers/types.js';

/** Keep the two names stable: the model provider derives tool namespaces from these keys. */
export function builtInMcpServers(sourceDir: string, env: NodeJS.ProcessEnv): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {
    nanoclaw: {
      command: 'bun',
      args: ['run', path.join(sourceDir, 'mcp-tools', 'index.ts')],
      env: env.NANOCLAW_MEMORY_TOOLS === '1' ? { NANOCLAW_MEMORY_TOOLS: '1' } : {},
    },
  };
  const augentsEnv: Record<string, string> = {};
  for (const key of ['NANOCLAW_SELF_WAKE', 'NANOCLAW_AUGENT_NOTES']) {
    if (env[key] === '1') augentsEnv[key] = '1';
  }
  if (Object.keys(augentsEnv).length) {
    servers.augents = {
      command: 'bun',
      args: ['run', path.join(sourceDir, 'mcp-tools', 'augents.ts')],
      env: augentsEnv,
    };
  }
  return servers;
}
