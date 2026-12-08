import fs from 'node:fs';
import path from 'node:path';

import { readEnvFile } from '../../env.js';
import { loadObservationSettings, type ObservationSettings } from '../../observations/preferences.js';
import { slackWebhook } from '../../observations/status.js';
import { getDeploymentRoot } from '../../paths.js';
import { log } from '../../log.js';
import { parseEventKitCalendarConfig, type EventKitCalendarConfig } from '../../observations/eventkit-calendar.js';

export interface ObservationsConfig {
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
let loaded: ObservationsConfig | null | undefined;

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

export function observationsConfig(): ObservationsConfig | null {
  if (loaded !== undefined) return loaded;
  const env = readEnvFile(['NANOCLAW_OBSERVATIONS_CONFIG', 'OBSERVATIONS_SLACK_WEBHOOK']);
  const name = process.env.NANOCLAW_OBSERVATIONS_CONFIG ?? env.NANOCLAW_OBSERVATIONS_CONFIG;
  if (!name) return (loaded = null);
  const root = getDeploymentRoot();
  const raw = JSON.parse(fs.readFileSync(path.resolve(root, name), 'utf8'));
  const {
    target,
    timezone,
    sleepTypeIds,
    graceMinutes,
    quota,
    leanCodex,
    reminderPolicy,
    preferencesFile,
    calendarFile,
    logFeed,
    scheduleEnabled,
  } = raw;
  if (
    !target ||
    [
      target.augentId,
      target.messagingGroupId,
      target.sessionId,
      target.ownerUserId,
      target.platformId,
      target.instance,
    ].some((value) => typeof value !== 'string' || !value.trim()) ||
    !target.ownerUserId.startsWith('slack:') ||
    !/^slack:D[A-Z0-9]+$/.test(target.platformId) ||
    !Array.isArray(sleepTypeIds) ||
    !sleepTypeIds.length ||
    sleepTypeIds.some((id) => typeof id !== 'string' || !id.trim()) ||
    (graceMinutes !== undefined && (!Number.isFinite(graceMinutes) || graceMinutes < 0)) ||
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
  const webhook = logFeed === true
    ? (process.env.OBSERVATIONS_SLACK_WEBHOOK ?? env.OBSERVATIONS_SLACK_WEBHOOK)
    : undefined;
  const labelsFile = typeof raw.slackLabelsFile === 'string' && path.resolve(root, raw.slackLabelsFile);
  const calendar = calendarConfig(root, calendarFile);
  loaded = {
    target,
    sleepTypeIds,
    scheduleEnabled,
    readSettings: loadObservationSettings(root, { preferencesFile, legacyTimezone: timezone, graceMinutes }, () =>
      log.warn('Invalid observations-settings.json; using last valid settings'),
    ),
    quota,
    leanCodex,
    reminderPolicy,
    ...(calendar && { calendar }),
    ...(webhook && { slack: { webhook: slackWebhook(webhook), ...(labelsFile && { labelsFile }) } }),
  };
  return loaded;
}
