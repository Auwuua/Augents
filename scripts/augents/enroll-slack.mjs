/** Setup-only original-DM enrollment, using NanoClaw's actual storage APIs.
 * No channel adapters connect and no message or welcome is enqueued. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const member = /^U[A-Z0-9]{8,}$/;
const instanceName = /^slack-[a-z][a-z0-9-]{0,31}$/;
const dmId = /^D[A-Z0-9]+$/;
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function writePrivateJson(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** The same official Slack endpoints used by NanoClaw's add-slack skill.
 * Only a real installed bot and the operator's explicit member ID can enroll.
 * conversations.open returns the exact durable DM ID, but sends no message. */
export async function resolveSlackDm(botToken, owner, fetchImpl = globalThis.fetch) {
  assert.match(owner, member, 'Copy your Slack member ID (starting U) from your own profile');
  async function call(method, body = {}) {
    let result;
    try {
      const response = await fetchImpl(`https://slack.com/api/${method}`, {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
        headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.ok) result = await response.json();
    } catch {
      // Do not expose an upstream body or a transport error containing a token.
    }
    if (!result?.ok) throw new Error(`Slack ${method} failed; verify the app installation, token and permissions.`);
    return result;
  }
  const auth = await call('auth.test');
  assert.ok(
    auth.bot_id && member.test(auth.user_id) && auth.user_id !== owner,
    'Use a bot token installed in your workspace and your own member ID',
  );
  const opened = await call('conversations.open', { users: owner, return_im: true });
  const channel = opened.channel;
  assert.ok(
    channel &&
      dmId.test(channel.id) &&
      (channel.user === undefined || channel.user === owner) &&
      channel.is_im !== false,
    'Slack did not return a private DM for the selected owner',
  );
  return `slack:${channel.id}`;
}

/** Must run once per process, after the deployment root has been selected.
 * Tests invoke the same entry point in a new process. */
export async function enrollSlack({ deployment, framework, id, instance, owner, ownerName = 'User', fetchImpl }) {
  assert.match(id ?? '', identifier, 'Provide an existing stable Augent ID from augents-settings.json');
  assert.match(instance ?? '', instanceName, 'Instance must look like slack-a');
  assert.match(owner ?? '', member, 'Provide your own Slack member ID (U...)');
  assert.ok(typeof ownerName === 'string' && ownerName.trim(), 'Owner display name must not be empty');
  const runtime = path.join(deployment, 'state/runtime');
  const settings = path.join(deployment, 'settings');
  const bindingsFile = path.join(deployment, 'state/augent-bindings.json');
  const agents = read(path.join(settings, 'augents-settings.json'));
  assert.ok(object(agents) && Object.hasOwn(agents, id), 'Unknown Augent ID');
  const agent = agents[id];
  assert.ok(
    object(agent) && agent.provider === 'codex' && typeof agent.name === 'string' && agent.name.trim(),
    'Set name and provider: codex before enrollment',
  );
  assert.ok(['caretaker', 'periodic', 'none'].includes(agent.observations_mode), 'Choose a valid observations_mode');
  const suffix = instance.slice(6).toUpperCase().replace(/-/g, '_');
  const env = parseEnv(fs.readFileSync(path.join(settings, '.env'), 'utf8'));
  const botToken = env[`SLACK_BOT_TOKEN_${suffix}`],
    appToken = env[`SLACK_APP_TOKEN_${suffix}`];
  assert.ok(
    botToken?.startsWith('xoxb-') && appToken?.startsWith('xapp-'),
    `Set SLACK_BOT_TOKEN_${suffix} and SLACK_APP_TOKEN_${suffix} in settings/.env`,
  );
  assert.ok(
    !env.SLACK_INSTANCES && !env.SLACK_BOT_TOKEN && !env.SLACK_APP_TOKEN,
    'Use only explicitly suffixed Slack credentials',
  );
  const ownerUserId = 'slack:' + owner;
  const module = (name) => import(pathToFileURL(path.join(framework, 'dist', name + '.js')).href);
  process.env.NANOCLAW_DEPLOYMENT_ROOT = runtime;
  // Upstream bootstrappers use this same lock primitive; do not run enrollment
  // concurrently or while the deployment's Host is running.
  const { processLock } = await module('community-portal/process-lock');
  const release = await processLock(path.join(runtime, 'data/augents-enrollment.lock'));
  assert.ok(release, 'An enrollment is already in progress');
  try {
    // Re-read under the setup lock, so a concurrent enrollment cannot be
    // overwritten by a stale binding map.
    const bindings = read(bindingsFile);
    assert.ok(object(bindings), 'Invalid enrollment state');
    const current = Object.hasOwn(bindings, id) ? bindings[id] : undefined;
    if (current)
      assert.ok(
        current.target?.instance === instance && current.target.ownerUserId === ownerUserId,
        'This Augent is already enrolled for a different instance or owner; refusing to rebind',
      );
    for (const [other, binding] of Object.entries(bindings)) {
      if (other === id) continue;
      const otherSuffix =
        binding.slackCredentialSuffix ?? binding.target?.instance?.slice(6).toUpperCase().replace(/-/g, '_');
      assert.ok(
        binding.target?.instance !== instance && otherSuffix !== suffix,
        'Another Augent already owns this Slack instance',
      );
      assert.ok(
        env[`SLACK_BOT_TOKEN_${otherSuffix}`] !== botToken && env[`SLACK_APP_TOKEN_${otherSuffix}`] !== appToken,
        'Use a different Slack app and bot token for each Augent',
      );
    }
    const groupFolder = current?.groupFolder ?? `augent-${id}`;
    (await module('group-folder')).assertValidGroupFolder(groupFolder);
    // The installed module barrel owns migrations/registrations. It does not start the Host.
    await module('modules/index');
    const { initDb, closeDb } = await module('db/connection');
    const db = await initDb(path.join(runtime, 'data/v2.db'));
    try {
      // An extant Host lease is a useful positive safety signal. The operator
      // must still stop the Host before enrollment; absence is not a lock.
      if (await db.hasTable('host_instances')) {
        const active = await (await module('db/coordination')).listLiveHostInstances(new Date().toISOString());
        assert.ok(!active.length, 'Stop this deployment Host before enrollment (a recent host lease is still active)');
      }
      // Call Slack only after local identity and credential checks.
      const platformId = await resolveSlackDm(botToken, owner, fetchImpl);
      if (current)
        assert.equal(current.target.platformId, platformId, 'The app resolves to a different DM; refusing to rebind');
      assert.ok(
        !Object.entries(bindings).some(([other, b]) => other !== id && b.target?.platformId === platformId),
        'Another Augent already owns this DM',
      );
      await (await module('db/migrations/index')).runMigrations(db);
      const groups = await module('db/agent-groups');
      const channels = await module('db/messaging-groups');
      const configs = await module('db/container-configs');
      const users = await module('modules/permissions/db/users');
      const roles = await module('modules/permissions/db/user-roles');
      const members = await module('modules/permissions/db/agent-group-members');
      const sessions = await module('db/sessions');
      const lifecycle = await module('session-manager');
      const groupDir = path.join(runtime, 'groups', groupFolder);
      const group = await groups.getAgentGroupByFolder(groupFolder);
      const dm = await channels.getMessagingGroupByPlatform('slack', platformId, instance);
      if (current) {
        const target = current.target;
        const session = await sessions.getSession(target.sessionId);
        const wires = dm ? await channels.getMessagingGroupAgents(dm.id) : [];
        assert.ok(
          group?.id === target.augentId &&
            dm?.id === target.messagingGroupId &&
            !dm.is_group &&
            !dm.denied_at &&
            !dm.detached_at &&
            wires.length === 1 &&
            wires[0].agent_group_id === group.id &&
            wires[0].session_mode === 'shared' &&
            session?.status === 'active' &&
            session.thread_id === null &&
            session.agent_group_id === group.id &&
            session.messaging_group_id === dm.id &&
            (await configs.getContainerConfig(group.id))?.provider === 'codex' &&
            (await members.hasMembershipRow(ownerUserId, group.id)),
          'Existing enrollment no longer matches its original session; refusing to replace it',
        );
        return { id, created: false };
      }
      // Never adopt unrelated or incomplete enrollment data. A crash after the
      // DB transaction but before the binding write must be investigated, not
      // silently reassign another identity or recreate someone else's mailbox.
      assert.ok(
        !group && !dm && !fs.existsSync(groupDir),
        'Existing group/DM or incomplete enrollment; refusing to overwrite state',
      );
      const existingDms = await channels.getMessagingGroupsByChannel('slack');
      assert.ok(
        !existingDms.some((row) => row.instance === instance || row.platform_id === platformId),
        'Slack instance or DM already belongs to existing data',
      );
      const now = new Date().toISOString();
      const augentId = 'ag-' + randomUUID(),
        messagingGroupId = 'mg-' + randomUUID();
      await db.transaction(async () => {
        await groups.createAgentGroup({
          id: augentId,
          name: agent.name,
          folder: groupFolder,
          agent_provider: null,
          created_at: now,
        });
        await configs.ensureContainerConfig(augentId, 'codex');
        await configs.updateContainerConfigScalars(augentId, { cli_scope: 'disabled' });
        await users.upsertUser({ id: ownerUserId, kind: 'slack', display_name: ownerName, created_at: now });
        // Operator is the private DM owner, but the agent itself gets no
        // global CLI/routing privileges. Existing users keep their roles.
        if (!(await roles.isOwner(ownerUserId))) {
          if (!(await roles.hasAnyOwner()))
            await roles.grantRole({
              user_id: ownerUserId,
              role: 'owner',
              agent_group_id: null,
              granted_by: null,
              granted_at: now,
            });
          else
            await roles.grantRole({
              user_id: ownerUserId,
              role: 'admin',
              agent_group_id: augentId,
              granted_by: null,
              granted_at: now,
            });
        }
        await members.addMember({ user_id: ownerUserId, agent_group_id: augentId, added_by: null, added_at: now });
        await channels.createMessagingGroup({
          id: messagingGroupId,
          channel_type: 'slack',
          platform_id: platformId,
          instance,
          name: ownerName,
          is_group: 0,
          unknown_sender_policy: 'strict',
          created_at: now,
        });
        await channels.createMessagingGroupAgent({
          id: 'mga-' + randomUUID(),
          messaging_group_id: messagingGroupId,
          agent_group_id: augentId,
          engage_mode: 'pattern',
          engage_pattern: '.',
          sender_scope: 'all',
          ignored_message_policy: 'drop',
          session_mode: 'shared',
          threads: 1,
          priority: 0,
          created_at: now,
        });
      });
      fs.mkdirSync(groupDir, { mode: 0o700 });
      // Same resolver as the live router creates a real empty mailbox, not a
      // synthetic message, fake row or test conversation.
      const { session } = await lifecycle.resolveSession(augentId, messagingGroupId, null, 'shared');
      const target = { augentId, messagingGroupId, sessionId: session.id, ownerUserId, platformId, instance };
      writePrivateJson(bindingsFile, {
        ...bindings,
        [id]: { target, groupFolder, slackCredentialSuffix: suffix, leanCodex: true },
      });
      return { id, created: true };
    } finally {
      await closeDb();
    }
  } finally {
    release();
  }
}
