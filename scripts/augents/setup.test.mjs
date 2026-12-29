import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { resolveSlackDm } from './enroll-slack.mjs';
import { atlTypes, initDeployment, linkAssembly } from './setup.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const script = path.join(source, 'scripts/augents/setup.mjs');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
function fresh(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'augents-setup-test-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const deployment = path.join(temp, 'Fresh Deployment');
  initDeployment(deployment);
  return {
    temp,
    deployment,
    settings: path.join(deployment, 'settings'),
    runtime: path.join(deployment, 'state/runtime'),
    framework: path.join(deployment, 'runtime/framework'),
  };
}

test('init creates only private templates, safe defaults and no pre-enrolled identity; refuses to overwrite', (t) => {
  const f = fresh(t);
  const env = path.join(f.settings, '.env');
  assert.equal(fs.statSync(env).mode & 0o777, 0o600);
  assert.equal(fs.realpathSync(path.join(f.runtime, '.env')), env);
  assert.deepEqual(read(path.join(f.deployment, 'state/augent-bindings.json')), {});
  assert.equal(fs.existsSync(path.join(f.runtime, 'data/v2.db')), false);
  const defaults = read(path.join(f.settings, 'augents-settings.json'));
  assert.equal(defaults.AugentA.enabled, true);
  assert.equal(defaults.AugentA.observations_mode, 'none');
  assert.equal(defaults.AugentB.enabled, false);
  assert.equal(defaults.AugentA.features.atl, false);
  assert.equal(defaults.AugentB.features.calendar, false);
  assert.equal(defaults.AugentA.model_params, undefined);
  assert.deepEqual(read(path.join(f.settings, 'observations-settings.json')).sleepTypeIds, []);
  assert.match(fs.readFileSync(path.join(f.settings, 'augent-a/persona.md'), 'utf8'), /^# Persona/);
  fs.appendFileSync(env, '# owner edit\n');
  assert.throws(() => initDeployment(f.deployment), /EEXIST/);
  assert.match(fs.readFileSync(env, 'utf8'), /owner edit/);
});

test('link aliases the exact private state and refuses existing credential paths', (t) => {
  const f = fresh(t);
  fs.mkdirSync(f.framework);
  fs.writeFileSync(path.join(f.framework, 'package.json'), '{}');
  const file = path.join(f.framework, '.env');
  fs.writeFileSync(file, 'owner data');
  assert.throws(() => linkAssembly(f.deployment, f.framework), /already exists/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'owner data');
  assert.equal(fs.existsSync(path.join(f.framework, 'data')), false);
  fs.rmSync(file);
  linkAssembly(f.deployment, f.framework);
  linkAssembly(f.deployment, f.framework);
  assert.equal(fs.realpathSync(file), path.join(f.settings, '.env'));
  assert.equal(fs.realpathSync(path.join(f.framework, 'data')), path.join(f.runtime, 'data'));
  assert.throws(() => linkAssembly(f.deployment, source), /private|separate/);
});

test('resolveSlackDm calls only auth.test and conversations.open for the explicit owner; refuses invalid replies without exposing tokens', async () => {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push([url, options]);
    return Response.json(
      url.endsWith('auth.test')
        ? { ok: true, bot_id: 'BFIXTURE', user_id: 'UBOT000000' }
        : { ok: true, channel: { id: 'DFIXTURE01', user: 'UOWNER0000', is_im: true } },
    );
  };
  assert.equal(await resolveSlackDm('fixture-secret-value', 'UOWNER0000', fetch), 'slack:DFIXTURE01');
  assert.deepEqual(
    calls.map((x) => x[0]),
    ['https://slack.com/api/auth.test', 'https://slack.com/api/conversations.open'],
  );
  assert.deepEqual(JSON.parse(calls[1][1].body), { users: 'UOWNER0000', return_im: true });
  assert.equal(calls[0][1].redirect, 'error');
  await assert.rejects(
    resolveSlackDm('fixture-secret-value', 'UOWNER0000', async () =>
      Response.json({ ok: false, error: 'fixture-secret-value' }),
    ),
    (e) => e.message.includes('auth.test') && !e.message.includes('fixture-secret-value'),
  );
  await assert.rejects(
    resolveSlackDm('fixture-secret-value', 'UOWNER0000', async () =>
      Response.json({ ok: true, bot_id: 'BFIXTURE', user_id: 'UOWNER0000' }),
    ),
    /own member/,
  );
  await assert.rejects(
    resolveSlackDm('fixture-secret-value', 'wrong', async () => {
      throw new Error('network must not run');
    }),
    /member ID/,
  );
});

