import assert from 'node:assert/strict';

export function restrictPrivateDm(adapter, target, { allowAttachments = false } = {}) {
  const owner = target.ownerUserId.replace(/^slack:/, '');
  const startedAt = Date.now();
  const setup = adapter.setup.bind(adapter);
  const deliver = adapter.deliver.bind(adapter);
  const typing = adapter.setTyping?.bind(adapter);
  const history = adapter.readHistory?.bind(adapter);
  const sameDm = (id, thread) =>
    id === target.platformId &&
    (thread === null ||
      thread === id + ':' ||
      (typeof thread === 'string' && thread.startsWith(id + ':') && /^\d+\.\d+$/.test(thread.slice(id.length + 1))));
  const originalSession = (message) =>
    typeof message.deliveryId === 'string' && message.deliveryId.split(':')[0] === target.sessionId;
  const canonicalThread = (id, thread) => (thread === id + ':' ? null : thread);
  adapter.setup = (host) =>
    setup({
      ...host,
      onInbound(id, thread, message) {
        const { author, senderId } = message.content ?? {};
        const time = Number(message.id) * 1000;
        if (
          !sameDm(id, thread) ||
          message.isGroup !== false ||
          message.kind !== 'chat-sdk' ||
          senderId !== owner ||
          author?.userId !== owner ||
          author.isBot ||
          author.isMe ||
          !Number.isFinite(time) ||
          time < startedAt ||
          time > Date.now() + 30_000
        )
          return;
        // The bridge synthesizes a thread from the message's own timestamp for
        // a top-level Slack DM. Preserve replies to a real parent, not that
        // synthetic address. Slack typing is also thread-scoped.
        const replyThread = thread === id + ':' + message.id ? null : canonicalThread(id, thread);
        return host.onInbound(id, replyThread, message);
      },
      onInboundEvent() {},
      onMetadata() {},
      onAction() {
        return Promise.resolve('ignored');
      },
    });
  adapter.deliver = (id, thread, message) => {
    assert.ok(
      sameDm(id, thread) && message.kind === 'chat' && !message.content?.type,
      'Only chat to the original private DM is enabled',
    );
    const operation = message.content?.operation;
    if (operation !== undefined) {
      assert.ok(
        (operation === 'edit' || operation === 'reaction') && originalSession(message) && !message.files?.length,
        'Only the original session may edit or react in this DM',
      );
    }
    if (message.files?.length) {
      assert.ok(
        allowAttachments && message.files.length === 1 && originalSession(message),
        'Only the original session may deliver attachments',
      );
    }
    if (message.deliveryId) {
      assert.ok(originalSession(message), 'Only the original session may deliver');
    }
    return deliver(id, canonicalThread(id, thread), message);
  };
  if (typing) {
    adapter.setTyping = async (id, thread, ...args) => {
      if (sameDm(id, thread)) await typing(id, canonicalThread(id, thread), ...args);
    };
  }
  if (history) {
    adapter.readHistory = async (id, thread, options) => {
      assert.ok(sameDm(id, thread), 'History is only enabled in the original private DM');
      return history(id, canonicalThread(id, thread), options);
    };
  }
  for (const method of ['setThreadTitle', 'setSuggestedPrompts', 'syncConversations', 'subscribe']) {
    adapter[method] = undefined;
  }
  return adapter;
}
