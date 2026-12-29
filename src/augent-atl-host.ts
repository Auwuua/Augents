import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getAtlGoalProgress, goalPeriod } from './augent-atl-goals.js';
import { augentAtlEnabled } from './augent-atl-policy.js';
import { DATA_DIR } from './config.js';
import { registerDeliveryAction } from './delivery.js';
import { readEnvFile } from './env.js';
import { unguarded } from './guard/index.js';
import { originalDM } from './modules/observations/host.js';
import { configuredAugentRoutes } from './augent-route-policy.js';
import { observationRoute, observationsConfig } from './modules/observations/config.js';
import { SOURCE_ROOT } from './paths.js';
import { writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

const tools = new Set(['get_current_status', 'list_activity_types', 'list_intervals', 'time_report', 'log_interval', 'get_goal_progress']);
const idPattern = /^atl-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const unavailable = 'aTimeLogger is not available for this session.';
const unknownWrite = 'aTimeLogger did not confirm the entry; check recent intervals before trying again.';
const resultError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });

function forwardAtlas(name: string, args: object, token: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(SOURCE_ROOT, 'src', 'atl-mcp-bridge', 'bridge.mjs')], {
      env: { ATL_TOKEN: token }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const kill = setTimeout(() => { child.kill(); reject(new Error('Timed out')); }, 13_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 900_000) { child.kill(); reject(new Error('Result too large')); }
    });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(kill);
      if (code !== 0) return reject(new Error('ATL bridge unavailable'));
      try { resolve(JSON.parse(output)); }
      catch { reject(new Error('Invalid ATL response')); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify({ name, args }));
  });
}

export async function handleAugentAtl(content: Record<string, unknown>, session: Session) {
  const { requestId, name, args, requestedAt } = content;
  if (typeof requestId !== 'string' || !idPattern.test(requestId)) return;
  let result: unknown = resultError(unavailable);
  const writing = name === 'log_interval';
  try {
    const config = configuredAugentRoutes() === undefined ? observationsConfig() :
      observationRoute(session.agent_group_id, session.id);
    if (config && augentAtlEnabled(session.agent_group_id, session.id) &&
        session.id === config.target.sessionId && session.agent_group_id === config.target.augentId &&
        await originalDM(config.target) && typeof name === 'string' && tools.has(name) &&
        args && typeof args === 'object' && !Array.isArray(args)) {
      const token = readEnvFile(['ATL_TOKEN']).ATL_TOKEN;
      const now = Date.now();
      if (writing && (typeof requestedAt !== 'number' || requestedAt > now + 10_000 || now - requestedAt > 90_000)) {
        result = resultError(unknownWrite);
      } else if (token) {
        if (writing) {
          // A delivery retry must never repeat a write whose HTTP outcome was unknown.
          const claims = path.join(DATA_DIR, 'augent-atl-write-claims');
          fs.mkdirSync(claims, { recursive: true, mode: 0o700 });
          fs.closeSync(fs.openSync(path.join(claims, requestId), 'wx', 0o600));
        }
        if (name === 'get_goal_progress') {
          let period: ReturnType<typeof goalPeriod> | undefined;
          try { period = goalPeriod(args); } catch { result = resultError('period must be this_week or last_week.'); }
          if (period) {
            const data = await getAtlGoalProgress(period, config.readSettings().timezone, token);
            result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
          }
        } else {
          result = await forwardAtlas(name, args, token);
        }
      }
    }
  } catch {
    result = resultError(writing ? unknownWrite : 'The aTimeLogger query could not be completed.');
  }
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: 'cli-resp-' + requestId,
    kind: 'system',
    timestamp: new Date().toISOString(),
    trigger: false,
    content: JSON.stringify({ type: 'cli_response', requestId, frame: { result } }),
  });
}

registerDeliveryAction('augent_atl_tool', handleAugentAtl,
  unguarded('Exact enabled original private session; only the approved ATL calls are exposed through the Host'));
