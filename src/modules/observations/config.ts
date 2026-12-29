import fs from 'node:fs';
import path from 'node:path';

import { readEnvFile } from '../../env.js';
import { loadObservationSettings, type ObservationSettings } from '../../observations/preferences.js';
import { slackWebhook } from '../../observations/status.js';
import { configuredAugentRoutes } from '../../augent-route-policy.js';
import { getDeploymentRoot } from '../../paths.js';
import { log } from '../../log.js';
import { parseEventKitCalendarConfig, type EventKitCalendarConfig } from '../../observations/eventkit-calendar.js';

export interface ObservationsConfig {
  /** Absent on the legacy caretaker route. Periodic routes never read ATL. */
  ruleId?: string;
  calendarAuthorized?: boolean;
  /** Explicit Host grant; does not authorize data sources or enable scheduling. */
  controllerEnabled?: boolean;
  sleepTypeIds: readonly string[];
  readSettings: () => ObservationSettings;
  scheduleEnabled?: boolean;
  target: {
    augentId: string;
    messagingGroupId: string;
    sessionId: string;
    ownerUserId: string;
    platformId: string;
    instance: string;
  };
  quota?: { minimumRemainingPercent: number; proxyHost?: string };
  leanCodex?: boolean;
  reminderPolicy?: string;
  calendar?: EventKitCalendarConfig;
  slack?: { webhook: URL; labelsFile?: string };
}
let loaded: ObservationsConfig[] | undefined;

function calendarConfig(root: string, setting: unknown): EventKitCalendarConfig | undefined {
  if (setting === undefined) return;
  if (typeof setting !== 'string' || !setting.trim()) {
    log.warn('Observations Calendar configuration unavailable', { reason: 'invalid' });
    return;
  }
  const file = path.resolve(root, setting);
  try {
    return parseEventKitCalendarConfig(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(file));
  } catch (error) {
    const reason = error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'invalid';
    log.warn('Observations Calendar configuration unavailable', { reason });
  }
}

function validTarget(target: ObservationsConfig['target']) {
  return (
    target &&
    [
      target.augentId,
      target.messagingGroupId,
      target.sessionId,
      target.ownerUserId,
      target.platformId,
      target.instance,
    ].every((v) => typeof v === 'string' && !!v.trim()) &&
    target.ownerUserId.startsWith('slack:') &&
    /^slack:D[A-Z0-9]+$/.test(target.platformId)
  );
}

