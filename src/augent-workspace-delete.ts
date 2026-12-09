import fs from 'node:fs';
import path from 'node:path';
import { AnchoredDir } from './anchored-dir.js';
import { isSafeAttachmentName } from './attachment-safety.js';

export const WORKSPACE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function validDeletionId(id: unknown): id is string {
  return typeof id === 'string' && ID.test(id);
}
interface RecordData { path: string; expiresAt: number }
function components(relative: string) {
  const parts = relative.split('/');
  if (relative.length > 4096 || parts.length > 63 || path.win32.isAbsolute(relative) ||
      /^[A-Za-z]:/.test(relative) || parts.some(p => !isSafeAttachmentName(p) || Buffer.byteLength(p) > 255)) {
    throw new Error('Use a relative path within /workspace/work/ without links or parent traversal.');
  }
  return parts;
}
function record(slot: AnchoredDir): RecordData {
  const value = JSON.parse(slot.readFile('record.json').toString()) as RecordData;
  if (typeof value.path !== 'string' || !Number.isSafeInteger(value.expiresAt)) throw new Error('Invalid deletion record');
  components(value.path);
  return value;
}
function exists(dir: AnchoredDir, name: string): fs.Stats | undefined {
  try { return dir.lstat(name); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}
function identity(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}
function privateRoot(root: string, group: string, session: string, create = false) {
  if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return AnchoredDir.open(root, [group, session], create);
}
function parentFor(root: string, group: string, session: string, parts: string[]) {
  const parent = AnchoredDir.open(root, [group, session, 'work', ...parts.slice(0, -1)]);
  if (!parent) throw new Error('Workspace parent folder is missing.');
  return parent;
}

export function deleteWorkspaceEntry(workRoot: string, storage: string, group: string, session: string,
    relative: string, id: string, now = Date.now()) {
  if (!validDeletionId(id)) throw new Error('Invalid deletion ID');
  const parts = components(relative);
  const name = parts[parts.length - 1]!;
  const store = privateRoot(storage, group, session, true)!;
  let slot: AnchoredDir | null = null;
  try {
    slot = store.openDir(id);
    if (slot) {
      const old = record(slot);
      if (old.path !== relative || !exists(slot, 'entry') || old.expiresAt <= now) {
        throw new Error('Deletion request no longer available; check the workspace before retrying.');
      }
      return { deletionId: id, expiresAt: new Date(old.expiresAt).toISOString() };
    }
    const parent = parentFor(workRoot, group, session, parts);
    try {
      const current = exists(parent, name);
      if (!current || (!current.isFile() && !current.isDirectory())) throw new Error('Only existing files or folders can be deleted; links are not accepted.');
      const expiresAt = now + WORKSPACE_RETENTION_MS;
      slot = store.openDir(id, 'exclusive')!;
      // Journal first: a process exit after the rename must not lose the restore path.
      slot.writeNewFile('record.json', Buffer.from(JSON.stringify({ path: relative, expiresAt })));
      parent.moveEntry(name, slot, 'entry');
      if (!identity(current, slot.lstat('entry'))) {
        // Preserve a concurrently replaced entry indefinitely for manual recovery.
        slot.remove('record.json');
        throw new Error('The entry changed during deletion; it was retained for manual recovery.');
      }
      return { deletionId: id, expiresAt: new Date(expiresAt).toISOString() };
    } finally { parent.close(); }
  } finally {
    slot?.close();
    store.close();
  }
}

export function recoverWorkspaceEntry(workRoot: string, storage: string, group: string, session: string,
    id: string, now = Date.now()) {
  if (!validDeletionId(id)) throw new Error('Invalid deletion ID');
  const slot = privateRoot(storage, group, session);
  if (!slot) throw new Error('No recoverable entry for that deletion ID.');
  let held: AnchoredDir | null = null;
  try {
    held = slot.openDir(id);
    const current = held && exists(held, 'entry');
    if (!held || !current || !exists(held, 'record.json')) throw new Error('No recoverable entry for that deletion ID.');
    const saved = record(held);
    if (now >= saved.expiresAt) throw new Error('The recovery period has expired.');
    const parts = components(saved.path);
    const name = parts[parts.length - 1]!;
    const parent = parentFor(workRoot, group, session, parts);
    try {
      if (exists(parent, name)) throw new Error('The original path is occupied; move that entry before recovering.');
      if (current.isDirectory()) {
        // Claim a vacant destination first. Rename cannot overwrite a nonempty folder or file.
        const placeholder = parent.openDir(name, 'exclusive')!;
        try {
          if (!identity(placeholder.stat(), parent.lstat(name))) throw new Error('Restore destination changed.');
          held.moveEntry('entry', parent, name);
        } catch (err) {
          try { if (identity(placeholder.stat(), parent.lstat(name))) parent.rmdir(name); } catch {}
          throw err;
        } finally { placeholder.close(); }
      } else if (current.isFile()) {
        held.linkEntry('entry', parent, name);
        held.unlink('entry');
      } else throw new Error('This entry requires manual recovery.');
      return { path: saved.path };
    } finally { parent.close(); }
  } finally {
    held?.close();
    slot.close();
  }
}

export function purgeWorkspaceDeletes(storage: string, group: string, session: string, now = Date.now()) {
  const store = privateRoot(storage, group, session);
  let removed = 0;
  if (!store) return removed;
  try {
    for (const id of store.entries()) {
      if (!validDeletionId(id)) continue;
      try {
        const slot = store.openDir(id);
        if (!slot) continue;
        try {
          // Missing/invalid records are never auto-purged.
          if (record(slot).expiresAt > now) continue;
          if (exists(slot, 'entry')) {
            slot.remove('entry', true);
            removed++;
          }
          slot.unlink('record.json');
        } finally { slot.close(); }
        store.rmdir(id);
      } catch { /* Leave interrupted or unrecognized entries in private storage. */ }
    }
    return removed;
  } finally { store.close(); }
}
