#!/usr/bin/env node
/** First-run directory setup and local enrollment for an Augents deployment.
 * The real model/gateway login and image build remain upstream's own steps. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { readDeploymentSettings } from './deployment-settings.mjs';
import { prepareDeployment, verifyEnrolledBindings } from './start-framework-host.mjs';
import { enrollSlack } from './enroll-slack.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = (name) => path.join(source, 'docs/fixtures', name);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const body = (data) => JSON.stringify(data, null, 2) + '\n';
const privateFile = (file, data) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
const mkdir = (dir) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const inside = (root, candidate) => candidate.startsWith(root + path.sep);

/** Refuse any existing directory, including an empty one: a repeat cannot
 * erase someone's settings, credentials, database or persona. */
export function initDeployment(location) {
  const requested = path.resolve(location);
  const root = path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
  assert.ok(
    !inside(fs.realpathSync(source), root) && root !== fs.realpathSync(source),
    'Choose a Deployment outside the Framework checkout',
  );
  fs.mkdirSync(root, { mode: 0o700 });
  const settings = path.join(root, 'settings');
  const state = path.join(root, 'state');
  const runtime = path.join(state, 'runtime');
  for (const dir of [
    settings,
    state,
    runtime,
    path.join(runtime, 'data'),
    path.join(runtime, 'groups'),
    path.join(root, 'runtime'),
    path.join(runtime, 'home/.config/nanoclaw'),
    path.join(root, 'logs'),
  ])
    mkdir(dir);

  const profiles = read(fixture('augents-settings.example.json'));
  // A new user can run the assistant without disclosing any activity data.
  // They explicitly opt in to ATL-backed caretaker scheduling later. Do not
  // presume that the model used in an example is in their account's catalog.
  profiles.AugentA.observations_mode = 'none';
  profiles.AugentA.features.schedule_checkin = false;
  profiles.AugentA.features.observations_controller = false;
  profiles.AugentA.features.atl = false;
  delete profiles.AugentA.model_params;
  privateFile(path.join(settings, 'augents-settings.json'), body(profiles));
  const preferences = read(fixture('observations-settings.example.json'));
  preferences.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  preferences.sleepTypeIds = [];
  privateFile(path.join(settings, 'observations-settings.json'), body(preferences));
  for (const [id, persona] of [
    ['AugentA', 'assistant-persona.md'],
    ['AugentB', 'companion-persona.md'],
  ]) {
    const dir = path.join(settings, profiles[id].instructions_dir);
    mkdir(dir);
    privateFile(path.join(dir, 'persona.md'), fs.readFileSync(path.join(source, 'templates/augents', persona)));
  }
  // Empty secret slots are intentionally not examples of real tokens. The
  // selected gateway owns the model credential; do not place it here.
  privateFile(
    path.join(settings, '.env'),
    [
      '# Augents private settings; keep this file out of Git.',
      'NANOCLAW_GATEWAY_PROVIDER=onecli',
      'DEFAULT_AGENT_PROVIDER=codex',
      '# The OneCLI setup step writes ONECLI_URL and (if needed) ONECLI_API_KEY.',
      'SLACK_BOT_TOKEN_A=',
      'SLACK_APP_TOKEN_A=',
      'SLACK_BOT_TOKEN_B=',
      'SLACK_APP_TOKEN_B=',
      '# Optional aTimeLogger token. Enable ATL explicitly in the settings.',
      '# ATL_TOKEN=',
      '',
    ].join('\n'),
  );
  fs.symlinkSync(path.relative(runtime, path.join(settings, '.env')), path.join(runtime, '.env'));
  privateFile(path.join(state, 'augent-bindings.json'), body({}));
  privateFile(
    path.join(runtime, 'home/.config/nanoclaw/mount-allowlist.json'),
    body({ allowedRoots: [], blockedPatterns: [] }),
  );
  return root;
}

/** Link only the private assembly checkout. The upstream setup/auth scripts
 * use cwd/.env and cwd/data, so these aliases are crucial for their tokens and
 * recorded provider credential IDs to reach the eventual runtime. */
