/**
 * NanoClaw Agent Runner v2
 *
 * Runs inside a container. All message IO goes through the registered mailbox.
 *
 * Config is read from /workspace/agent/container.json (mounted RO).
 * The host also passes TZ, gateway networking and web search policy via env.
 *
 * Mount structure:
 *   /workspace/
 *     mailbox state     ← selected implementation
 *     .heartbeat        ← container touches for liveness detection
 *     outbox/           ← outbound files
 *     agent/            ← agent group folder (CLAUDE.md, container.json, working files)
 *       CLAUDE.md       ← composed project document (RO nested mount)
 *       container.json  ← per-group config (RO nested mount)
 *   /app/src/           ← shared agent-runner source (RO)
 *   /app/skills/        ← shared skills (RO)
 *   /home/node/.claude/ ← Claude SDK state + skill symlinks (RW)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { trustGatewayCaForChromium } from './browser-trust.js';
import { loadConfig } from './config.js';
import { selectWebSearchServers } from './web-search.js';
import { buildSystemPromptAddendum } from './destinations.js';
import { getTaskSeriesId } from './db/session-routing.js';
import { MEMORY_SESSION_HOOK } from './memory/session-hook.js';
// Module barrel — loads registration modules, including the singular mailbox slot.
import './modules/index.js';
import { getAgentMailbox, readMailboxContext } from './mailbox/index.js';
// Providers barrel — each enabled provider self-registers on import.
// Provider skills append imports to providers/index.ts.
import './providers/index.js';
// Provider-contracts barrel — each provider's runtime contract attaches to its
// registration on import. Provider skills append imports to
// provider-contracts/index.ts alongside the providers barrel line.
import './provider-contracts/index.js';
import { createProvider } from './providers/factory.js';
import { getProviderRuntimeContract, requireProviderName } from './providers/provider-registry.js';
import { resolvePluginServer } from './plugin-mcp.js';
import { registerProviderMemorySessionHook } from './provider-contracts/realize.js';
import { builtInMcpServers } from './mcp-tools/built-in-servers.js';
import { runPollLoop } from './poll-loop.js';

function log(msg: string): void {
  console.error(`[agent-runner] ${msg}`);
}

const CWD = '/workspace/agent';

async function main(): Promise<void> {
  const config = loadConfig();
  const providerName = requireProviderName(config.provider);
  const mailbox = getAgentMailbox();
  await mailbox.start(await readMailboxContext());

  log(`Starting v2 agent-runner (provider: ${providerName})`);

  fs.mkdirSync('/workspace/work', { recursive: true });

  // The agent browser trusts only NSS, not the gateway CA env vars.
  trustGatewayCaForChromium({ log });

  // Runtime-generated system-prompt addendum: agent identity (name) plus
  // the live destinations map. Everything else (capabilities, per-module
  // instructions, per-channel formatting) is loaded by Claude Code from
  // /workspace/agent/CLAUDE.md — one flat file the host composes per spawn
  // with every instruction source inlined, no imports. Memory is supplied
  // separately by each provider's native lifecycle hook.
  const taskId = getTaskSeriesId();
  const instructions = buildSystemPromptAddendum(
    config.assistantName || undefined,
    taskId ? { kind: 'task', taskId } : { kind: 'chat' },
  );

  // Discover additional directories mounted at /workspace/extra/*
  const additionalDirectories = ['/workspace/work'];
  const extraBase = '/workspace/extra';
  if (fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        additionalDirectories.push(fullPath);
      }
    }
    if (additionalDirectories.length > 0) {
      log(`Additional directories: ${additionalDirectories.join(', ')}`);
    }
  }

  // The built-in servers run in the same container as independent stdio processes.
  const sourceDir = path.dirname(fileURLToPath(import.meta.url));
  const mcpServers = builtInMcpServers(sourceDir, process.env);

  for (const [name, serverConfig] of Object.entries(
    selectWebSearchServers(config.mcpServers, process.env.NANOCLAW_WEB_SEARCH_BACKEND),
  )) {
    if (name === 'augents' || (name === 'filesystem' && mcpServers.filesystem)) {
      log(`Ignoring a configured MCP server with the reserved name ${name}`);
      continue;
    }
    // Plugin-shipped servers get ${PLUGIN_ROOT}/${PLUGIN_DATA} expansion and
    // the two injected env vars; everything else passes through untouched.
    mcpServers[name] = resolvePluginServer(serverConfig);
    log(
      serverConfig.type === 'http'
        ? `Additional MCP server: ${name} (HTTP)`
        : `Additional MCP server: ${name} (${serverConfig.command})`,
    );
  }

  const provider = createProvider(providerName, {
    assistantName: config.assistantName || undefined,
    mcpServers,
    env: { ...process.env },
    additionalDirectories: additionalDirectories.length > 0 ? additionalDirectories : undefined,
    model: providerName === 'codex' ? process.env.NANOCLAW_CODEX_MODEL || config.model : config.model,
    effort: providerName === 'codex' ? process.env.NANOCLAW_CODEX_REASONING_EFFORT || config.effort : config.effort,
    speed: config.speed,
  });
  registerProviderMemorySessionHook(providerName, provider, MEMORY_SESSION_HOOK);

  try {
    await runPollLoop({
      provider,
      providerContract: getProviderRuntimeContract(providerName),
      providerName,
      cwd: CWD,
      systemContext: { instructions },
    });
  } finally {
    await mailbox.stop();
  }
}

main().catch((err) => {
  log(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
