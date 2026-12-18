import { SlackAdapter } from '@chat-adapter/slack';

import type { InboundMessage } from '../../channels/adapter.js';

export const slackTsPattern = /^\d{10}\.\d{6}$/;

/** Slack's original decimal string is the message identity; milliseconds are only for display and age. */
export function slackTimestamp(ms: number): string {
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}000`;
}

export interface HistoryMessage {
  ts?: string;
  user?: string;
  type?: string;
  text?: string;
  thread_ts?: string;
  subtype?: string;
  bot_id?: string;
  bot_profile?: { user_id?: string };
  app_id?: string;
  hidden?: boolean;
}

export interface HistoryPage {
  messages: HistoryMessage[];
  cursor?: string;
  hasMore: boolean;
}

export interface HistorySource {
  page(params: { oldest: string; latest: string; cursor?: string; signal: AbortSignal }): Promise<HistoryPage>;
  normalize(message: HistoryMessage): Promise<InboundMessage>;
}

export class HistoryFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs = 0,
  ) {
    super(code);
  }
}

export function isOwnerTopLevel(row: HistoryMessage, owner: string): row is HistoryMessage & { ts: string } {
  return (
    typeof row.ts === 'string' &&
    slackTsPattern.test(row.ts) &&
    row.type === 'message' &&
    row.user === owner &&
    !row.bot_id &&
    !row.bot_profile &&
    !row.app_id &&
    !row.hidden &&
    (!row.thread_ts || row.thread_ts === row.ts) &&
    (!row.subtype || row.subtype === 'file_share' || row.subtype === 'me_message')
  );
}

export function slackHistory(channel: string, token: string, request = fetch): HistorySource {
  // Used only as a codec and for authenticated file downloads. Never initialized;
  // it does not open another Socket Mode connection or accept HTTP webhooks.
  const codec = new SlackAdapter({ botToken: token, mode: 'socket' });
  return {
    async page({ oldest, latest, cursor, signal }) {
      const url = new URL('https://slack.com/api/conversations.history');
      url.search = new URLSearchParams({
        channel,
        oldest,
        latest,
        limit: '100',
        ...(cursor ? { cursor } : {}),
      }).toString();
      const response = await request(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      if (response.status === 429) {
        const retry = Number(response.headers.get('Retry-After'));
        throw new HistoryFailure('rate_limited', Number.isFinite(retry) && retry > 0 ? retry * 1000 : 60_000);
      }
      if (!response.ok) throw new HistoryFailure(`http_${response.status}`);
      const body = (await response.json()) as {
        ok?: boolean;
        error?: string;
        messages?: HistoryMessage[];
        has_more?: boolean;
        response_metadata?: { next_cursor?: string };
      };
      if (!body.ok) {
        throw new HistoryFailure(
          typeof body.error === 'string' && /^[a-z_]+$/.test(body.error) ? body.error : 'api_error',
        );
      }
      if (!Array.isArray(body.messages) || body.messages.some((item) => !item || typeof item !== 'object')) {
        throw new HistoryFailure('invalid_page');
      }
      const next = body.response_metadata?.next_cursor;
      if (next !== undefined && typeof next !== 'string') throw new HistoryFailure('invalid_cursor');
      return { messages: body.messages, cursor: next?.trim() || undefined, hasMore: body.has_more === true };
    },

    async normalize(row) {
      const message = codec.parseMessage({ ...row, type: 'message', channel, channel_type: 'im' });
      const content: Record<string, unknown> = { ...message.toJSON() };
      content.raw = undefined;
      content.senderId = message.author.userId;
      content.sender = message.author.fullName;
      content.senderName = message.author.fullName;
      content.attachments = await Promise.all(
        message.attachments.map(async (file) => {
          const { type, name, mimeType, size } = file;
          // Never expose private Slack URLs/tokens in model context; the same
          // adapter's protected downloader handles the bytes just as for live.
          try {
            const data = await file.fetchData?.();
            if (!data) return { type, name, mimeType, size, unavailable: true };
            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(new Uint8Array(data));
            return { type, name, mimeType, size, data: bytes.toString('base64') };
            // eslint-disable-next-line no-catch-all/no-catch-all -- missing attachment bytes must not block message recovery
          } catch {
            // Keep the message even if an attachment was deleted or unavailable.
            return { type, name, mimeType, size, unavailable: true };
          }
        }),
      );
      return {
        id: message.id,
        kind: 'chat-sdk',
        timestamp: message.metadata.dateSent.toISOString(),
        isMention: true,
        isGroup: false,
        content,
      };
    },
  };
}
