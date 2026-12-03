import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import { SocketTransport } from '../../cli/socket-client.js';
import type { ATLScheduleDecision } from '../../observations/scheduler.js';

const checkout = path.resolve(import.meta.dirname, '../../..');
const loader = import.meta.resolve('tsx');
const mode = 'observations-fixture';

interface Result {
  agent_group_id: string;
  session_id: string;
  task_id: string;
  decision: 'silent' | 'would_send';
  recorded_at: string;
}

async function poll<T>(name: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const timeout = Date.now() + 12_000;
  while (Date.now() < timeout) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${name}`);
}

function withDb<T>(file: string, action: (db: Database.Database) => T, readonly = true): T {
  const db = new Database(file, { readonly, fileMustExist: true });
  try {
    return action(db);
  } finally {
    db.close();
  }
}

it('hosts a synthetic ATL replay by stable group ID and deduplicates processing and delivery across restart', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'obs-host-'));
  const home = path.join(root, 'home');
  mkdirSync(home);
  const data = path.join(root, 'data');
  const socket = path.join(data, 'ncl.sock');
  const central = path.join(data, 'v2.db');
  const scheduleFile = path.join(root, 'atl-runtime.json');
  const configFile = path.join(root, 'observations-simulation.json');
  const setAssistant = (id: string) =>
    writeFileSync(configFile, JSON.stringify({ assistantAugentId: id }), { mode: 0o600 });
  setAssistant('missing-group-placeholder');
  const transport = new SocketTransport(socket);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    NANOCLAW_DEPLOYMENT_ROOT: root,
    NANOCLAW_RUNTIME_DRIVER: mode,
    NANOCLAW_GATEWAY_PROVIDER: mode,
    LOG_LEVEL: 'info',
  };
  const readResults = () =>
    withDb(
      central,
      (db) => db.prepare('SELECT * FROM observation_simulation_results ORDER BY task_id').all() as Result[],
    );
  const sessionRows = () =>
    withDb(central, (db) => db.prepare('SELECT id, agent_group_id, thread_id, messaging_group_id FROM sessions').all());

  let callId = 0;
  async function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const frame = await transport.sendFrame({ id: `test-${++callId}`, command, args });
    if (!frame.ok) throw new Error(`${command}: ${frame.error.code}: ${frame.error.message}`);
    return frame.data as T;
  }
  const apply = (decision: unknown) =>
    call<{ status: string; reason?: string; groupId?: string; sessionId?: string; taskId?: string }>(
      'observations-apply',
      { decision },
    );

  async function withHost(run: () => Promise<void>) {
    const child = spawn(
      process.execPath,
      [
        '--import',
        loader,
        '--import',
        path.join(import.meta.dirname, 'testing/host-preload.ts'),
        path.join(checkout, 'src/index.ts'),
      ],
      {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const exited = once(child, 'exit');
    let log = '';
    let succeeded = false;
    const capture = (line: Buffer) => {
      log = (log + line.toString()).slice(-30_000);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    try {
      const status = await poll('Host socket', async () => {
        if (child.exitCode !== null) throw new Error(`Fixture Host exited (${child.exitCode})`);
        if (!existsSync(socket)) return undefined;
        try {
          return await call<{ project_root: string; channels: Array<{ instance: string; connected: boolean }> }>(
            'status',
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return undefined;
          throw error;
        }
      });
      expect(status.project_root).toBe(realpathSync(root));
      expect(status.channels.filter((channel) => channel.connected).map((channel) => channel.instance)).toEqual([
        'cli',
      ]);
      await run();
      succeeded = true;
      return log;
    } catch (error) {
      throw new Error(`Host fixture failure:\n${log.slice(-8000)}`, { cause: error });
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      const forceStop = setTimeout(() => child.kill('SIGKILL'), 4000);
      try {
        const [code, signal] = await exited;
        if (succeeded) expect({ code, signal }).toEqual({ code: 0, signal: null });
      } finally {
        clearTimeout(forceStop);
      }
    }
  }

  function replay(assistantId: string): ATLScheduleDecision[] {
    const fixture = JSON.parse(readFileSync(path.join(checkout, 'docs/fixtures/atl-runtime-schedule.json'), 'utf8'));
    fixture.config.assistantAugentId = assistantId;
    writeFileSync(scheduleFile, JSON.stringify(fixture));
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        loader,
        path.join(checkout, 'src/observations/schedule-cli.ts'),
        'replay',
        '--fixture',
        scheduleFile,
      ],
      {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(child.status, child.stderr).toBe(0);
    return child.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  const groupName = 'Synthetic Butler';
  let assistantId!: string;
  let controlId!: string;
  let sessionId!: string;
  let first!: Result;
  let inbound!: string;
  let outbound!: string;
  const countDeliveries = () =>
    withDb(
      inbound,
      (db) => (db.prepare("SELECT COUNT(*) AS n FROM delivered WHERE status = 'delivered'").get() as { n: number }).n,
    );

  try {
    const stamp = spawnSync(
      process.execPath,
      ['--import', loader, path.join(checkout, 'scripts/upgrade-state.ts'), 'set'],
      { cwd: root, env, encoding: 'utf8', timeout: 10_000 },
    );
    expect(stamp.status, stamp.stderr).toBe(0);
    const firstBootLog = await withHost(async () => {
      const assistant = await call<{ id: string; name: string }>('groups-create', {
        name: groupName,
        folder: 'fixture-assistant',
      });
      const control = await call<{ id: string; name: string }>('groups-create', {
        name: groupName,
        folder: 'fixture-control',
      });
      expect(assistant.name).toBe(control.name);
      assistantId = assistant.id;
      controlId = control.id;
      expect(assistantId).not.toBe(controlId);
      const [regular, busy, firstWake, secondWake, unavailable] = replay(assistantId);
      expect([regular.outcome, busy.outcome, firstWake.outcome, secondWake.outcome, unavailable.outcome]).toEqual([
        'skip',
        'defer',
        'wake',
        'wake',
        'defer',
      ]);
      expect(busy.checks.bedtime).toBe('calendar_busy');
      expect(unavailable.checks.bedtime).toBe('atl_current_unknown');
      const cli = spawnSync(
        process.execPath,
        [
          '--import',
          loader,
          path.join(checkout, 'src/cli/client.ts'),
          'observations',
          'apply',
          '--stdin-json',
          '--json',
        ],
        { cwd: root, env, input: JSON.stringify({ decision: regular }), encoding: 'utf8', timeout: 5000 },
      );
      expect(cli.status, cli.stderr).toBe(0);
      expect(JSON.parse(cli.stdout)).toMatchObject({ ok: true, data: { status: 'ignored', reason: 'skip' } });
      setAssistant(groupName);
      expect(await apply(firstWake)).toEqual({ status: 'ignored', reason: 'assistant_group_missing' });
      setAssistant(assistantId);
      expect(await apply({ ...firstWake, wake: { ...firstWake.wake, targetAugentId: controlId } })).toEqual({
        status: 'ignored',
        reason: 'scheduler_target_mismatch',
      });
      for (const decision of [regular, busy, unavailable]) {
        expect(await apply(decision)).toEqual({ status: 'ignored', reason: decision.outcome });
      }
      expect(sessionRows()).toEqual([]);
      expect(readResults()).toEqual([]);

      const wake = firstWake.wake!;
      const withExtraFields = {
        ...firstWake,
        wake: {
          ...wake,
          rawResponse: 'ignored-fixture-value',
          evidence: wake.evidence.map((entry) => ({ ...entry, credentials: 'ignored-fixture-value' })),
        },
      };
      const receipts = await Promise.all([apply(withExtraFields), apply(withExtraFields)]);
      expect(receipts.map((receipt) => receipt.status).sort()).toEqual(['duplicate', 'queued']);
      expect(receipts.every((receipt) => receipt.groupId === assistantId)).toBe(true);
      sessionId = receipts[0].sessionId!;
      inbound = path.join(data, 'v2-sessions', assistantId, sessionId, 'inbound.db');
      outbound = path.join(data, 'v2-sessions', assistantId, sessionId, 'outbound.db');
      expect(sessionRows()).toEqual([
        { id: sessionId, agent_group_id: assistantId, thread_id: 'system:observations', messaging_group_id: null },
      ]);
      first = await poll('first completed result', () => (countDeliveries() === 1 ? readResults()[0] : undefined));
      expect(first).toMatchObject({
        agent_group_id: assistantId,
        session_id: sessionId,
        decision: 'silent',
        task_id: 'obs-bedtime-2026-12-03-2026-12-03t08-25-00-000z',
      });
      const item = withDb(
        inbound,
        (db) =>
          db.prepare('SELECT kind, content, timestamp FROM messages_in').get() as {
            kind: string;
            content: string;
            timestamp: string;
          },
      );
      expect(item.kind).toBe('task');
      expect(item.timestamp).toBe(firstWake.evaluatedAt);
      expect(item.content).not.toMatch(/ignored-fixture-value|work-timer|categoryId|targetAugentId/);
      expect(JSON.parse(JSON.parse(item.content).prompt)).toEqual({
        purpose: 'assess_reminder',
        reason: wake.reason,
        evidence: wake.evidence.map(({ source, status, availability, observedAt, eventAt }) => ({
          source,
          status,
          availability,
          observedAt,
          eventAt,
        })),
        uncertainty: wake.uncertainty,
      });
      await call('groups-update', { id: assistantId, name: 'Renamed Synthetic Butler' });
    });
    expect(firstBootLog).toContain('assistant_group_missing');
    expect(firstBootLog).toContain('scheduler_target_mismatch');

    // Simulate an interruption after the local result committed and before its delivery acknowledgement.
    withDb(
      inbound,
      (db) => db.prepare('DELETE FROM delivered WHERE message_out_id = ?').run(`${first.task_id}-result`),
      false,
    );
    await withHost(async () => {
      expect(await call('groups-get', { id: assistantId })).toMatchObject({
        id: assistantId,
        name: 'Renamed Synthetic Butler',
      });
      const [, , firstWake, secondWake] = replay(assistantId);
      expect(await apply(firstWake)).toMatchObject({
        status: 'duplicate',
        groupId: assistantId,
        sessionId,
        taskId: first.task_id,
      });
      await poll('retried delivery acknowledgement', () => (countDeliveries() === 1 ? true : undefined));
      expect(readResults()).toEqual([first]);
      expect(await apply(secondWake)).toMatchObject({ status: 'queued', groupId: assistantId, sessionId });
      await poll('second completed result', () => (countDeliveries() === 2 ? true : undefined));
      const results = readResults();
      expect(results).toMatchObject([
        first,
        {
          agent_group_id: assistantId,
          session_id: sessionId,
          task_id: 'obs-bedtime-2026-12-03-2026-12-03t08-40-00-000z',
          decision: 'would_send',
        },
      ]);
      expect(await apply(secondWake)).toMatchObject({ status: 'duplicate', groupId: assistantId, sessionId });
      const processing = withDb(outbound, (db) =>
        db.prepare('SELECT message_id, status FROM processing_ack ORDER BY message_id').all(),
      );
      expect(processing).toEqual(results.map(({ task_id }) => ({ message_id: task_id, status: 'completed' })));
      const kinds = withDb(outbound, (db) =>
        db.prepare('SELECT kind, platform_id, channel_type FROM messages_out ORDER BY seq').all(),
      );
      expect(kinds).toEqual(results.map(() => ({ kind: 'system', platform_id: null, channel_type: null })));
      expect(sessionRows()).toEqual([
        { id: sessionId, agent_group_id: assistantId, thread_id: 'system:observations', messaging_group_id: null },
      ]);
      const evidence = {
        assistantId,
        controlId,
        sessionId,
        processed: processing.length,
        controlSessions: 0,
        ignored: [
          'regular_skip',
          'calendar_busy',
          'atl_current_unknown',
          'assistant_group_missing',
          'scheduler_target_mismatch',
        ],
        replayedAfterRestart: true,
        deliveryRetriedAfterResultCommit: true,
        results: results.map(({ task_id, decision }) => ({ taskId: task_id, decision })),
      };
      const evidenceFile = process.env.AUGENTS_OBSERVATIONS_EVIDENCE;
      if (evidenceFile) writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
