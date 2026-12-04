import { readEnvFile } from '../env.js';
import { getDeploymentRoot } from '../paths.js';
import { isValidTimezone } from '../timezone.js';
import { createATLProvider, type ATLProviderOptions } from './atl.js';

export { createATLProvider } from './atl.js';
export type { ATLLatestActivity, ATLCurrentState, ATLProviderOptions } from './atl.js';
export { createATLScheduler } from './scheduler.js';
export type { ATLScheduleConfig, ATLScheduleDecision } from './scheduler.js';

export function createDeploymentATLProvider(
  root = getDeploymentRoot(),
  options: Pick<ATLProviderOptions, 'timezone' | 'freshnessMs' | 'historyTypeIds'> = {},
) {
  const env = readEnvFile(['ATL_TOKEN', 'TZ'], root);
  const timezone = [process.env.TZ, env.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone].find(
    (zone) => zone && isValidTimezone(zone),
  );
  return createATLProvider({ token: process.env.ATL_TOKEN ?? env.ATL_TOKEN, timezone, ...options });
}

let deployment: ReturnType<typeof createDeploymentATLProvider> | undefined;

export function getATLCurrentState() {
  return (deployment ??= createDeploymentATLProvider()).getATLCurrentState();
}

export function getATLLatestActivity() {
  return (deployment ??= createDeploymentATLProvider()).getATLLatestActivity();
}
