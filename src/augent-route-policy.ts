/** The Host's compiled route manifest contains no credentials. Disabled Augents
 * do not appear in it. Legacy opt-in environment variables remain supported
 * only when no manifest is configured. */
import fs from 'node:fs';
import path from 'node:path';
import { getDeploymentRoot } from './paths.js';

export interface AugentRoute {
  id: string;
  target: {
    augentId: string;
    sessionId: string;
    messagingGroupId: string;
    ownerUserId: string;
    platformId: string;
    instance: string;
  };
  features: {
    augent_notes: boolean;
    nanoclaw_memory: boolean;
    self_awaken: boolean;
    workspace: boolean;
    sync_files: boolean;
    atl: boolean;
    calendar: boolean;
    web_search: 'off' | 'provider' | 'nanoclaw';
  };
  paths: { notes: string; manifest: string; output: string };
  modelParams: { model?: string; effort?: string; window?: number };
  leanCodex?: boolean;
  observationMode: 'caretaker' | 'periodic' | 'none';
}
const bits = ['augent_notes', 'nanoclaw_memory', 'self_awaken', 'workspace', 'sync_files', 'atl', 'calendar'] as const;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const token = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const matches = (v: unknown, pattern: RegExp): v is string => typeof v === 'string' && pattern.test(v);

export function parseAugentRouteManifest(raw: unknown): readonly AugentRoute[] {
  if (!object(raw) || !Array.isArray(raw.routes)) throw new Error('Invalid Augents route manifest');
  const result: AugentRoute[] = [];
  const used = new Map<string, Set<string>>();
  function distinct(key: string, value: string) {
    const set = used.get(key) ?? new Set();
    if (set.has(value)) throw new Error('Overlapping Augents route ' + key);
    set.add(value);
    used.set(key, set);
  }
  for (const route of raw.routes) {
    if (
      !object(route) ||
      !matches(route.id, identifier) ||
      !object(route.target) ||
      !object(route.features) ||
      !object(route.paths) ||
      !object(route.modelParams)
    )
      throw new Error('Invalid Augents route');
    const { id, target, features, paths, modelParams, leanCodex, observationMode } = route;
    if (
      !['caretaker', 'periodic', 'none'].includes(observationMode as string) ||
      (leanCodex !== undefined && typeof leanCodex !== 'boolean') ||
      bits.some((key) => typeof features[key] !== 'boolean') ||
      !['off', 'provider', 'nanoclaw'].includes(features.web_search as string) ||
      (observationMode !== 'caretaker' && features.atl !== false) ||
      !matches(target.ownerUserId, /^slack:[UW][A-Z0-9]+$/) ||
      !matches(target.platformId, /^slack:D[A-Z0-9]+$/) ||
      !matches(target.instance, /^slack-[a-z0-9][a-z0-9-]*$/) ||
      !['augentId', 'sessionId', 'messagingGroupId'].every((k) => matches(target[k], token)) ||
      !['notes', 'manifest', 'output'].every((key) => typeof paths[key] === 'string' && path.isAbsolute(paths[key])) ||
      (modelParams.model !== undefined && !matches(modelParams.model, /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/)) ||
      (modelParams.effort !== undefined &&
        !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(modelParams.effort as string)) ||
      (modelParams.window !== undefined &&
        !(Number.isSafeInteger(modelParams.window) && Number(modelParams.window) > 0))
    )
      throw new Error('Invalid Augents route policy');
    distinct('id', id);
    for (const key of ['augentId', 'sessionId', 'messagingGroupId', 'instance', 'platformId'])
      distinct(key, target[key] as string);
    for (const key of ['notes', 'manifest', 'output']) distinct('path', path.resolve(paths[key] as string));
    if (observationMode === 'caretaker') distinct('caretaker', 'caretaker');
    // Strip unknown keys, including any accidentally injected credential fields.
    result.push(
      Object.freeze({
        id,
        target: Object.freeze({
          augentId: target.augentId,
          sessionId: target.sessionId,
          messagingGroupId: target.messagingGroupId,
          ownerUserId: target.ownerUserId,
          platformId: target.platformId,
          instance: target.instance,
        }),
        features: Object.freeze(Object.fromEntries([...bits, 'web_search'].map((key) => [key, features[key]]))),
        paths: Object.freeze({ notes: paths.notes, manifest: paths.manifest, output: paths.output }),
        modelParams: Object.freeze({
          model: modelParams.model,
          effort: modelParams.effort,
          window: modelParams.window,
        }),
        leanCodex,
        observationMode,
      } as AugentRoute),
    );
  }
  return Object.freeze(result);
}

let loadedFile: string | undefined;
let loaded: readonly AugentRoute[] | undefined;
export function configuredAugentRoutes(): readonly AugentRoute[] | undefined {
  const name = process.env.NANOCLAW_AUGENTS_CONFIG;
  if (!name) {
    loadedFile = undefined;
    loaded = undefined;
    return;
  }
  const file = path.resolve(getDeploymentRoot(), name);
  if (file !== loadedFile) {
    // A malformed or missing configured file fails closed rather than
    // re-enabling the single-agent environment variables.
    loaded = parseAugentRouteManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
    loadedFile = file;
  }
  return loaded;
}

export function augentRoute(group: string, session?: string): AugentRoute | undefined {
  return configuredAugentRoutes()?.find(
    (route) => route.target.augentId === group && (session === undefined || route.target.sessionId === session),
  );
}
