import path from 'node:path';
import { fileURLToPath } from 'node:url';

// This module lives one level below the checkout root in both src/ and dist/.
export const SOURCE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const AGENT_RUNNER_SOURCE_DIR = path.join(SOURCE_ROOT, 'container', 'agent-runner', 'src');
export const SHARED_SKILLS_DIR = path.join(SOURCE_ROOT, 'container', 'skills');

/** Resolve the deployment before reading its .env. */
export function getDeploymentRoot(): string {
  return path.resolve(process.env.NANOCLAW_DEPLOYMENT_ROOT || process.cwd());
}
