import { execFileSync, execSync, spawnSync } from 'node:child_process';
import path from 'node:path';

import { applySkill, fullyApplied } from './skill-apply.js';
import { SOURCE_ROOT } from '../src/paths.js';

// The release includes the recipes and the OneCLI and Codex payloads.
// The Slack payload lives on NanoClaw's separate channels branch.
const CHANNELS_COMMIT = '601a613d5a640a6245159ce6027e76ac597a95fa';
const UPSTREAM = 'https://github.com/nanocoai/nanoclaw.git';
const RUNTIME_SKILLS = ['add-onecli', 'add-codex', 'add-slack'];
const SOURCE_DIRECTIVES = new Set(['copy', 'append', 'json-merge']);
const REGISTRY_REFS = { channels: CHANNELS_COMMIT };

async function assembleRuntime(): Promise<void> {
  const available = spawnSync('git', ['cat-file', '-e', `${CHANNELS_COMMIT}^{commit}`], {
    cwd: SOURCE_ROOT,
    stdio: 'ignore',
  });
  if (available.error) throw available.error;
  if (available.status !== 0) {
    execFileSync('git', ['fetch', '--no-tags', UPSTREAM, CHANNELS_COMMIT], {
      cwd: SOURCE_ROOT,
      stdio: 'inherit',
    });
  }

  for (const skill of RUNTIME_SKILLS) {
    const result = await applySkill(path.join(SOURCE_ROOT, '.claude', 'skills', skill), SOURCE_ROOT, {
      mode: 'refresh',
      registryRefs: REGISTRY_REFS,
      resolveRemote(branch) {
        throw new Error(`No registry revision pinned for ${branch}`);
      },
      // Dependencies are installed from the tracked lockfile. Setup, login,
      // service restarts, and deployment configuration belong to the operator.
      includeDirective: (directive) => SOURCE_DIRECTIVES.has(directive.kind),
      exec: (command) => execSync(command, { cwd: SOURCE_ROOT, stdio: 'pipe', encoding: 'utf8' }),
    });
    if (!fullyApplied(result)) {
      const failures = result.agentTasks.map((task) => `line ${task.line}: ${task.reason}`);
      throw new Error(`${skill}: ${[...failures, ...result.deferred].join('\n')}`);
    }
    console.log(`Assembled ${skill}.`);
  }
}

try {
  await assembleRuntime();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
