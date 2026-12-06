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
    (leanCodex !== undefined && typeof leanCodex !== 'boolean') ||
    (preferencesFile !== undefined && (typeof preferencesFile !== 'string' || !preferencesFile.trim())) ||
    (calendarFile !== undefined && (typeof calendarFile !== 'string' || !calendarFile.trim())) ||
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
  const webhook = process.env.OBSERVATIONS_SLACK_WEBHOOK ?? env.OBSERVATIONS_SLACK_WEBHOOK;
  const labelsFile = typeof raw.slackLabelsFile === 'string' && path.resolve(root, raw.slackLabelsFile);
  const calendarPath = typeof calendarFile === 'string' ? path.resolve(root, calendarFile) : undefined;
  loaded = {
    target,
    sleepTypeIds,
    readSettings: loadObservationSettings(root, { preferencesFile, legacyTimezone: timezone, graceMinutes }, () =>
      log.warn('Invalid observations-settings.json; using last valid settings'),
    ),
    quota,
    leanCodex,
    reminderPolicy,
    ...(calendarPath && {
      calendar: parseEventKitCalendarConfig(
        JSON.parse(fs.readFileSync(calendarPath, 'utf8')),
        path.dirname(calendarPath),
      ),
    }),
    ...(webhook && { slack: { webhook: slackWebhook(webhook), ...(labelsFile && { labelsFile }) } }),
  };
  return loaded;
}
