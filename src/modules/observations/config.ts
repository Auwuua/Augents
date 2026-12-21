import fs from 'node:fs';
import path from 'node:path';

import { readEnvFile } from '../../env.js';
import { loadObservationSettings, type ObservationSettings } from '../../observations/preferences.js';
import { slackWebhook } from '../../observations/status.js';
import { getDeploymentRoot } from '../../paths.js';
import { log } from '../../log.js';
import { parseEventKitCalendarConfig, type EventKitCalendarConfig } from '../../observations/eventkit-calendar.js';

export interface ObservationsConfig {
  /** Absent on the legacy caretaker route. Periodic routes never read ATL. */
  ruleId?: string;
  calendarAuthorized?: boolean;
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
  if (!name) return (loaded = []);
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
    (scheduleEnabled !== undefined && typeof scheduleEnabled !== 'boolean') ||
    (logFeed !== undefined && typeof logFeed !== 'boolean') ||
    (leanCodex !== undefined && typeof leanCodex !== 'boolean') ||
    (preferencesFile !== undefined && (typeof preferencesFile !== 'string' || !preferencesFile.trim())) ||
    (reminderPolicy !== undefined &&
      (typeof reminderPolicy !== 'string' || !reminderPolicy.trim() || reminderPolicy.length > 2000))
  ) {
    throw new Error('Invalid Observations target or schedule.');
  }
  if (
    quota !== undefined &&
    (!quota ||
      !Number.isFinite(quota.minimumRemainingPercent) ||
      quota.minimumRemainingPercent < 0 ||
      quota.minimumRemainingPercent > 100 ||
      (quota.proxyHost !== undefined &&
        (typeof quota.proxyHost !== 'string' || !/^[a-zA-Z0-9.-]+$/.test(quota.proxyHost))))
  ) {
    throw new Error('Invalid Observations Codex quota configuration.');
  }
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
      quota,
      calendarAuthorized: route.calendarFile !== undefined,
      calendar: calendarConfig(root, route.calendarFile),
    });
  }
  return (loaded = routes);
}

// Other existing modules use this accessor for caretaker-only tools/permissions. Do
// not silently grant those capabilities to a new periodic-only route.
export function observationsConfig(): ObservationsConfig | null {
  return observationRoutes().find((r) => r.ruleId === undefined) ?? null;
}
