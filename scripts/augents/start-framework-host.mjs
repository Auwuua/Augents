/** Launch one explicitly configured set of Augents against an assembled NanoClaw
 * checkout. The settings compiler is the sole authority for enabled routes. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import {
  readDeploymentSettings,
  materializeHostSettings,
  syncStandingInstructions,
  prepareSyncedFiles,
} from './deployment-settings.mjs';
import { restrictPrivateDm } from './private-dm.mjs';

export function registerAugentAdapters(settings, registry, slack) {
  const { routes } = settings;
  const enabled = new Set(routes.map((route) => route.target.instance));
  assert.equal(enabled.size, routes.length, 'Duplicate Slack instance');
  // Import-time registrations from NanoClaw skills may include unnamed or
  // disabled bots. Never start them in this explicit private-DM deployment.
  for (const name of registry.getRegisteredChannelNames()) {
    if (!enabled.has(name)) registry.registerChannelAdapter(name, { factory: () => null });
  }
  for (const route of routes) {
    const { target, slackCredentialSuffix } = route;
    const suffix = slackCredentialSuffix;
    assert.match(target.instance, /^slack-[a-z][a-z0-9-]{0,31}$/);
    assert.equal(suffix, target.instance.slice(6).toUpperCase().replace(/-/g, '_'), 'Slack credential suffix mismatch');
    registry.registerChannelAdapter(target.instance, {
      defaults: slack.SLACK_DEFAULTS,
      factory() {
        // The assembled Slack skill itself reads the runtime .env; never put
        // tokens into the generated manifest, child process env or logs.
        const adapter = slack.createSlackBridge({ envKeySuffix: suffix, instanceKey: target.instance });
        assert.ok(adapter, 'Enabled Slack adapter is unavailable');
        assert.equal(adapter.instance, target.instance, 'Slack adapter instance mismatch');
        return restrictPrivateDm(adapter, target, { allowAttachments: true });
      },
    });
  }
}

export function verifyEnrolledBindings(settings) {
  const db = new DatabaseSync(path.join(settings.runtime, 'data', 'v2.db'), { readOnly: true });
  try {
    for (const { target, groupFolder, id } of settings.routes) {
      const group = db.prepare('SELECT folder FROM agent_groups WHERE id=?').get(target.augentId);
      assert.equal(group?.folder, groupFolder, id + ': group folder does not match binding');
      const session = db
        .prepare('SELECT agent_group_id, messaging_group_id, thread_id, status FROM sessions WHERE id=?')
        .get(target.sessionId);
      assert.ok(
        session &&
          session.agent_group_id === target.augentId &&
          session.messaging_group_id === target.messagingGroupId &&
          session.thread_id === null &&
          session.status === 'active',
        id + ': active top-level session does not match binding',
      );
      const dm = db
        .prepare(
          'SELECT channel_type, platform_id, instance, is_group, detached_at, denied_at FROM messaging_groups WHERE id=?',
        )
        .get(target.messagingGroupId);
      assert.ok(
        dm &&
          dm.channel_type === 'slack' &&
          dm.platform_id === target.platformId &&
          dm.instance === target.instance &&
          dm.is_group === 0 &&
          !dm.detached_at &&
          !dm.denied_at,
        id + ': original DM does not match binding',
      );
      const wirings = db
        .prepare('SELECT agent_group_id, session_mode FROM messaging_group_agents WHERE messaging_group_id=?')
        .all(target.messagingGroupId);
      assert.ok(
        wirings.length === 1 && wirings[0].agent_group_id === target.augentId && wirings[0].session_mode === 'shared',
        id + ': expected one shared original DM wiring',
      );
    }
  } finally {
    db.close();
  }
}

export function prepareDeployment(settings, framework) {
  verifyEnrolledBindings(settings);
  const groups = path.join(settings.runtime, 'groups');
  const envFile = settings.envFile;
  const runtimeEnv = path.join(settings.runtime, '.env');
  const expected = fs.realpathSync(envFile);
  assert.equal(fs.realpathSync(runtimeEnv), expected, 'Runtime .env must resolve to the validated settings/.env');
  const shared = path.join(framework, 'templates', 'augents', 'augent-instructions.md');
  assert.ok(fs.statSync(shared).isFile(), 'Shared Augent instructions are missing');
  // Validate every destination before modifying any generated state.
  assert.equal(fs.realpathSync(groups), groups, 'Runtime groups must be a real directory');
  const folders = settings.routes.map((route) => {
    const name = route.groupFolder;
    assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    const groupDir = path.join(groups, name);
    assert.equal(fs.realpathSync(groupDir), groupDir, 'Expected an enrolled real group directory');
    assert.ok(fs.statSync(groupDir).isDirectory(), 'Group folder does not exist');
    return groupDir;
  });
  assert.equal(new Set(folders).size, folders.length, 'Duplicate group folder');
  const paths = materializeHostSettings(settings);
  settings.routes.forEach((route, i) => {
    syncStandingInstructions(route.instructionsDir, folders[i], shared);
    // Only generated exports for enabled agents may be touched.
    prepareSyncedFiles({ sync: route.features.sync_files, manifest: route.paths.manifest, output: route.paths.output });
  });
  return paths;
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: { deployment: { type: 'string' }, framework: { type: 'string' }, 'install-id': { type: 'string' } },
  });
  assert.ok(
    values.deployment && values.framework,
    'Usage: node scripts/augents/start-framework-host.mjs --deployment <root> --framework <assembled checkout>',
  );
  const framework = fs.realpathSync(values.framework);
  const file = (relative) => pathToFileURL(path.join(framework, 'dist', relative)).href;
  for (const module of ['index.js', 'channels/index.js', 'channels/slack.js', 'channels/channel-registry.js']) {
    assert.ok(
      fs.existsSync(path.join(framework, 'dist', module)),
      'Assemble the Slack skill and build the Framework before launch',
    );
  }
  if (values['install-id']) {
    assert.match(values['install-id'], /^[a-z0-9][a-z0-9_-]{0,31}$/);
    process.env.NANOCLAW_INSTALL_ID = values['install-id'];
  }
  process.umask(0o077);
  const settings = readDeploymentSettings(values.deployment);
  const paths = prepareDeployment(settings, framework);
  Object.assign(process.env, {
    NANOCLAW_DEPLOYMENT_ROOT: settings.runtime,
    NANOCLAW_AUGENTS_CONFIG: paths.hostManifest,
    NANOCLAW_OBSERVATIONS_CONFIG: paths.observationsConfig,
    NANOCLAW_SLACK_DM_RECOVERY_CONFIG: paths.observationsConfig,
    HOME: path.join(settings.runtime, 'home'),
  });
  process.chdir(settings.runtime);
  await import(file('channels/index.js'));
  const registry = await import(file('channels/channel-registry.js'));
  const slack = await import(file('channels/slack.js'));
  registerAugentAdapters(settings, registry, slack);
  await import(file('index.js'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
