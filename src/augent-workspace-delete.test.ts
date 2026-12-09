import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { deleteWorkspaceEntry, recoverWorkspaceEntry, purgeWorkspaceDeletes, WORKSPACE_RETENTION_MS } from './augent-workspace-delete.js';

let root: string, work: string, hold: string;
const group = 'group', session = 'session', now = 1_800_000_000_000;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), 'workspace-delete-'));
  work = path.join(root, group, session, 'work');
  hold = path.join(root, 'private');
  fs.mkdirSync(path.join(work, 'drafts'), { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const at = (rel: string) => path.join(work, rel);
const drop = (rel: string, id: string = randomUUID()) => deleteWorkspaceEntry(root, hold, group, session, rel, id, now);
const recover = (id: string, clock = now) => recoverWorkspaceEntry(root, hold, group, session, id, clock);

test('deletes nested file using a relative path, then immediately restores from the persisted record', () => {
  fs.writeFileSync(at('drafts/旧版.md'), 'notes');
  const result = drop('drafts/旧版.md');
  expect(result.expiresAt).toBe(new Date(now + WORKSPACE_RETENTION_MS).toISOString());
  expect(fs.existsSync(at('drafts/旧版.md'))).toBe(false);
  expect(drop('drafts/旧版.md', result.deletionId)).toEqual(result);
  expect(recover(result.deletionId)).toEqual({ path: 'drafts/旧版.md' });
  expect(fs.readFileSync(at('drafts/旧版.md'), 'utf8')).toBe('notes');
  expect(() => recover(result.deletionId)).toThrow('No recoverable entry');
});
test('recovers a nested folder without overwriting a new entry', () => {
  fs.mkdirSync(at('drafts/folder'));
  fs.writeFileSync(at('drafts/folder/item'), 'original');
  const { deletionId } = drop('drafts/folder');
  fs.mkdirSync(at('drafts/folder'));
  fs.writeFileSync(at('drafts/folder/item'), 'replacement');
  expect(() => recover(deletionId)).toThrow('occupied');
  expect(fs.readFileSync(at('drafts/folder/item'), 'utf8')).toBe('replacement');
  fs.renameSync(at('drafts/folder'), at('drafts/new-folder'));
  recover(deletionId);
  expect(fs.readFileSync(at('drafts/folder/item'), 'utf8')).toBe('original');
});
test('rejects absolute paths, traversal, and linked leaves or parents', () => {
  fs.symlinkSync(root, at('parent'));
  fs.symlinkSync(path.join(root, 'file'), at('leaf'));
  for (const invalid of ['/etc/passwd', '', 'drafts/../leaf', 'drafts//item', '.', 'C:\\work', 'parent/file', 'leaf']) {
    expect(() => drop(invalid)).toThrow();
  }
});
test('purges after exactly seven days without touching recreated workspace entries or link targets', () => {
  fs.writeFileSync(path.join(root, 'keep'), 'outside');
  fs.symlinkSync(path.join(root, 'keep'), at('drafts/link'));
  const { deletionId } = drop('drafts');
  fs.mkdirSync(at('drafts'));
  fs.writeFileSync(at('drafts/new'), 'new');
  const expiry = now + WORKSPACE_RETENTION_MS;
  expect(purgeWorkspaceDeletes(hold, group, session, expiry - 1)).toBe(0);
  expect(() => recover(deletionId, expiry)).toThrow('expired');
  expect(purgeWorkspaceDeletes(hold, group, session, expiry)).toBe(1);
  expect(purgeWorkspaceDeletes(hold, group, session, expiry + 1)).toBe(0);
  expect(fs.readFileSync(path.join(root, 'keep'), 'utf8')).toBe('outside');
  expect(fs.readFileSync(at('drafts/new'), 'utf8')).toBe('new');
});
test('scopes recovery to the original session', () => {
  fs.writeFileSync(at('drafts/file'), 'original');
  const { deletionId } = drop('drafts/file');
  expect(() => recoverWorkspaceEntry(root, hold, group, 'another', deletionId, now)).toThrow('No recoverable entry');
});
