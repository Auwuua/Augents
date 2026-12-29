import { augentRoute, configuredAugentRoutes } from './augent-route-policy.js';
export function augentCalendarEnabled(group: string, session?: string): boolean {
  if (configuredAugentRoutes() !== undefined) return augentRoute(group, session)?.features.calendar === true;
  return process.env.NANOCLAW_AUGENT_CALENDAR === '1' &&
    group === process.env.NANOCLAW_AUGENT_CALENDAR_GROUP_ID &&
    (session === undefined || session === process.env.NANOCLAW_AUGENT_CALENDAR_SESSION_ID);
}
