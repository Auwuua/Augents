import { augentRoute, configuredAugentRoutes } from './augent-route-policy.js';
export function augentAtlEnabled(group: string, session?: string): boolean {
  if (configuredAugentRoutes() !== undefined) {
    const route = augentRoute(group, session);
    return route?.observationMode === 'caretaker' && route.features.atl;
  }
  return process.env.NANOCLAW_AUGENT_ATL === '1' &&
    group === process.env.NANOCLAW_AUGENT_ATL_GROUP_ID &&
    (session === undefined || session === process.env.NANOCLAW_AUGENT_ATL_SESSION_ID);
}