test('ATL helper is explicitly requested, read-only and discards extra fields', async (t) => {
  const f = fresh(t);
  await assert.rejects(
    atlTypes(f.deployment, () => assert.fail('no token, no request')),
    /ATL_TOKEN/,
  );
  fs.appendFileSync(path.join(f.settings, '.env'), 'ATL_TOKEN=synthetic-atl\n');
  assert.deepEqual(
    await atlTypes(f.deployment, async (url, opts) => {
      assert.equal(url, 'https://app.atimelogger.pro/api/types?includeArchived=true');
      assert.equal(opts.method, undefined);
      return Response.json([{ id: 'sleep-fixture', name: 'Sleep', extra: 'ignore' }]);
    }),
    [{ id: 'sleep-fixture', name: 'Sleep' }],
  );
});

// The ordinary script suite has no requirement to install the upstream
// overlays. This integration uses an independently assembled, built checkout
// and its real NanoClaw DB/mailbox implementation. Run it after assembly with
// AUGENTS_TEST_ASSEMBLED_FRAMEWORK=<path>. It does not start any Host, Docker
// container or gateway and every request is intercepted by the preload.
const assembled =
  process.env.AUGENTS_TEST_ASSEMBLED_FRAMEWORK ||
  (fs.existsSync(path.join(source, 'dist/channels/slack.js')) ? source : undefined);
