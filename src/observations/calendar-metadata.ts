import { isIP } from 'node:net';

export type CalendarSharingField = 'title' | 'location' | 'hasOnlineJoin' | 'link';
export const calendarSharingFields = ['title', 'location', 'hasOnlineJoin', 'link'] as const;

type EventDetails = { title?: string; location?: string; url?: string; notes?: string };

function venueName(location?: string): string | undefined {
  const line = location
    ?.split(/\r\n|\r|\n/)
    .map((part) => part.trim())
    .find(Boolean);
  if (
    !line ||
    line.length > 100 ||
    /https?:|www\.|@|^[-+]?\d+[.,]\d+|^\d+\s|\b(?:street|avenue|road|boulevard|suite)\b|\d[^,]*\b(?:st|ave|rd|blvd)\b|\d+\s*(?:号|弄)/iu.test(
      line,
    )
  )
    return;
  const place =
    /\b(?:room|hall|theat(?:er|re)|cinema|library|cent(?:er|re)|studio|gallery|museum|office|auditorium|hotel|restaurant|lab|building|park|pavilion|plaza|gym|campus|college|university|school|station|clinic|caf[eé])\b|馆|礼堂|劇場|剧场|剧院|会议室|大楼|校区|公园|酒店|餐厅|展厅/iu;
  if (place.test(line)) return line;
}

function httpLink(value: string): URL | undefined {
  try {
    const url = new URL(value.replace(/[),.;！。，]+$/, ''));
    if (url.protocol === 'https:' || url.protocol === 'http:') return url;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

function service(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

function conferenceService(host: string): boolean {
  return [
    'zoom.us',
    'zoom.com',
    'zoomgov.com',
    'meet.google.com',
    'teams.microsoft.com',
    'teams.live.com',
    'webex.com',
  ].some((domain) => service(host, domain));
}

function onlineJoin(url: URL): boolean {
  const { hostname, pathname } = url;
  if (['zoom.us', 'zoom.com', 'zoomgov.com'].some((domain) => service(hostname, domain))) {
    return /^\/(?:j|my|s|wc(?:\/join)?)\/[^/]+/i.test(pathname);
  }
  if (hostname === 'meet.google.com') return /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(pathname);
  if (hostname === 'teams.microsoft.com' || hostname === 'teams.live.com')
    return /^\/(?:l\/meetup-join|meet)\/[^/]+/i.test(pathname);
  return (
    service(hostname, 'webex.com') &&
    (/^\/(?:meet|join)\/[^/]+/i.test(pathname) || (pathname === '/j.php' && url.searchParams.has('MTID')))
  );
}

const excluded =
  /cancel|reschedul|rebook|change[ _-]?(?:booking|appointment)|log[ _-]?in|sign[ _-]?in|authentication|private[ _-]?link|restricted|personal[ _-]?access|attendee[ _-]?only|invite[ _-]?only|仅限|取消|改期|登录|登入|专属/i;
const relevant =
  /(?:event|activity|meeting|session|conference|workshop)\s*(?:page|website|info|details)|agenda|programme|活动(?:详情|页面|页|信息)|日程|议程/i;
const secretParam =
  /token|access.?key|secret|auth|password|passcode|pwd|signature|credential|invite|^code$|^sig$|^key$/i;

function publicEventLink(url: URL, context: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
  if (
    conferenceService(url.hostname) ||
    !url.hostname.includes('.') ||
    url.hostname.endsWith('.local') ||
    isIP(url.hostname) ||
    url.username ||
    url.password ||
    excluded.test(path) ||
    excluded.test(context) ||
    Array.from(url.searchParams.keys()).some((key) => secretParam.test(key)) ||
    /(?:token|password|secret|signature|^#access|login|signin)/i.test(url.hash) ||
    ['docs.google.com', 'drive.google.com', 'sharepoint.com', 'icloud.com'].some((host) => service(url.hostname, host))
  )
    return false;
  return (
    relevant.test(context) ||
    /\/(?:events?|programme|agenda)\/[^/]+/i.test(path) ||
    (service(url.hostname, 'eventbrite.com') && /^\/e\/[^/]+/i.test(path))
  );
}

export function calendarMetadata(details: EventDetails, sharing: readonly CalendarSharingField[]) {
  const fields = new Set(sharing);
  const title = fields.has('title') ? details.title?.trim().slice(0, 100) : undefined;
  const location = fields.has('location') ? venueName(details.location) : undefined;
  let hasOnlineJoin = false;
  let link: string | undefined;
  if (fields.has('hasOnlineJoin') && details.url) {
    const url = httpLink(details.url);
    hasOnlineJoin = !!url && onlineJoin(url);
  }
  if (fields.has('hasOnlineJoin') || fields.has('link')) {
    let previousLine = '';
    for (const line of (details.notes ?? '').split(/\r?\n/)) {
      let priorEnd = 0;
      const links = [...line.matchAll(/https?:\/\/[^\s<>"'\]]+/gi)];
      for (const [indexInLine, match] of links.entries()) {
        const index = match.index!;
        const adjacent = line.slice(priorEnd, index).trim();
        priorEnd = index + match[0].length;
        const url = httpLink(match[0]);
        if (!url) continue;
        if (fields.has('hasOnlineJoin') && onlineJoin(url)) hasOnlineJoin = true;
        const trailing = indexInLine === links.length - 1 ? line.slice(priorEnd) : '';
        if (!link && fields.has('link') && !excluded.test(trailing) && publicEventLink(url, adjacent || previousLine))
          link = url.href;
      }
      previousLine = priorEnd || !line.trim() ? '' : line;
    }
  }
  return {
    ...(title && { sharedTitle: title }),
    ...(location && { location }),
    ...(hasOnlineJoin && { hasOnlineJoin: true as const }),
    ...(link && { link }),
  };
}
