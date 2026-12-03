import path from 'node:path';
import { parseArgs } from 'node:util';

import { createDeploymentATLProvider } from './index.js';

const USAGE = 'Usage: pnpm run observations <current|latest> [--deployment-root <path>] [--summary]';

async function main(): Promise<void> {
  let args: ReturnType<typeof parseArgs<{ options: typeof flags; allowPositionals: true }>>;
  try {
    args = parseArgs({ options: flags, allowPositionals: true });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    process.stderr.write(USAGE + '\n');
    process.exitCode = 2;
    return;
  }
  const [command] = args.positionals;
  if (args.values.help) {
    process.stdout.write(USAGE + '\n');
    return;
  }
  if (args.positionals.length !== 1 || (command !== 'current' && command !== 'latest')) {
    process.stderr.write(USAGE + '\n');
    process.exitCode = 2;
    return;
  }

  const root = args.values['deployment-root'];
  const provider = createDeploymentATLProvider(root === undefined ? undefined : path.resolve(root));
  const result = command === 'current' ? await provider.getATLCurrentState() : await provider.getATLLatestActivity();
  const { source, availability, observedAt, readFrom, status } = result;
  const output =
    args.values.summary && availability === 'available'
      ? { source, availability, observedAt, readFrom, status }
      : result;
  process.stdout.write(JSON.stringify(output) + '\n');
  if (availability !== 'available') process.exitCode = 1;
}

const flags = {
  'deployment-root': { type: 'string' },
  summary: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

void main().catch(() => {
  process.stderr.write('Observations query failed.\n');
  process.exitCode = 1;
});