export function linkAssembly(deployment, framework) {
  const root = fs.realpathSync(deployment);
  const assembled = fs.realpathSync(framework);
  assert.ok(
    inside(path.join(root, 'runtime'), assembled) && fs.existsSync(path.join(assembled, 'package.json')),
    'Clone a separate Framework checkout under Deployment/runtime first',
  );
  const runtime = fs.realpathSync(path.join(root, 'state/runtime'));
  assert.equal(runtime, path.join(root, 'state/runtime'), 'Runtime directory must not be a symlink');
  assert.equal(
    fs.realpathSync(path.join(runtime, '.env')),
    path.join(root, 'settings/.env'),
    'Runtime .env must point to settings/.env',
  );
  const pairs = [
    ['.env', path.join(root, 'settings/.env')],
    ['data', path.join(runtime, 'data')],
    ['groups', path.join(runtime, 'groups')],
  ];
  // Validate all destination paths first; never replace an existing file or
  // directory, even if empty, and never follow a link to someone else's data.
  for (const [name, target] of pairs) {
    assert.equal(fs.realpathSync(target), target, 'Unexpected deployment target');
    const dest = path.join(assembled, name);
    try {
      assert.ok(
        fs.lstatSync(dest).isSymbolicLink() && fs.realpathSync(dest) === target,
        `${name} already exists and is not this deployment's link`,
      );
    } catch (error) {
      if (error.code !== 'ENOENT' || fs.lstatSync(dest, { throwIfNoEntry: false })) throw error;
    }
  }
  for (const [name, target] of pairs) {
    const dest = path.join(assembled, name);
    if (!fs.lstatSync(dest, { throwIfNoEntry: false })) fs.symlinkSync(path.relative(assembled, target), dest);
  }
  return runtime;
}

function assertAssembled(framework) {
  for (const module of [
    'index.js',
    'channels/slack.js',
    'gateway-providers/onecli.js',
    'providers/codex.js',
    'db/connection.js',
    'session-manager.js',
  ]) {
    assert.ok(
      fs.existsSync(path.join(framework, 'dist', module)),
      'Run the documented Augents assembly/build before enrollment or checks',
    );
  }
}

/** Grant exactly the generated, opt-in read-only export roots; preserve any
 * unrelated operator rules. The normal mount policy still checks every mount. */
