import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerAugentAdapters } from './start-framework-host.mjs';

test('register only the compiled enabled identities, shadow automatic registrations, and preserve exact scoped credentials', () => {
  const registrations = new Map(
    ['cli', 'slack', 'slack-a', 'slack-b', 'slack-disabled', 'other-channel'].map((k) => [
      k,
      {
        factory() {
          throw new Error('Automatic factory unexpectedly ran');
        },
      },
    ]),
  );
  const registry = {
    getRegisteredChannelNames: () => [...registrations.keys()],
    registerChannelAdapter: (key, registration) => registrations.set(key, registration),
  };
  const built = [];
  const slack = {
    SLACK_DEFAULTS: {},
    createSlackBridge(options) {
      built.push(options);
      return { instance: options.instanceKey, setup() {}, deliver() {} };
    },
  };
  const settings = {
    routes: ['a', 'b'].map((key) => ({
      id: 'Augent-' + key,
      target: {
        instance: 'slack-' + key,
        ownerUserId: 'slack:U' + key.toUpperCase(),
        platformId: 'slack:D' + key.toUpperCase(),
        sessionId: 's-' + key,
      },
      slackCredentialSuffix: key.toUpperCase(),
    })),
  };
  registerAugentAdapters(settings, registry, slack);
  const enabled = [...registrations.values()].map((reg) => reg.factory()).filter(Boolean);
  assert.deepEqual(
    enabled.map((adapter) => adapter.instance),
    ['slack-a', 'slack-b'],
  );
  assert.deepEqual(built, [
    { envKeySuffix: 'A', instanceKey: 'slack-a' },
    { envKeySuffix: 'B', instanceKey: 'slack-b' },
  ]);
  const a = enabled[0],
    b = enabled[1];
  assert.throws(() => a.deliver('slack:DB', null, { kind: 'chat', content: { text: 'x' }, deliveryId: 's-a:msg' }));
  assert.throws(() => b.deliver('slack:DB', null, { kind: 'chat', content: { text: 'x' }, deliveryId: 's-a:msg' }));
  b.deliver('slack:DB', null, { kind: 'chat', content: { text: 'x' }, deliveryId: 's-b:msg' });

  registerAugentAdapters({ ...settings, routes: [settings.routes[0]] }, registry, slack);
  assert.equal(registrations.get('slack-b').factory(), null);
});

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { readDeploymentSettings } from './deployment-settings.mjs';
import { prepareDeployment } from './start-framework-host.mjs';

test('prepare the actual generated host configs and group instructions for enabled routes only', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'augents-launch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, content) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
  const agents = {},
    bindings = {};
  for (const id of ['A', 'B', 'C']) {
    agents['Augent' + id] = {
      enabled: id !== 'C',
      provider: 'codex',
      observations_mode: 'none',
      instructions_dir: 'agent-' + id,
      features: { sync_files: id === 'A' },
    };
    bindings['Augent' + id] = {
      groupFolder: 'g-' + id,
      slackCredentialSuffix: id,
      target: {
        augentId: 'group-' + id,
        sessionId: 's-' + id,
        messagingGroupId: 'm-' + id,
        instance: 'slack-' + id.toLowerCase(),
        ownerUserId: 'slack:UTEST',
        platformId: 'slack:DTEST' + id,
      },
    };
    write('settings/agent-' + id + '/persona.md', '# Persona\nPersona ' + id + '\n');
    write('state/runtime/groups/g-' + id + '/instructions.prepend.md', 'old ' + id);
  }
  write('settings/augents-settings.json', agents);
  write('settings/observations-settings.json', {});
  const env = write(
    'settings/.env',
    'SLACK_BOT_TOKEN_A=fixture-A\nSLACK_APP_TOKEN_A=fixture-app-A\nSLACK_BOT_TOKEN_B=fixture-B\nSLACK_APP_TOKEN_B=fixture-app-B\n',
  );
  fs.symlinkSync(env, path.join(root, 'state/runtime/.env'));
  write('state/augent-bindings.json', bindings);
  const shared = '# Augent Instructions\nGeneric English instructions.\n';
  write('templates/augents/augent-instructions.md', shared);
  const dbdir = path.join(root, 'state/runtime/data');
  fs.mkdirSync(dbdir);
  const db = new DatabaseSync(path.join(dbdir, 'v2.db'));
  db.exec(`CREATE TABLE agent_groups(id TEXT,folder TEXT);
    CREATE TABLE sessions(id TEXT,agent_group_id TEXT,messaging_group_id TEXT,thread_id TEXT,status TEXT);
    CREATE TABLE messaging_groups(id TEXT,channel_type TEXT,platform_id TEXT,instance TEXT,is_group INTEGER,detached_at TEXT,denied_at TEXT);
    CREATE TABLE messaging_group_agents(messaging_group_id TEXT,agent_group_id TEXT,session_mode TEXT);`);
  for (const id of ['A', 'B']) {
    const { target, groupFolder } = bindings['Augent' + id];
    db.prepare('INSERT INTO agent_groups VALUES(?,?)').run(target.augentId, groupFolder);
    db.prepare("INSERT INTO sessions VALUES(?,?,?,NULL,'active')").run(
      target.sessionId,
      target.augentId,
      target.messagingGroupId,
    );
    db.prepare("INSERT INTO messaging_groups VALUES(?,'slack',?,?,0,NULL,NULL)").run(
      target.messagingGroupId,
      target.platformId,
      target.instance,
    );
    db.prepare("INSERT INTO messaging_group_agents VALUES(?,?,'shared')").run(target.messagingGroupId, target.augentId);
  }
  db.close();
  const result = readDeploymentSettings(root);
  const wrong = {
    ...result,
    routes: result.routes.map((r) => ({ ...r, groupFolder: r.id === 'AugentA' ? 'g-B' : 'g-A' })),
  };
  assert.throws(() => prepareDeployment(wrong, root), /group folder does not match/);
  const files = prepareDeployment(result, root);
  const manifest = JSON.parse(fs.readFileSync(files.hostManifest, 'utf8'));
  assert.deepEqual(
    manifest.routes.map((r) => r.id),
    ['AugentA', 'AugentB'],
  );
  assert.doesNotMatch(JSON.stringify(manifest), /fixture-app/);
  for (const id of ['A', 'B']) {
    assert.equal(
      fs.readFileSync(path.join(root, 'state/runtime/groups/g-' + id + '/instructions.prepend.md'), 'utf8'),
      '# Persona\nPersona ' + id + '\n' + shared,
    );
  }
  assert.equal(fs.readFileSync(path.join(root, 'state/runtime/groups/g-C/instructions.prepend.md'), 'utf8'), 'old C');
  assert.ok(fs.statSync(path.join(root, 'state/synced-files/AugentA')).isDirectory());
  assert.equal(fs.existsSync(path.join(root, 'state/synced-files/AugentB')), false);
});