test(
  'fresh CLI enrollment with real migrations, two sessions, permission compilation and no outgoing messages',
  { skip: !assembled && 'Build the isolated assembled checkout and set AUGENTS_TEST_ASSEMBLED_FRAMEWORK' },
  (t) => {
    const f = fresh(t);
    const a = fs.realpathSync(assembled);
    fs.mkdirSync(f.framework);
    fs.copyFileSync(path.join(a, 'package.json'), path.join(f.framework, 'package.json'));
    fs.symlinkSync(path.join(a, 'dist'), path.join(f.framework, 'dist'));
    fs.symlinkSync(path.join(source, 'templates'), path.join(f.framework, 'templates'));
    const preload = path.join(f.temp, 'synthetic-slack.mjs');
    fs.writeFileSync(
      preload,
      `import assert from 'node:assert/strict';\n globalThis.fetch=async (url,options)=>{\n assert.match(url,/^https:\\/\\/slack\\.com\\/api\\/(auth\\.test|conversations\\.open)$/);\n const key=options.headers.Authorization; const suffix=key.endsWith('-a')?'A':key.endsWith('-b')?'B':undefined; assert.ok(suffix);\n if(url.endsWith('auth.test'))return Response.json({ok:true,bot_id:'BFIXTURE'+suffix,user_id:'UBOT00000'+suffix});\n assert.deepEqual(JSON.parse(options.body),{users:'UOWNER0000',return_im:true});\n return Response.json({ok:true,channel:{id:'DFIXTURE'+suffix,user:'UOWNER0000',is_im:true}});\n};`,
    );
    fs.writeFileSync(
      path.join(f.settings, '.env'),
      'NANOCLAW_GATEWAY_PROVIDER=onecli\nDEFAULT_AGENT_PROVIDER=codex\nSLACK_BOT_TOKEN_A=xoxb-fixture-a\nSLACK_APP_TOKEN_A=xapp-fixture-a\nSLACK_BOT_TOKEN_B=xoxb-fixture-b\nSLACK_APP_TOKEN_B=xapp-fixture-b\nATL_TOKEN=synthetic-atl\n',
    );
    const run = (args, success = true) => {
      const result = spawnSync(process.execPath, ['--import', preload, script, ...args, '--deployment', f.deployment], {
        cwd: f.temp,
        env: { PATH: process.env.PATH, HOME: path.join(f.runtime, 'home'), LOG_LEVEL: 'error' },
        encoding: 'utf8',
        timeout: 20_000,
      });
      assert.equal(result.status, success ? 0 : 1, result.stderr || result.error?.message);
      assert.doesNotMatch(result.stdout + result.stderr, /xoxb-fixture|xapp-fixture|synthetic-atl/);
      return result;
    };
    const enroll = (id, instance, owner = 'UOWNER0000', ok = true) =>
      run(['enroll', '--augent', id, '--instance', instance, '--owner', owner], ok);
    enroll('AugentA', 'slack-a');
    const initial = read(path.join(f.deployment, 'state/augent-bindings.json'));
    enroll('AugentA', 'slack-a');
    assert.deepEqual(read(path.join(f.deployment, 'state/augent-bindings.json')), initial);
    enroll('AugentA', 'slack-b', 'UOWNER0000', false);
    enroll('AugentB', 'slack-a', 'UOWNER0000', false);
    enroll('AugentA', 'slack-a', 'UOTHER0000', false);
    enroll('AugentB', 'slack-b');
    // The actual upstream auth record writer uses the assembly's cwd/data,
    // while the Host reads runtime/data. Record only a synthetic secret ID;
    // never connect to a credential gateway to prepare this fixture.
    const second = initDeployment(path.join(f.temp, 'Another Deployment'));
    const stateCheck = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import path from 'node:path';
      import {pathToFileURL} from 'node:url';
      const [source, first, second] = process.argv.slice(1);
      const module = (name)=>import(pathToFileURL(path.join(source,'dist',name+'.js')).href);
      const {recordProviderCredentials,readProviderCredentials}=await module('gateway-providers/onecli-provider-credentials');
      const {getInstallSlug}=await module('install-slug');
      await recordProviderCredentials(path.resolve('data'),'codex',['synthetic-secret-id']);
      assert.deepEqual(readProviderCredentials(path.join(first,'data')).providers.codex,['synthetic-secret-id']);
      assert.deepEqual(readProviderCredentials(path.join(second,'data')).providers,{});
      assert.notEqual(getInstallSlug(first),getInstallSlug(second));
    `,
        a,
        f.runtime,
        path.join(second, 'state/runtime'),
      ],
      {
        cwd: f.framework,
        env: { PATH: process.env.PATH, HOME: path.join(f.runtime, 'home') },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.equal(stateCheck.status, 0, stateCheck.stderr);
    run(['check']);
    const manifest = () => read(path.join(f.deployment, 'state/generated/augents-host.json'));
    assert.deepEqual(
      manifest().routes.map((r) => r.id),
      ['AugentA'],
    );
    const profiles = read(path.join(f.settings, 'augents-settings.json'));
    const preferences = read(path.join(f.settings, 'observations-settings.json'));
    profiles.AugentA.observations_mode = 'caretaker';
    profiles.AugentA.features = { ...profiles.AugentA.features, atl: true, schedule_checkin: true, sync_files: true };
    profiles.AugentB.enabled = true;
    profiles.AugentB.features = { ...profiles.AugentB.features, calendar: true, atl: true };
    preferences.sleepTypeIds = ['sleep-fixture'];
    fs.mkdirSync(path.join(f.deployment, 'Fake Calendar.app'));
    preferences.calendars = {
      AugentB: { application: '../Fake Calendar.app', sourceId: 'fixture-source', share: ['title'] },
    };
    write(path.join(f.settings, 'augents-settings.json'), profiles);
    write(path.join(f.settings, 'observations-settings.json'), preferences);
    run(['check']);
    const [A, B] = manifest().routes;
    assert.equal(A.features.atl, true);
    assert.equal(B.features.atl, false);
    assert.equal(B.features.calendar, true);
    assert.equal(A.features.calendar, false);
    assert.notEqual(A.target.sessionId, B.target.sessionId);
    assert.notEqual(A.target.platformId, B.target.platformId);
    assert.notEqual(A.paths.notes, B.paths.notes);
    assert.notEqual(A.paths.output, B.paths.output);
    assert.doesNotMatch(JSON.stringify(manifest()), /xoxb|xapp|synthetic-atl/);
    const mounts = read(path.join(f.runtime, 'home/.config/nanoclaw/mount-allowlist.json'));
    assert.deepEqual(mounts.allowedRoots, [{ path: A.paths.output, allowReadWrite: false }]);
    const db = new DatabaseSync(path.join(f.runtime, 'data/v2.db'), { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_groups').get().n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 2);
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM container_configs WHERE cli_scope='disabled' AND provider='codex'").get().n,
      2,
    );
    db.close();
    for (const r of [A, B]) {
      const session = path.join(f.runtime, 'data/v2-sessions', r.target.augentId, r.target.sessionId);
      for (const kind of ['in', 'out']) {
        const mailbox = new DatabaseSync(path.join(session, kind === 'in' ? 'inbound.db' : 'outbound.db'), {
          readOnly: true,
        });
        assert.equal(mailbox.prepare('SELECT count(*) n FROM messages_' + kind).get().n, 0);
        mailbox.close();
      }
    }
    profiles.AugentB.enabled = false;
    profiles.AugentA.features.sync_files = false;
    write(path.join(f.settings, 'augents-settings.json'), profiles);
    run(['check']);
    assert.deepEqual(
      manifest().routes.map((r) => r.id),
      ['AugentA'],
    );
    assert.deepEqual(read(path.join(f.runtime, 'home/.config/nanoclaw/mount-allowlist.json')).allowedRoots, []);
    assert.ok(
      fs.existsSync(path.join(f.runtime, 'data/v2-sessions', B.target.augentId, B.target.sessionId, 'inbound.db')),
    );
  },
);
