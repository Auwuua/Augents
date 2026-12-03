import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { createDeploymentATLProvider, createATLProvider } from './index.js';
import { createATLScheduler, scheduleInstant, type ATLScheduleConfig, type ATLScheduleDecision } from './scheduler.js';

const USAGE = [
  'Usage: pnpm run observations:schedule replay --fixture <path>',
  '       pnpm run observations:schedule <once|watch> --config <path> [--deployment-root <path>]',
].join('\n');

interface ReplayStep {
  at: string;
  current?: unknown;
  latest?: unknown;
  currentHttpStatus?: number;
  latestHttpStatus?: number;
}

function write(decision: ATLScheduleDecision) {
  process.stdout.write(JSON.stringify(decision) + '\n');
}

async function replay(file: string) {
  const fixture = JSON.parse(await readFile(file, 'utf8')) as { config: ATLScheduleConfig; steps: ReplayStep[] };
  if (!Array.isArray(fixture.steps) || fixture.steps.length === 0) throw new TypeError('Replay requires timed steps.');
  const times = fixture.steps.map((step) => scheduleInstant(step.at));
  if (times.some((time, index) => index > 0 && time < times[index - 1]))
    throw new TypeError('Replay times must be ordered.');

  let index = 0;
  const now = () => times[index];
  const provider = createATLProvider({
    token: 'synthetic-schedule',
    timezone: fixture.config.timezone,
    freshnessMs: 0,
    now,
    fetch: async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/types') return Response.json([]);
      const step = fixture.steps[index];
      const current = pathname === '/api/activities';
      if (!current && pathname !== '/api/intervals') return new Response(null, { status: 404 });
      const body = current ? step.current : step.latest;
      const status = (current ? step.currentHttpStatus : step.latestHttpStatus) ?? (body === undefined ? 503 : 200);
      return body === undefined ? new Response(null, { status }) : Response.json(body, { status });
    },
  });

  const scheduler = createATLScheduler(fixture.config, provider, now);
  for (; index < times.length; index += 1) write(await scheduler.tick());
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'deployment-root': { type: 'string' },
      config: { type: 'string' },
      fixture: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE + '\n');
    return;
  }

  const [command] = positionals;
  const root = values['deployment-root'];
  if (positionals.length === 1 && command === 'replay' && values.fixture && !values.config && !root) {
    await replay(values.fixture);
    return;
  }
  if (positionals.length !== 1 || (command !== 'once' && command !== 'watch') || !values.config || values.fixture) {
    throw new TypeError('Invalid schedule command.');
  }

  const config = JSON.parse(await readFile(values.config, 'utf8')) as ATLScheduleConfig;
  const provider = createDeploymentATLProvider(root === undefined ? undefined : path.resolve(root), {
    timezone: config.timezone,
    freshnessMs: 0,
  });
  const scheduler = createATLScheduler(config, provider);
  for (;;) {
    const decision = await scheduler.tick();
    write(decision);
    if (command === 'once' || !decision.nextQueryAt) return;
    for (
      let remaining = Date.parse(decision.nextQueryAt) - Date.now();
      remaining > 0;
      remaining = Date.parse(decision.nextQueryAt) - Date.now()
    ) {
      await delay(Math.min(remaining, 30 * 60_000));
    }
  }
}

void main().catch((error: unknown) => {
  if (error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError) {
    process.stderr.write(`Invalid observations schedule input.\n${USAGE}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write('Observations schedule could not run.\n');
    process.exitCode = 1;
  }
});
