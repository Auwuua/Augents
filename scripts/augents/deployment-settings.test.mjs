import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  readDeploymentSettings,
  materializeHostSettings,
  prepareSyncedFiles,
  syncStandingInstructions,
} from './deployment-settings.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-compile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = path.join(root, 'settings');
  for (const folder of ['augent-a', 'augent-b']) {
    const dir = path.join(settings, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'persona.md'), '# Persona\n');
    fs.writeFileSync(path.join(dir, 'augent-instructions.md'), '# Augent Instructions\n');
  }
  fs.mkdirSync(path.join(root, 'state'));
  const agent = (x, mode) => ({
    enabled: true,
    observations_mode: mode,
    provider: 'codex',
    instructions_dir: 'augent-' + x.toLowerCase(),
    features: { schedule_checkin: true, atl: true },
  });
  const binding = (x) => ({
    groupFolder: 'fixture-' + x,
    slackCredentialSuffix: x,
    target: {
      augentId: 'ag-' + x,
      sessionId: 's-' + x,
      messagingGroupId: 'mg-' + x,
      ownerUserId: 'slack:UTEST',
      platformId: 'slack:DTEST' + x,
      instance: 'slack-' + x.toLowerCase(),
    },
  });
  const agents = { AugentA: agent('A', 'caretaker'), AugentB: agent('B', 'periodic') };
  const bindings = { AugentA: binding('A'), AugentB: binding('B') };
  let env =
    'ATL_TOKEN=fake-atl\nSLACK_BOT_TOKEN_A=fake-bot-a\nSLACK_APP_TOKEN_A=fake-app-a\nSLACK_BOT_TOKEN_B=fake-bot-b\nSLACK_APP_TOKEN_B=fake-app-b\n';
  function read() {
    fs.writeFileSync(path.join(settings, '.env'), env);
    fs.writeFileSync(path.join(settings, 'augents-settings.json'), JSON.stringify(agents));
    fs.writeFileSync(
      path.join(settings, 'observations-settings.json'),
      JSON.stringify({
        sleepTypeIds: ['sleep'],
        routineWindows: { AugentB: { windowStart: '19:00', windowEnd: '23:00' } },
      }),
    );
    fs.writeFileSync(path.join(root, 'state', 'augent-bindings.json'), JSON.stringify(bindings));
    return readDeploymentSettings(root);
  }
  return {
    root,
    settings,
    agents,
    bindings,
    read,
    setEnv: (value) => {
      env = value;
    },
  };
}

test('compiles two explicitly bound independent routes without persisting credentials', (t) => {
  const f = fixture(t);
  const result = f.read();
  assert.equal(result.routes.length, 2);
  assert.equal(result.routes[0].features.atl, true);
  assert.equal(result.routes[1].features.atl, false);
  assert.equal(result.config.target.sessionId, 's-A');
  assert.equal(result.config.routineTargets[0].ruleId, 'AugentB');
  const files = materializeHostSettings(result);
  assert.doesNotMatch(fs.readFileSync(files.hostManifest, 'utf8'), /fake-/);
  assert.doesNotMatch(fs.readFileSync(files.observationsConfig, 'utf8'), /fake-/);
  assert.equal(result.routes[1].slackCredentials.botToken, 'fake-bot-b');
});

test('disabled entries do not require bindings and their state is not touched', (t) => {
  const f = fixture(t);
  delete f.bindings.AugentB;
  f.agents.AugentB.enabled = false;
  const stale = path.join(f.root, 'state', 'synced-files', 'AugentB');
  fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, 'fixture.txt'), 'keep');
  const result = f.read();
  materializeHostSettings(result);
  const route = result.routes[0];
  prepareSyncedFiles({ sync: route.features.sync_files, ...route.paths });
  assert.equal(result.routes.length, 1);
  assert.equal(result.config.routineTargets.length, 0);
  assert.equal(fs.readFileSync(path.join(stale, 'fixture.txt'), 'utf8'), 'keep');
});

test('rejects overlapping bindings, missing credentials and unsafe instruction paths', (t) => {
  const f = fixture(t);
  f.bindings.AugentB.target.sessionId = 's-A';
  assert.throws(f.read, /overlapping sessionId/);
  f.bindings.AugentB.target.sessionId = 's-B';
  f.agents.AugentB.instructions_dir = '../state';
  assert.throws(f.read, /inside its directory/);
  f.agents.AugentB.instructions_dir = 'augent-b';
  f.setEnv('ATL_TOKEN=fixture\nSLACK_APP_TOKEN_A=only-app\n');
  assert.throws(f.read, /missing matching Slack/);
});

test('maintains the original deployment fallback without granting it to another route', (t) => {
  const f = fixture(t);
  delete f.agents.AugentA.observations_mode;
  delete f.bindings.AugentA.groupFolder;
  delete f.bindings.AugentA.slackCredentialSuffix;
  assert.throws(f.read, /set observations_mode/);
  f.agents.AugentB.enabled = false;
  const data = path.join(f.root, 'state/runtime/data');
  fs.mkdirSync(data, { recursive: true });
  const db = new DatabaseSync(path.join(data, 'v2.db'));
  db.exec('CREATE TABLE agent_groups(id TEXT PRIMARY KEY, folder TEXT NOT NULL)');
  db.prepare('INSERT INTO agent_groups VALUES(?,?)').run(f.bindings.AugentA.target.augentId, 'actual-enrolled-folder');
  db.close();
  assert.equal(f.read().routes[0].groupFolder, 'actual-enrolled-folder');
});

test('none mode remains bound for non-observation capabilities without enabling scans', (t) => {
  const f = fixture(t);
  f.agents.AugentB.observations_mode = 'none';
  const result = f.read();
  assert.equal(result.config.routineTargets[0].scheduleEnabled, false);
  assert.equal(result.routes[1].features.self_awaken, true);
});

test('assembles each private persona with one identical English instructions section', (t) => {
  const f = fixture(t);
  const sharedFile = path.join(f.root, 'shared.md');
  const shared = '# Augent Instructions\nShared instruction.\n';
  fs.writeFileSync(sharedFile, shared);
  const assembled = f.read().routes.map((route, index) => {
    const dir = path.join(f.root, route.groupFolder);
    const persona = '# Persona\n' + (index === 0 ? '管家 Lizz\n' : 'Friend Laow\n');
    fs.writeFileSync(path.join(route.instructionsDir, 'persona.md'), persona);
    fs.mkdirSync(dir);
    syncStandingInstructions(route.instructionsDir, dir, sharedFile);
    const rendered = fs.readFileSync(path.join(dir, 'instructions.prepend.md'), 'utf8');
    assert.equal(rendered, persona + shared);
    return rendered;
  });
  assert.notEqual(...assembled);
});

test('a route credential suffix cannot resolve to another adapter identity', (t) => {
  const f = fixture(t);
  f.bindings.AugentB.slackCredentialSuffix = 'A';
  assert.throws(f.read, /suffix must match the instance name/);
  f.bindings.AugentB.slackCredentialSuffix = 'B';
  f.bindings.AugentB.target.instance = 'slack-B';
  assert.throws(f.read, /Invalid Slack instance name/);
});
