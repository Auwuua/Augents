import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, data) {
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

export function readCodexModelParams(params, label) {
  if (params === undefined) return {};
  assert.ok(params && typeof params === 'object' && !Array.isArray(params), `${label}.model_params must be an object`);
  const { model, reasoning_effort: effort, context_window: window } = params;
  assert.ok(
    model === undefined || (typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model)),
    `${label}.model_params.model must be a model ID`,
  );
  assert.ok(
    effort === undefined || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort),
    `${label}.model_params.reasoning_effort is not supported by this Codex runner`,
  );
  assert.ok(
    window === undefined || (Number.isSafeInteger(window) && window > 0),
    `${label}.model_params.context_window must be a positive integer`,
  );
  return { model, effort, window };
}

export function syncStandingInstructions(
  sourceDir,
  groupDir,
  sharedFile = path.join(sourceDir, 'augent-instructions.md'),
) {
  const persona = fs.readFileSync(path.join(sourceDir, 'persona.md'), 'utf8');
  const instructions = fs.readFileSync(sharedFile, 'utf8');
  assert.match(persona, /^# Persona[ \t]*\r?\n/, 'persona.md must start with # Persona');
  assert.match(
    instructions,
    /^# Augent Instructions[ \t]*\r?\n/,
    'augent-instructions.md must start with # Augent Instructions',
  );

  const separator = persona.endsWith('\n') ? '' : '\n';
  const rendered = persona + separator + instructions;
  const file = path.join(groupDir, 'instructions.prepend.md');
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, rendered, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// The export is generated state, never the user-managed mapping directory.
export function prepareSyncedFiles({ sync, manifest, output }) {
  const generated = path.dirname(output);
  function requireRealDirectory(dir) {
    try {
      if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) {
        throw new Error('Expected a real synced-files directory');
      }
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }
  if (sync) {
    requireRealDirectory(path.dirname(manifest));
    if (!requireRealDirectory(manifest)) fs.mkdirSync(manifest, { mode: 0o700 });
    if (!requireRealDirectory(generated)) fs.mkdirSync(generated, { mode: 0o700 });
    if (!requireRealDirectory(output)) fs.mkdirSync(output, { mode: 0o700 });
  } else if (requireRealDirectory(generated) && requireRealDirectory(output)) {
    fs.rmSync(output, { recursive: true });
  }
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const slug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const object = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const valid = (x, pattern) => typeof x === 'string' && pattern.test(x);

function inside(root, name, label) {
  assert.ok(typeof name === 'string' && name && !path.isAbsolute(name), `${label} requires a relative path`);
  const result = path.resolve(root, name);
  assert.ok(result.startsWith(root + path.sep), `${label} must stay inside its directory`);
  let cursor = result;
  while (cursor !== root) {
    if (fs.existsSync(cursor)) assert.equal(fs.realpathSync(cursor), cursor, `${label} must not use symlinks`);
    cursor = path.dirname(cursor);
  }
  return result;
}

const boolFeatures = [
  'schedule_checkin',
  'observations_controller',
  'augent_notes',
  'nanoclaw_memory',
  'self_awaken',
  'workspace',
  'sync_files',
  'atl',
  'calendar',
];

export function readDeploymentSettings(deployment, options = {}) {
  deployment = fs.realpathSync(deployment);
  const settings = path.resolve(options.settings ?? path.join(deployment, 'settings'));
  const state = inside(deployment, 'state', 'deployment state');
  const runtime = inside(state, 'runtime', 'runtime');
  const generated = path.resolve(options.generated ?? inside(state, 'generated', 'generated state'));
  const agents = readJson(path.join(settings, 'augents-settings.json'));
  const bindings = readJson(options.bindings ?? path.join(state, 'augent-bindings.json'));
  const obsFile = path.join(settings, 'observations-settings.json');
  const obs = readJson(obsFile);
  assert.ok(object(agents) && object(bindings) && object(obs), 'Settings and bindings must be JSON objects');
  assert.ok(obs.logFeed === undefined || typeof obs.logFeed === 'boolean', 'logFeed must be a boolean');
  const envFile = path.join(settings, '.env');
  const credentials = parseEnv(fs.readFileSync(envFile, 'utf8'));
  assert.ok(
    !credentials.SLACK_INSTANCES && !credentials.SLACK_BOT_TOKEN && !credentials.SLACK_APP_TOKEN,
    'Configure explicit per-route Slack credentials instead of automatic Slack registration',
  );

  // The previous private format supported exactly one caretaker. Resolve
  // a missing folder from its existing enrollment, never a name compiled into
  // the public framework.
  function enrolledFolder(target) {
    const db = new DatabaseSync(path.join(runtime, 'data', 'v2.db'), { readOnly: true });
    try {
      return db.prepare('SELECT folder FROM agent_groups WHERE id=?').get(target.augentId)?.folder;
    } finally {
      db.close();
    }
  }
  const enabled = Object.entries(agents).filter(([, augent]) => augent?.enabled === true);
  assert.ok(enabled.length > 0, 'No enabled Augents');
  const routes = [],
    calendars = {};
  const config = { preferencesFile: path.relative(runtime, obsFile), routineTargets: [] };
  const seen = new Map();
  function unique(key, value, id) {
    const token = JSON.stringify([key, value]);
    assert.ok(!seen.has(token), `${id}: overlapping ${key} with ${seen.get(token)}`);
    seen.set(token, id);
  }

  for (const [id, agent] of enabled) {
    assert.ok(valid(id, identifier), 'Invalid Augent ID');
    const binding = bindings[id];
    assert.ok(
      Object.hasOwn(bindings, id) && object(binding) && object(binding.target),
      `${id}: missing explicit target binding`,
    );
    const target = Object.fromEntries(
      ['augentId', 'sessionId', 'messagingGroupId', 'ownerUserId', 'platformId', 'instance'].map((key) => [
        key,
        binding.target[key],
      ]),
    );
    for (const key of ['augentId', 'sessionId', 'messagingGroupId', 'instance']) {
      assert.ok(valid(target[key], slug), `${id}: invalid binding target ${key}`);
      unique(key, target[key], id);
    }
    assert.match(target.ownerUserId ?? '', /^slack:U[A-Z0-9]+$/, `${id}: invalid Slack owner`);
    assert.match(target.platformId ?? '', /^slack:D[A-Z0-9]+$/, `${id}: binding must point to a Slack DM`);
    unique('Slack DM', target.platformId, id);
    const legacy =
      enabled.length === 1 &&
      agent.observations_mode === undefined &&
      Array.isArray(obs.sleepTypeIds) &&
      obs.sleepTypeIds.length > 0;
    const observationMode = agent.observations_mode ?? (legacy ? 'caretaker' : undefined);
    assert.ok(
      ['caretaker', 'periodic', 'none'].includes(observationMode),
      `${id}: set observations_mode to caretaker, periodic or none`,
    );
    const groupFolder = binding.groupFolder ?? (legacy ? enrolledFolder(target) : undefined);
    assert.ok(valid(groupFolder, slug), `${id}: binding requires a valid groupFolder`);
    unique('groupFolder', groupFolder, id);
    assert.match(target.instance, /^slack-[a-z][a-z0-9-]{0,31}$/, 'Invalid Slack instance name');
    const suffix = binding.slackCredentialSuffix ?? target.instance.slice(6).toUpperCase().replace(/-/g, '_');
    assert.equal(
      suffix,
      target.instance.slice(6).toUpperCase().replace(/-/g, '_'),
      'Slack credential suffix must match the instance name',
    );
    assert.ok(valid(suffix, /^[A-Z][A-Z0-9_]{0,31}$/), `${id}: binding requires slackCredentialSuffix`);
    unique('Slack credential suffix', suffix, id);
    const botToken = credentials['SLACK_BOT_TOKEN_' + suffix],
      appToken = credentials['SLACK_APP_TOKEN_' + suffix];
    assert.ok(botToken && appToken, `${id}: missing matching Slack bot or app token`);
    unique('Slack bot token', botToken, id);
    unique('Slack app token', appToken, id);
    assert.equal(agent.provider, 'codex', `${id}: current Slack enrollment requires a Codex session`);
    const raw = agent.features ?? {};
    assert.ok(object(raw), `${id}: features must be an object`);
    for (const key of boolFeatures)
      assert.ok(raw[key] === undefined || typeof raw[key] === 'boolean', `${id}.features.${key} must be a boolean`);
    assert.ok(
      raw.web_search === undefined || ['off', 'provider', 'nanoclaw'].includes(raw.web_search),
      `${id}: invalid web_search setting`,
    );
    const features = {
      augent_notes: raw.augent_notes !== false,
      nanoclaw_memory: raw.nanoclaw_memory === true,
      self_awaken: raw.self_awaken !== false,
      workspace: raw.workspace === true,
      sync_files: raw.sync_files === true,
      atl: observationMode === 'caretaker' && raw.atl === true,
      calendar: raw.calendar === true,
      web_search: raw.web_search ?? 'provider',
    };
    const instructionsDir = inside(settings, agent.instructions_dir, `${id}.instructions_dir`);
    unique('instructions directory', instructionsDir, id);
    const persona = inside(instructionsDir, 'persona.md', `${id} persona.md`);
    assert.ok(fs.existsSync(persona) && fs.statSync(persona).isFile(), `${id}: missing persona.md`);
    const modelParams = readCodexModelParams(agent.model_params, id);
    const paths = {
      notes: inside(state, `working-notes/${id}.json`, 'working note'),
      manifest: inside(instructionsDir, 'synced-files', 'synced manifest'),
      output: inside(state, `synced-files/${id}`, 'generated synced files'),
    };
    const { quota, leanCodex } = binding;
    assert.ok(leanCodex === undefined || typeof leanCodex === 'boolean', `${id}: leanCodex must be a boolean`);
    if (quota !== undefined)
      assert.ok(
        object(quota) &&
          Number.isFinite(quota.minimumRemainingPercent) &&
          quota.minimumRemainingPercent >= 0 &&
          quota.minimumRemainingPercent <= 100 &&
          (quota.proxyHost === undefined || valid(quota.proxyHost, /^[a-zA-Z0-9.-]+$/)),
        `${id}: invalid quota configuration`,
      );
    const routeConfig = {
      target,
      leanCodex,
      quota,
      scheduleEnabled: observationMode !== 'none' && raw.schedule_checkin === true,
      controllerEnabled: observationMode !== 'none' && raw.observations_controller === true,
    };
    const calendar = obs.calendars?.[id] ?? (observationMode === 'caretaker' ? obs.calendar : undefined);
    if (calendar) {
      const app = path.resolve(settings, calendar.application);
      assert.ok(
        object(calendar) &&
          typeof calendar.application === 'string' &&
          app.endsWith('.app') &&
          fs.statSync(app).isDirectory(),
        `${id}: Calendar reader not found`,
      );
      const filename = `observations-calendar-${id}.json`;
      calendars[filename] = { ...calendar, application: path.relative(generated, app) };
      routeConfig.calendarFile = path.relative(runtime, path.join(generated, filename));
    }
    assert.ok(!features.calendar || calendar, `${id}: calendar tools require an explicitly authorized Calendar reader`);
    if (observationMode === 'caretaker') {
      assert.ok(!config.target, 'Only one caretaker can use the original Observations store');
      assert.ok(credentials.ATL_TOKEN, `${id}: missing ATL credential`);
      assert.ok(
        Array.isArray(obs.sleepTypeIds) &&
          obs.sleepTypeIds.length &&
          obs.sleepTypeIds.every((x) => typeof x === 'string' && x.trim()),
        `${id}: no sleep categories configured`,
      );
      Object.assign(config, routeConfig, { sleepTypeIds: obs.sleepTypeIds, logFeed: obs.logFeed === true });
    } else {
      if (observationMode === 'periodic' && routeConfig.scheduleEnabled) {
        const rule = obs.routineWindows?.[id];
        assert.ok(
          object(rule) &&
            valid(rule.windowStart, clock) &&
            valid(rule.windowEnd, clock) &&
            rule.windowStart !== rule.windowEnd &&
            Number.isInteger(rule.intervalMinutes ?? 30) &&
            (rule.intervalMinutes ?? 30) >= 15 &&
            (rule.intervalMinutes ?? 30) <= 90,
          `${id}: invalid or missing routine window`,
        );
      }
      config.routineTargets.push({ ruleId: id, ...routeConfig, quota: quota ?? null });
    }
    routes.push({
      id,
      target,
      features,
      paths,
      modelParams,
      leanCodex,
      observationMode,
      instructionsDir,
      groupFolder,
      slackCredentialSuffix: suffix,
      provider: agent.provider,
      slackCredentials: { botToken, appToken },
    });
  }
  const hostManifest = {
    routes: routes.map(
      ({ instructionsDir, groupFolder, slackCredentialSuffix, provider, slackCredentials, ...route }) => route,
    ),
  };
  return { runtime, generated, envFile, credentials, config, calendars, hostManifest, routes, bindings };
}

export function materializeHostSettings(settings) {
  fs.mkdirSync(settings.generated, { recursive: true, mode: 0o700 });
  for (const [file, calendar] of Object.entries(settings.calendars))
    writeJson(path.join(settings.generated, file), calendar);
  const observationsConfig = path.join(settings.generated, 'observations-live.json');
  const hostManifest = path.join(settings.generated, 'augents-host.json');
  writeJson(observationsConfig, settings.config);
  writeJson(hostManifest, settings.hostManifest);
  return { observationsConfig, hostManifest };
}
