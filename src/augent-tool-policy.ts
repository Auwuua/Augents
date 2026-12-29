import { augentRoute, configuredAugentRoutes } from './augent-route-policy.js';

export function selfWakeEnabled(group: string, session?: string): boolean {
  if (configuredAugentRoutes() !== undefined) return augentRoute(group, session)?.features.self_awaken === true;
  return process.env.NANOCLAW_SELF_WAKE === '1' && group === process.env.NANOCLAW_SELF_WAKE_GROUP_ID &&
    (session === undefined || !process.env.NANOCLAW_SELF_WAKE_SESSION_ID || session === process.env.NANOCLAW_SELF_WAKE_SESSION_ID);
}
