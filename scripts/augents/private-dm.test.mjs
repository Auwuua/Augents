import assert from 'node:assert/strict';
import { test } from 'node:test';
import { restrictPrivateDm } from './private-dm.mjs';

test('only the original DM and session allow one chat attachment', () => {
  const target = { platformId: 'slack:D_FIXTURE', sessionId: 'session', ownerUserId: 'slack:U_FIXTURE' };
  let sent = 0;
  const adapter = () => ({
    setup() {},
    deliver() {
      sent++;
    },
  });
  const opted = restrictPrivateDm(adapter(), target, { allowAttachments: true });
  const file = { filename: 'fixture.txt', data: Buffer.from('fixture') };
  const message = { kind: 'chat', content: { text: '' }, deliveryId: 'session:msg-1', files: [file] };
  assert.throws(() => restrictPrivateDm(adapter(), target).deliver(target.platformId, null, message));
  assert.throws(() => opted.deliver('slack:D_OTHER', null, message));
  assert.throws(() => opted.deliver(target.platformId, 'reply-thread', message));
  assert.throws(() => opted.deliver(target.platformId, null, { ...message, deliveryId: 'other:msg-1' }));
  assert.throws(() => opted.deliver(target.platformId, null, { ...message, deliveryId: undefined }));
  assert.throws(() => opted.deliver(target.platformId, null, { ...message, files: [file, file] }));
  assert.throws(() => opted.deliver(target.platformId, null, { ...message, content: { operation: 'edit' } }));
  assert.throws(() => opted.deliver(target.platformId, 'slack:D_OTHER:123.456', message));
  opted.deliver(target.platformId, target.platformId + ':123.456', message);
  opted.deliver(target.platformId, null, message);
  assert.equal(sent, 2);
});

test('original session can reply, edit, react and use native history and typing only inside the original DM', async () => {
  const dm = 'slack:D_FIXTURE';
  const target = { platformId: dm, sessionId: 'session', ownerUserId: 'slack:U_FIXTURE' };
  const calls = [];
  const base = {
    setup() {},
    deliver(...args) {
      calls.push(args);
    },
    async setTyping(...args) {
      calls.push(args);
    },
    async readHistory(...args) {
      calls.push(args);
      return ['fixture'];
    },
  };
  const adapter = restrictPrivateDm(base, target, { allowAttachments: true });
  const thread = dm + ':123.456';
  const outbound = (operation) => ({
    kind: 'chat',
    deliveryId: 'session:msg-1',
    content: { ...(operation ? { operation } : {}), text: 'fixture' },
  });
  for (const operation of [undefined, 'edit', 'reaction']) adapter.deliver(dm, thread, outbound(operation));
  assert.throws(() => adapter.deliver(dm, thread, outbound('delete')));
  assert.throws(() => adapter.deliver(dm, thread, { ...outbound('edit'), deliveryId: undefined }));
  await adapter.setTyping(dm, thread);
  await adapter.setTyping('slack:D_OTHER', null);
  assert.deepEqual(await adapter.readHistory(dm, dm + ':', { limit: 1 }), ['fixture']);
  await assert.rejects(adapter.readHistory(dm, 'slack:D_OTHER:123.456', { limit: 1 }));
  await assert.rejects(adapter.readHistory('slack:D_OTHER', null, { limit: 1 }));
  assert.deepEqual(
    calls.map((call) => call[1]),
    [thread, thread, thread, thread, null],
  );
});

test('top-level Slack DMs stay top-level but replies to an actual parent keep their thread', () => {
  const dm = 'slack:D_FIXTURE';
  const owner = 'U_FIXTURE';
  const target = { platformId: dm, sessionId: 'session', ownerUserId: 'slack:' + owner };
  let setup;
  const input = [];
  const adapter = restrictPrivateDm(
    {
      setup(host) {
        setup = host;
      },
      deliver() {},
    },
    target,
  );
  adapter.setup({
    onInbound(_id, thread) {
      input.push(thread);
    },
  });
  const created = (Date.now() / 1000 + 1).toFixed(6);
  const parent = (Number(created) - 10).toFixed(6);
  const expectedThread = dm + ':' + parent;
  const msg = {
    id: created,
    kind: 'chat-sdk',
    isGroup: false,
    content: { senderId: owner, author: { userId: owner, isBot: false, isMe: false } },
  };
  setup.onInbound(dm, dm + ':' + created, msg);
  setup.onInbound(dm, dm + ':', msg);
  setup.onInbound(dm, expectedThread, msg);
  setup.onInbound('slack:D_OTHER', null, msg);
  setup.onInbound(dm, 'slack:D_OTHER:' + parent, msg);
  assert.deepEqual(input, [null, null, expectedThread]);
});

test('two independently fenced bots reject sibling recipients, senders and delivery sessions', () => {
  const calls = [];
  const routes = ['A', 'B'].map((key) => {
    const target = { platformId: 'slack:D' + key, sessionId: 'session-' + key, ownerUserId: 'slack:U' + key };
    let inbound;
    const adapter = restrictPrivateDm(
      {
        setup(host) {
          inbound = host;
        },
        deliver(id, thread, message) {
          calls.push([key, id, thread, message.deliveryId]);
        },
      },
      target,
    );
    adapter.setup({
      onInbound(id) {
        calls.push([key, id]);
      },
    });
    return { target, adapter, inbound };
  });
  const [a, b] = routes;
  const msg = (sender) => ({
    kind: 'chat-sdk',
    id: (Date.now() / 1000 + 0.1).toFixed(6),
    isGroup: false,
    content: { senderId: sender, author: { userId: sender, isBot: false, isMe: false } },
  });
  a.inbound.onInbound(a.target.platformId, null, msg('UB'));
  a.inbound.onInbound(b.target.platformId, null, msg('UA'));
  b.inbound.onInbound(b.target.platformId, null, msg('UA'));
  a.inbound.onInbound(a.target.platformId, null, msg('UA'));
  b.inbound.onInbound(b.target.platformId, null, msg('UB'));
  assert.throws(() =>
    a.adapter.deliver(a.target.platformId, null, { kind: 'chat', content: { text: 'x' }, deliveryId: 'session-B:msg' }),
  );
  assert.throws(() =>
    a.adapter.deliver(b.target.platformId, null, { kind: 'chat', content: { text: 'x' }, deliveryId: 'session-A:msg' }),
  );
  b.adapter.deliver(b.target.platformId, null, { kind: 'chat', content: { text: 'x' }, deliveryId: 'session-B:msg' });
  assert.deepEqual(calls, [
    ['A', 'slack:DA'],
    ['B', 'slack:DB'],
    ['B', 'slack:DB', null, 'session-B:msg'],
  ]);
});
