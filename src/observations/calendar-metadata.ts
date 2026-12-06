import { isIP } from 'node:net';

export type CalendarSharingField = 'title' | 'location' | 'hasOnlineJoin' | 'link';
export const calendarSharingFields = ['title', 'location', 'hasOnlineJoin', 'link'] as const;

type EventDetails = { title?: string; location?: string; url?: string; notes?: string };

function venueName(location?: string): string | undefined {
  const line = location
    ?.split(/\r\n|\r|\n/)
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return;
  const address =
    /(?<![\p{L}\d])\d{1,6}[-\d]*\s+(?:[\p{L}.'’-]+\s+){1,6}(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|way|court|ct|place|pl)\b/iu;
  const coordinates = /[+-]?\d{1,3}\.\d+\s*(?:[,，;]|\s)\s*[+-]?\d{1,3}\.\d+/u;
  const boundary = Math.min(address.exec(line)?.index ?? line.length, coordinates.exec(line)?.index ?? line.length);
  const name = line
    .slice(0, boundary)
    .replace(/\b(?:gps|coordinates?)\s*:?\s*[([]?\s*$/i, '')
    .replace(/[\s,，;；|–—(\[]+$/u, '');
  if (
    !name ||
    name.length > 100 ||
    /https?:|www\.|@|\d+[.,]\d+|^\d+\s|\b(?:street|avenue|road|boulevard|suite)\b|\d[^,]*\b(?:st|ave|rd|blvd)\b|\b(?:st|ave|rd|blvd)\.?\s+\d|\d+\s*(?:号|弄)/iu.test(
      name,
    )
  )
    return;
  const place =
    /\b(?:room|hall|theat(?:er|re)|cinema|library|cent(?:er|re)|studio|gallery|museum|office|auditorium|hotel|restaurant|lab|building|park|pavilion|plaza|gym|campus|college|university|school|station|clinic|caf[eé])\b|馆|礼堂|劇場|剧场|剧院|会议室|大楼|校区|公园|酒店|餐厅|展厅/iu;
  if (place.test(name)) return name;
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

function luma(hostname: string) {
  return ['luma.com', 'www.luma.com', 'lu.ma', 'www.lu.ma'].includes(hostname);
}

function onlineJoin(url: URL): boolean {
  const { hostname, pathname } = url;
  if (luma(hostname)) return /^\/join(?:\/|$)/i.test(pathname);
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

function decodeLinkPart(value: string): string {
  try {
    // Each successful pass consumes escaped characters, including nested encodings.
    while (/%[0-9a-f]{2}/i.test(value)) {
      const decoded = decodeURIComponent(value);
      if (decoded === value) break;
      value = decoded;
    }
    return value;
  } catch (error) {
    if (error instanceof URIError) return value;
    throw error;
  }
}

const redirectKey =
  /^(?:u|r|url|uri|redirect(?:url|uri|to)?|return(?:url|uri|to)?|next|target|dest(?:ination)?|continue|callback|goto|forward|joinurl)$/i;
const redirectPath = /(?:^|\/)(?:go|out|redirect|redirector|forward|join|meet|meeting)(?:\/|$)/i;
const embeddedLink =
  /https?:\/\/|(?:\bzoom\.(?:us|com)|\bzoomgov\.com|\bmeet\.google\.com|\bteams\.(?:microsoft|live)\.com|\bwebex\.com)\b/i;
const reservedLumaPaths =
  /^(?:home|about|pricing|discover|calendar|calendars|help|support|terms|privacy|changelog|account|settings|search|create|contact|event|events|verify|signin|login|logout|join|meet)$/i;

function publicEventLink(url: URL, context: string): string | undefined {
  const pathname = decodeLinkPart(url.pathname);
  const query = decodeLinkPart(url.search);
  const hash = decodeLinkPart(url.hash);
  const parameters = Array.from(url.searchParams.keys());
  if (
    conferenceService(url.hostname) ||
    !url.hostname.includes('.') ||
    url.hostname.endsWith('.local') ||
    isIP(url.hostname) ||
    url.username ||
    url.password ||
    excluded.test(pathname) ||
    excluded.test(context) ||
    redirectPath.test(pathname) ||
    embeddedLink.test(pathname + query + hash) ||
    parameters.some((key) => secretParam.test(key) || redirectKey.test(decodeLinkPart(key).replace(/[-_]/g, ''))) ||
    /(?:token|password|secret|signature|^#access|login|signin)/i.test(hash) ||
    ['docs.google.com', 'drive.google.com', 'sharepoint.com', 'icloud.com'].some((host) => service(url.hostname, host))
  )
    return;
  if (luma(url.hostname)) {
    const slug = pathname.match(/^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/i)?.[1];
    if (slug && !reservedLumaPaths.test(slug)) return url.origin + url.pathname;
    return;
  }
  if (
    relevant.test(context) ||
    /\/(?:events?|programme|agenda)\/[^/]+/i.test(pathname) ||
    (service(url.hostname, 'eventbrite.com') && /^\/e\/[^/]+/i.test(pathname))
  )
    return url.href;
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
        if (!link && fields.has('link') && !excluded.test(trailing))
          link = publicEventLink(url, adjacent || previousLine);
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
