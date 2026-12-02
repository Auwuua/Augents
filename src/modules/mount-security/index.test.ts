/**
 * Tests for the mount allowlist loader/validator.
 *
 * Covers the two cleanups:
 *  - The loader honors the per-root `readOnly` key (translating it to
 *    `allowReadWrite`) and tolerates the top-level `nonMainReadOnly` key that
 *    setup writes into every fresh install.
 *  - The allowlist is read per call (mtime-keyed cache), so a parse error is
 *    never cached permanently — a fixed file is picked up without a restart.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The config path is a module-level const in production; point it at a
// per-test temp file via a getter so each test is isolated from the cache.
const mockState = vi.hoisted(() => ({ allowlistPath: '', dataDir: '', groupsDir: '' }));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../config.js');
  return {
    ...actual,
    get MOUNT_ALLOWLIST_PATH() {
      return mockState.allowlistPath;
    },
    get DATA_DIR() {
      return mockState.dataDir;
    },
    get GROUPS_DIR() {
      return mockState.groupsDir;
    },
  };
});

import { loadMountAllowlist, validateMount } from './index.js';
import { SOURCE_ROOT } from '../../paths.js';

let tmpDir: string;
let configFile: string;
let projectsDir: string;
let repoDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnt-sec-'));
  configFile = path.join(tmpDir, 'mount-allowlist.json');
  mockState.allowlistPath = configFile;
  mockState.dataDir = path.join(tmpDir, 'deployment', 'data');
  mockState.groupsDir = path.join(tmpDir, 'deployment', 'groups');

  projectsDir = path.join(tmpDir, 'projects');
  repoDir = path.join(projectsDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeAllowlist(obj: unknown): void {
  fs.writeFileSync(configFile, JSON.stringify(obj, null, 2) + '\n');
}

describe('loadMountAllowlist', () => {
  it('translates per-root readOnly:false into a read-write grant', () => {
    writeAllowlist({
      allowedRoots: [{ path: projectsDir, readOnly: false }],
      blockedPatterns: [],
    });

    const allowlist = loadMountAllowlist();
    expect(allowlist).not.toBeNull();
    expect(allowlist!.allowedRoots[0].allowReadWrite).toBe(true);

    // ...and a mount that requests read-write actually gets it.
    const result = validateMount({ hostPath: repoDir, readonly: false });
    expect(result.allowed).toBe(true);
    expect(result.effectiveReadonly).toBe(false);
  });

  it('keeps readOnly:true as a read-only grant', () => {
    writeAllowlist({
      allowedRoots: [{ path: projectsDir, readOnly: true }],
      blockedPatterns: [],
    });

    const allowlist = loadMountAllowlist();
    expect(allowlist!.allowedRoots[0].allowReadWrite).toBe(false);

    const result = validateMount({ hostPath: repoDir, readonly: false });
    expect(result.allowed).toBe(true);
    expect(result.effectiveReadonly).toBe(true);
  });

  it('tolerates an unknown top-level nonMainReadOnly key', () => {
    writeAllowlist({
      allowedRoots: [{ path: projectsDir, allowReadWrite: true }],
      blockedPatterns: [],
      nonMainReadOnly: true,
    });

    const allowlist = loadMountAllowlist();
    expect(allowlist).not.toBeNull();
    expect(allowlist!.allowedRoots).toHaveLength(1);
    expect(allowlist!.allowedRoots[0].allowReadWrite).toBe(true);
  });

  it('picks up a fixed file without a restart (parse errors are not cached)', () => {
    // A broken edit blocks all mounts...
    fs.writeFileSync(configFile, 'not valid json {');
    expect(loadMountAllowlist()).toBeNull();

    // ...but fixing the file recovers on the very next call — no restart.
    writeAllowlist({
      allowedRoots: [{ path: projectsDir, allowReadWrite: true }],
      blockedPatterns: [],
    });
    const allowlist = loadMountAllowlist();
    expect(allowlist).not.toBeNull();
    expect(allowlist!.allowedRoots).toHaveLength(1);
  });

  it("refuses the local OneCLI gateway's directory even under an allowed root", () => {
    const onecliDir = path.join(tmpDir, '.onecli');
    fs.mkdirSync(onecliDir);
    writeAllowlist({ allowedRoots: [{ path: tmpDir, allowReadWrite: true }], blockedPatterns: [] });

    const result = validateMount({ hostPath: onecliDir, containerPath: 'onecli' });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('.onecli');
    // The root beside it is still mountable.
    expect(validateMount({ hostPath: repoDir }).allowed).toBe(true);
  });

  it('returns null when the allowlist file is missing', () => {
    // No file written.
    expect(loadMountAllowlist()).toBeNull();
  });

  it('refuses aliases of private deployment trees, including a parent and a sibling group', () => {
    const sibling = path.join(mockState.groupsDir, 'other-group');
    fs.mkdirSync(sibling, { recursive: true });
    fs.mkdirSync(mockState.dataDir);
    writeAllowlist({ allowedRoots: [{ path: tmpDir, allowReadWrite: true }], blockedPatterns: [] });
    expect(validateMount({ hostPath: tmpDir }).allowed).toBe(false);
    expect(validateMount({ hostPath: sibling, readonly: false }).allowed).toBe(false);
    expect(validateMount({ hostPath: mockState.dataDir }).allowed).toBe(false);
    expect(validateMount({ hostPath: repoDir, readonly: false }).effectiveReadonly).toBe(false);
  });

  it('refuses a writable extra mount exposing the Framework source', () => {
    writeAllowlist({ allowedRoots: [{ path: SOURCE_ROOT, allowReadWrite: true }], blockedPatterns: [] });
    expect(validateMount({ hostPath: SOURCE_ROOT, readonly: false }).reason).toContain('read-only');
  });
});