function syncMountAllowlist(s) {
  const file = path.join(s.runtime, 'home/.config/nanoclaw/mount-allowlist.json');
  const previous = read(file);
  assert.ok(Array.isArray(previous.allowedRoots), 'Invalid mount allowlist');
  const generatedRoot = path.join(path.dirname(s.runtime), 'synced-files');
  const unmanaged = previous.allowedRoots.filter((entry) => !inside(generatedRoot, path.resolve(entry.path)));
  const allowedRoots = [
    ...unmanaged,
    ...s.routes.filter((r) => r.features.sync_files).map((r) => ({ path: r.paths.output, allowReadWrite: false })),
  ];
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    privateFile(temp, body({ ...previous, allowedRoots }));
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export async function checkDeployment(deployment, framework) {
  assertAssembled(framework);
  const s = readDeploymentSettings(deployment);
  verifyEnrolledBindings(s);
  const result = prepareDeployment(s, framework);
  Object.assign(process.env, {
    NANOCLAW_DEPLOYMENT_ROOT: s.runtime,
    NANOCLAW_AUGENTS_CONFIG: result.hostManifest,
    NANOCLAW_OBSERVATIONS_CONFIG: result.observationsConfig,
  });
  const { observationRoutes } = await import(
    pathToFileURL(path.join(framework, 'dist/modules/observations/config.js')).href
  );
  const routes = observationRoutes();
  assert.equal(routes.length, s.routes.length, 'Generated routes do not match');
  for (const route of s.routes) {
    const c = routes.find((r) => r.target.augentId === route.target.augentId);
    assert.ok(c, 'Missing route');
    const configuredCalendar = Object.hasOwn(s.calendars, `observations-calendar-${route.id}.json`);
    assert.ok(!configuredCalendar || c.calendar, `${route.id}: selected Calendar reader configuration is invalid`);
  }
  syncMountAllowlist(s);
  return s.routes.map((r) => {
    const c = routes.find((route) => route.target.augentId === r.target.augentId);
    return {
      id: r.id,
      mode: r.observationMode,
      features: {
        ...r.features,
        schedule_checkin: c.scheduleEnabled !== false,
        observations_controller: c.controllerEnabled === true && c.scheduleEnabled !== false,
      },
    };
  });
}

/** Read-only helper for optional ATL setup; output is only activity names/IDs,
 * not the user's token or timer history. Uses the same /api/types endpoint as
 * Observations and only runs when explicitly requested. */
export async function atlTypes(deployment, fetchImpl = globalThis.fetch) {
  const token = parseEnv(fs.readFileSync(path.join(deployment, 'settings/.env'), 'utf8')).ATL_TOKEN;
  assert.ok(token, 'Set ATL_TOKEN in settings/.env first');
  let data;
  try {
    const r = await fetchImpl('https://app.atimelogger.pro/api/types?includeArchived=true', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) data = await r.json();
  } catch {
    /* Do not echo a transport error or body. */
  }
  assert.ok(Array.isArray(data), 'aTimeLogger types query failed; check the token and network');
  return data
    .filter((t) => typeof t?.id === 'string' && typeof t?.name === 'string')
    .map(({ id, name }) => ({ id, name }));
}

const usage = `Usage:
  node scripts/augents/setup.mjs init --deployment <new-directory>
  node scripts/augents/setup.mjs link --deployment <root> [--framework <private-checkout>]
  node scripts/augents/setup.mjs enroll --deployment <root> --augent <ID> --instance slack-a --owner <Slack-member-ID> [--owner-name <name>] [--framework <private-checkout>]
  node scripts/augents/setup.mjs check --deployment <root> [--framework <private-checkout>]
  node scripts/augents/setup.mjs atl-types --deployment <root>
See docs/augents-deployment.md for the complete workflow.`;
export async function main(argv = process.argv.slice(2), deps = {}) {
  const [command, ...args] = argv;
  if (!command || command === '--help') {
    console.log(usage);
    return;
  }
  assert.ok(['init', 'link', 'enroll', 'check', 'atl-types'].includes(command), usage);
  const { values } = parseArgs({
    args,
    options: {
      deployment: { type: 'string' },
      framework: { type: 'string' },
      augent: { type: 'string' },
      instance: { type: 'string' },
      owner: { type: 'string' },
      'owner-name': { type: 'string' },
    },
  });
  assert.ok(values.deployment, '--deployment is required');
  const accepted =
    command === 'enroll'
      ? ['deployment', 'framework', 'augent', 'instance', 'owner', 'owner-name']
      : command === 'init' || command === 'atl-types'
        ? ['deployment']
        : ['deployment', 'framework'];
  assert.ok(
    Object.keys(values).every((key) => accepted.includes(key)),
    `Unexpected option for ${command}`,
  );
  process.umask(0o077);
  if (command === 'init') {
    initDeployment(values.deployment);
    console.log('Created private Deployment. Edit the settings, then clone and link an assembly checkout.');
    return;
  }
  const deployment = fs.realpathSync(values.deployment);
  if (command === 'atl-types') {
    console.log(body(await atlTypes(deployment, deps.fetch)));
    return;
  }
  const framework = fs.realpathSync(values.framework ?? path.join(deployment, 'runtime/framework'));
  linkAssembly(deployment, framework);
  if (command === 'link') {
    console.log('Linked the private assembly to the deployment .env, data and groups.');
    return;
  }
  assertAssembled(framework);
  if (command === 'enroll') {
    const outcome = await enrollSlack({
      deployment,
      framework,
      id: values.augent,
      instance: values.instance,
      owner: values.owner,
      ownerName: values['owner-name'],
      fetchImpl: deps.fetch,
    });
    console.log(
      `${outcome.id}: ${outcome.created ? 'enrolled' : 'already enrolled'}. No messages were sent. Enable the desired profile in augents-settings.json and run check.`,
    );
    return;
  }
  if (command === 'check') {
    console.log(body(await checkDeployment(deployment, framework)));
    return;
  }
  throw new Error(usage);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
