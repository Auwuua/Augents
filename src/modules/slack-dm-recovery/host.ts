import fs from 'node:fs';
import path from 'node:path';

import type { InboundMessage } from '../../channels/adapter.js';
import { getChannelAdapterExact, INSTANCE_KEY_RE, startChannelAdapter } from '../../channels/channel-registry.js';
import { DATA_DIR } from '../../config.js';
import { getMessagingGroup, getMessagingGroupAgents } from '../../db/messaging-groups.js';
import { getSession } from '../../db/sessions.js';
import { envValue } from '../../env.js';
import { log } from '../../log.js';
import { getDeploymentRoot } from '../../paths.js';
import { routeInbound } from '../../router.js';
import { sessionHasInboundMessage } from '../../session-manager.js';
import { openCheckpoint } from './checkpoint.js';
import { slackHistory, slackTsPattern } from './history.js';
import { reconcileSlackDm } from './reconcile.js';

type Target = {
  instance: string;
  platformId: string;
  ownerUserId: string;
  messagingGroupId: string;
  sessionId: string;
  augentId: string;
};

function validateTarget(target: Target | undefined): Target {
  if (
    !target ||
    !['instance', 'platformId', 'ownerUserId', 'messagingGroupId', 'sessionId', 'augentId'].every(
      (key) => typeof target[key as keyof Target] === 'string' && target[key as keyof Target].trim() !== '',
    ) ||
    (target.instance !== 'slack' &&
      (!target.instance.startsWith('slack-') || !INSTANCE_KEY_RE.test(target.instance))) ||
    !/^slack:D[A-Z0-9]+$/.test(target.platformId) ||
    !/^slack:[UW][A-Z0-9]+$/.test(target.ownerUserId)
  )
    throw new Error('Invalid Slack DM recovery target');
  return target;
}

export function createSlackDmRecovery(configFile: string, compiledTarget?: Target) {
  // A compiled route is already bound to an enabled Augent. A legacy
  // installation continues to read its single explicit target as before.
  const target = validateTarget(
    compiledTarget ?? JSON.parse(fs.readFileSync(path.resolve(getDeploymentRoot(), configFile), 'utf8')).target,
  );
  const owner = target.ownerUserId.slice('slack:'.length);
  const channel = target.platformId.slice('slack:'.length);
  const key =
    target.instance === 'slack'
      ? 'SLACK_BOT_TOKEN'
      : 'SLACK_BOT_TOKEN_' + target.instance.slice('slack-'.length).toUpperCase().replace(/-/g, '_');
  const token = envValue(key);
  if (!token) throw new Error('Bot credentials unavailable for Slack DM recovery');
  const destination = {
    messagingGroupId: target.messagingGroupId,
    agentGroupId: target.augentId,
    sessionId: target.sessionId,
  };
  const verifyTarget = async () => {
    const group = await getMessagingGroup(target.messagingGroupId);
    const session = await getSession(target.sessionId);
    if (
      !group ||
      group.platform_id !== target.platformId ||
      group.channel_type !== 'slack' ||
      group.is_group ||
      (group.instance ?? 'slack') !== target.instance ||
      group.detached_at ||
      group.denied_at ||
      !session ||
      session.status !== 'active' ||
      session.thread_id !== null ||
      session.agent_group_id !== target.augentId ||
      session.messaging_group_id !== group.id
    ) {
      throw new Error('Slack DM recovery target unavailable');
    }
    const wirings = await getMessagingGroupAgents(group.id);
    if (wirings.length !== 1 || wirings[0].agent_group_id !== target.augentId || wirings[0].session_mode !== 'shared') {
      throw new Error('Slack DM recovery wiring unavailable');
    }
  };
  const scope = JSON.stringify([target.instance, target.platformId, target.ownerUserId, target.sessionId]);
  const checkpoint = openCheckpoint(
    path.join(DATA_DIR, 'slack-dm-recovery', Buffer.from(scope).toString('base64url') + '.json'),
  );
  const recovery = reconcileSlackDm({
    owner,
    source: slackHistory(channel, token),
    checkpoint,
    log,
    verifyTarget,
    known: (id) => sessionHasInboundMessage(target.augentId, target.sessionId, `${id}:${target.augentId}`),
    onHistoryReachable: () => {
      // An adapter that never successfully started is recoverable via the
      // registry's public hot-start seam. Let an active SDK manage its own
      // reconnect (there is no trustworthy active-socket health signal).
      if (getChannelAdapterExact(target.instance)) return true;
      void startChannelAdapter(target.instance).catch(() => {
        log.warn('Slack DM adapter not yet available after history became reachable', { instance: target.instance });
      });
      return false;
    },
    deliver: (message) => {
      const content = message.content as { recoveredAfterSlackDelay?: boolean };
      return routeInbound(
        {
          channelType: 'slack',
          instance: target.instance,
          platformId: target.platformId,
          threadId: null,
          historicalReplay: content.recoveredAfterSlackDelay,
          message: {
            ...message,
            content: JSON.stringify(content),
          },
        },
        destination,
      );
    },
  });
  return {
    ...recovery,
    instance: target.instance,
    acceptsLive(instance: string, platformId: string, threadId: string | null, message: InboundMessage) {
      const content = message.content as
        | {
            senderId?: string;
            author?: { userId?: string; isBot?: boolean; isMe?: boolean; isSystem?: boolean };
          }
        | undefined;
      return (
        instance === target.instance &&
        platformId === target.platformId &&
        (threadId === null || threadId === platformId + ':' || threadId === platformId + ':' + message.id) &&
        message.isGroup === false &&
        message.kind === 'chat-sdk' &&
        slackTsPattern.test(message.id) &&
        content?.senderId === owner &&
        content.author?.userId === owner &&
        !content.author.isBot &&
        !content.author.isMe &&
        !content.author.isSystem
      );
    },
  };
}
