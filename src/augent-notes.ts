import { augentRoute, configuredAugentRoutes } from './augent-route-policy.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyWorkingNotePatch } from './augent-note-patch.js';

export interface AugentNote {
  text: string;
  updatedAt: string | null;
}

export function augentNotesEnabled(groupId: string, sessionId?: string): boolean {
  return !!augentNotesFile(groupId, sessionId);
}

export function augentNotesFile(groupId: string, sessionId?: string): string | undefined {
  if (configuredAugentRoutes() !== undefined) {
    const route = augentRoute(groupId, sessionId);
    return route?.features.augent_notes ? route.paths.notes : undefined;
  }
  return (
    process.env.NANOCLAW_AUGENT_NOTES_FILE &&
    groupId &&
    groupId === process.env.NANOCLAW_AUGENT_NOTES_GROUP_ID &&
    (sessionId === undefined || (!!sessionId && sessionId === process.env.NANOCLAW_AUGENT_NOTES_SESSION_ID))
  ) ? process.env.NANOCLAW_AUGENT_NOTES_FILE : undefined;
}

export function readAugentNote(file: string): AugentNote {
  try {
    const { text, updatedAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof text !== 'string' || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
      throw new Error('Invalid working note');
    }
    return { text, updatedAt };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', updatedAt: null };
    throw error;
  }
}

export function morningAugentNote(phase: string, groupId: string, sessionId: string): AugentNote | undefined {
  if (phase !== 'morning') return;
  const file = augentNotesFile(groupId, sessionId);
  if (!file) return;
  const note = readAugentNote(file);
  if (note.text.trim()) return note;
}

/** Synchronous read/patch/rename: a single host owns writes; no async gap between checking and saving. */
export function patchAugentNote(file: string, input: Record<string, unknown>, now = Date.now()) {
  if (typeof input.patch !== 'string' || Object.keys(input).length !== 1) {
    return { status: 'invalid', message: 'Pass only a patch string for working-note.md.' };
  }
  const current = readAugentNote(file);
  const result = applyWorkingNotePatch(current.text, input.patch);
  if (result.status === 'conflict') return { ...result, note: current };
  if (result.status !== 'ok') return result;
  const { text } = result;
  const changed = text !== current.text;
  const nextUpdatedAt = changed
    ? new Date(Math.max(now, current.updatedAt ? Date.parse(current.updatedAt) + 1 : now)).toISOString()
    : current.updatedAt;
  if (changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.tmp-' + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify({ text, updatedAt: nextUpdatedAt }) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  return { status: 'ok', updatedAt: nextUpdatedAt };
}