export function observationRoutes(): ObservationsConfig[] {
  if (loaded !== undefined) return loaded;
  const env = readEnvFile(['NANOCLAW_OBSERVATIONS_CONFIG', 'OBSERVATIONS_SLACK_WEBHOOK']);
  const name = process.env.NANOCLAW_OBSERVATIONS_CONFIG ?? env.NANOCLAW_OBSERVATIONS_CONFIG;
  if (!name) {
    if (configuredAugentRoutes()?.length) throw new Error('Missing Observations wiring for the enabled Augents routes');
    return (loaded = []);
  }
  const root = getDeploymentRoot();
  const raw = JSON.parse(fs.readFileSync(path.resolve(root, name), 'utf8'));
  const {
    target,
    timezone,
    sleepTypeIds,
    quota,
    leanCodex,
    reminderPolicy,
    preferencesFile,
    calendarFile,
    logFeed,
    scheduleEnabled,
    controllerEnabled,
    routineTargets = [],
  } = raw;
  if (
    !Array.isArray(routineTargets) ||
    (!target && routineTargets.length === 0) ||
    (target &&
      (!validTarget(target) ||
        !Array.isArray(sleepTypeIds) ||
        !sleepTypeIds.length ||
        sleepTypeIds.some((id: unknown) => typeof id !== 'string' || !id.trim()))) ||
    (controllerEnabled !== undefined && typeof controllerEnabled !== 'boolean') ||
    (scheduleEnabled !== undefined && typeof scheduleEnabled !== 'boolean') ||
    (logFeed !== undefined && typeof logFeed !== 'boolean') ||
    (leanCodex !== undefined && typeof leanCodex !== 'boolean') ||
    (preferencesFile !== undefined && (typeof preferencesFile !== 'string' || !preferencesFile.trim())) ||
    (reminderPolicy !== undefined &&
      (typeof reminderPolicy !== 'string' || !reminderPolicy.trim() || reminderPolicy.length > 2000))
  ) {
    throw new Error('Invalid Observations target or schedule.');
  }
  function validQuota(quota: ObservationsConfig['quota']) {
    return !(
      quota !== undefined &&
      (!quota ||
        !Number.isFinite(quota.minimumRemainingPercent) ||
        quota.minimumRemainingPercent < 0 ||
        quota.minimumRemainingPercent > 100 ||
        (quota.proxyHost !== undefined &&
          (typeof quota.proxyHost !== 'string' || !/^[a-zA-Z0-9.-]+$/.test(quota.proxyHost))))
    );
  }
  if (!validQuota(quota)) throw new Error('Invalid Observations Codex quota configuration.');
  const webhook =
    logFeed === true ? (process.env.OBSERVATIONS_SLACK_WEBHOOK ?? env.OBSERVATIONS_SLACK_WEBHOOK) : undefined;
  const labelsFile = typeof raw.slackLabelsFile === 'string' && path.resolve(root, raw.slackLabelsFile);
  const readSettings = loadObservationSettings(root, { preferencesFile, legacyTimezone: timezone }, () =>
    log.warn('Invalid observations-settings.json; using last valid settings'),
  );
  const routes: ObservationsConfig[] = [];
  if (target)
    routes.push({
      target,
      sleepTypeIds,
      scheduleEnabled,
      controllerEnabled,
      readSettings,
      quota,
      leanCodex,
      reminderPolicy,
      calendar: calendarConfig(root, calendarFile),
      ...(webhook && { slack: { webhook: slackWebhook(webhook), ...(labelsFile && { labelsFile }) } }),
    });
  for (const route of routineTargets) {
    if (
      !route ||
      !validTarget(route.target) ||
      (route.quota !== null && !validQuota(route.quota)) ||
      (route.leanCodex !== undefined && typeof route.leanCodex !== 'boolean') ||
      (route.controllerEnabled !== undefined && typeof route.controllerEnabled !== 'boolean') ||
      (route.scheduleEnabled !== undefined && typeof route.scheduleEnabled !== 'boolean') ||
      typeof route.ruleId !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(route.ruleId) ||
      routes.some(
        (r) =>
          r.ruleId === route.ruleId ||
          r.target.augentId === route.target.augentId ||
          r.target.sessionId === route.target.sessionId ||
          r.target.messagingGroupId === route.target.messagingGroupId ||
          (r.target.instance === route.target.instance && r.target.platformId === route.target.platformId),
      )
    )
      throw new Error('Invalid or overlapping Observations routine target.');
    routes.push({
      target: route.target,
      ruleId: route.ruleId,
      sleepTypeIds: [],
      readSettings,
      scheduleEnabled: route.scheduleEnabled,
      controllerEnabled: route.controllerEnabled,
      quota: route.quota === null ? undefined : (route.quota ?? quota),
      leanCodex: route.leanCodex,
      calendarAuthorized: route.calendarFile !== undefined,
      calendar: calendarConfig(root, route.calendarFile),
    });
  }
  const compiled = configuredAugentRoutes();
  if (compiled !== undefined) {
    // The launcher generates both files from the same enabled bindings. Reject
    // stale/mismatched observation wiring rather than reviving a disabled route.
    if (
      compiled.length !== routes.length ||
      routes.some((route) => {
        const match = compiled.find((agent) => agent.target.augentId === route.target.augentId);
        return (
          !match ||
          Object.keys(match.target).some(
            (key) => match.target[key as keyof typeof match.target] !== route.target[key as keyof typeof route.target],
          ) ||
          (match.observationMode === 'caretaker' ? route.ruleId !== undefined : route.ruleId !== match.id) ||
          (match.observationMode === 'none' && route.scheduleEnabled !== false)
        );
      })
    )
      throw new Error('Observations wiring does not match the enabled Augents routes');
  }
  return (loaded = routes);
}

// Other existing modules use this accessor for caretaker-only tools/permissions. Do
// not silently grant those capabilities to a new periodic-only route.
export function observationsConfig(): ObservationsConfig | null {
  return observationRoutes().find((r) => r.ruleId === undefined) ?? null;
}

export function observationsControllerEnabled(group: string, session?: string): boolean {
  return observationRoutes().some(
    (route) =>
      route.controllerEnabled === true &&
      route.scheduleEnabled !== false &&
      route.target.augentId === group &&
      (session === undefined || route.target.sessionId === session),
  );
}

/** Exact configured session; independent tools may operate even when schedule checks are off. */
export function observationRoute(group: string, session: string): ObservationsConfig | undefined {
  return observationRoutes().find((route) => route.target.augentId === group && route.target.sessionId === session);
}
