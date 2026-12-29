import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  augentRoute,
  configuredAugentRoutes,
  parseAugentRouteManifest,
  type AugentRoute,
} from './augent-route-policy.js';

const route = (suffix: string, observationMode: AugentRoute['observationMode']) => {
  const id = 'Augent' + suffix.toUpperCase();
  return {
    id,
    observationMode,
    target: {
      augentId: 'ag-' + suffix,
      sessionId: 's-' + suffix,
      messagingGroupId: 'mg-' + suffix,
      ownerUserId: 'slack:UTEST',
      platformId: 'slack:DTEST' + suffix.toUpperCase(),
      instance: 'slack-' + suffix,
    },
    features: {
      augent_notes: true,
      nanoclaw_memory: false,
      self_awaken: true,
      workspace: true,
      sync_files: false,
      atl: observationMode === 'caretaker',
      calendar: true,
      web_search: 'provider',
    },
    paths: {
      notes: '/fixture/state/notes/' + id + '.json',
      manifest: '/fixture/settings/' + id + '/synced-files',
      output: '/fixture/state/synced-files/' + id,
    },
    modelParams: {},
  };
};
afterEach(() => vi.unstubAllEnvs());
it('loads exact group/session identities without sharing grants across modes', () => {
  const a = route('a', 'caretaker'),
    b = route('b', 'periodic');
  expect(parseAugentRouteManifest({ routes: [a, b] })).toMatchObject([a, b]);
  expect(() => parseAugentRouteManifest({ routes: [a, { ...b, features: { ...b.features, atl: true } }] })).toThrow(
    'policy',
  );
  expect(() => parseAugentRouteManifest({ routes: [a, { ...b, observationMode: 'caretaker' }] })).toThrow('caretaker');
  for (const key of ['augentId', 'sessionId', 'messagingGroupId', 'instance', 'platformId'] as const) {
    expect(() =>
      parseAugentRouteManifest({ routes: [a, { ...b, target: { ...b.target, [key]: a.target[key] } }] }),
    ).toThrow('Overlapping');
  }
});
it('rejects a missing/malformed compiled manifest rather than activating legacy grants', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-compiled-'));
  try {
    const file = path.join(tmp, 'manifest.json');
    vi.stubEnv('NANOCLAW_AUGENTS_CONFIG', file);
    vi.stubEnv('NANOCLAW_AUGENT_NOTES_FILE', '/legacy/should-not-load');
    expect(() => configuredAugentRoutes()).toThrow();
    fs.writeFileSync(file, '{}');
    expect(() => configuredAugentRoutes()).toThrow();
    const a = route('a', 'caretaker'),
      b = route('b', 'periodic');
    fs.writeFileSync(file, JSON.stringify({ routes: [a, b] }));
    expect(augentRoute(a.target.augentId, a.target.sessionId)).toMatchObject(a);
    expect(augentRoute(b.target.augentId, a.target.sessionId)).toBeUndefined();
    vi.stubEnv('NANOCLAW_AUGENTS_CONFIG', path.join(tmp, 'empty.json'));
    fs.writeFileSync(path.join(tmp, 'empty.json'), '{"routes":[]}');
    expect(configuredAugentRoutes()).toEqual([]);
    expect(augentRoute(a.target.augentId, a.target.sessionId)).toBeUndefined();
    vi.stubEnv('NANOCLAW_AUGENTS_CONFIG', '');
    expect(configuredAugentRoutes()).toBeUndefined();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
