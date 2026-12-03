import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const fetchFixture = `
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.origin !== 'https://app.atimelogger.pro' || init.headers.Authorization !== 'Bearer cli-fixture-value')
      throw new Error('Unexpected request');
    if (url.pathname === '/api/activities' && init.method === 'GET')
      return Response.json({activities: [{id:'cli-timer', typeId:'cli-category', status:'RUNNING'}]});
    if (url.pathname === '/api/types' && init.method === 'GET')
      return Response.json([{id:'cli-category',name:'Synthetic CLI category'}]);
    if (url.pathname === '/api/intervals' && init.method === 'POST' && JSON.parse(init.body).timezone === 'America/Los_Angeles')
      return Response.json({number:0,last:true,content:[]});
    throw new Error('Unexpected request');
  };
`;

describe('standalone observations CLI', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'augents-atl-cli-'));
    writeFileSync(path.join(root, '.env'), 'ATL_TOKEN=cli-fixture-value\nTZ=America/Los_Angeles\n', { mode: 0o600 });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function run(...args: string[]) {
    const env = { ...process.env, ATL_TOKEN: undefined, TZ: undefined };
    return spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        'data:text/javascript,' + encodeURIComponent(fetchFixture),
        'src/observations/cli.ts',
        ...args,
        '--deployment-root',
        root,
      ],
      { env, encoding: 'utf8', timeout: 10_000 },
    );
  }

  it('queries current state using the selected deployment, with no Host socket', () => {
    const result = run('current');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'running',
      timers: [{ id: 'cli-timer', category: { id: 'cli-category', name: 'Synthetic CLI category' } }],
    });
    expect(result.stdout).not.toContain('cli-fixture-value');
  });

  it('offers a redacted current summary and a distinct successful empty latest result', () => {
    const summary = run('current', '--summary');
    expect(summary.status, summary.stderr).toBe(0);
    expect(JSON.parse(summary.stdout)).toMatchObject({ status: 'running', availability: 'available' });
    expect(summary.stdout).not.toMatch(/cli-timer|Synthetic CLI category/);

    const latest = run('latest');
    expect(latest.status, latest.stderr).toBe(0);
    expect(JSON.parse(latest.stdout)).toMatchObject({ status: 'empty', activity: null, availability: 'available' });
  });

  it('returns a retrieval exit code for unknown, distinct from bad usage', () => {
    writeFileSync(path.join(root, '.env'), '');
    const result = run('current');
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'unknown', reason: 'missing_token' });
    expect(run('invalid').status).toBe(2);
    expect(run('--unrecognized').status).toBe(2);
  });
});
