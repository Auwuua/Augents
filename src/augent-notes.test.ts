import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from './types.js';
import { morningAugentNote, patchAugentNote, readAugentNote } from './augent-notes.js';
import { handleAugentNoteRequest } from './augent-notes-delivery.js';

const { write } = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock('./delivery.js', () => ({ registerDeliveryAction: vi.fn() }));
vi.mock('./session-manager.js', () => ({ writeSessionMessage: write }));

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'augent-notes-'));
  file = path.join(dir, 'notes', 'AugentA.json');
  vi.stubEnv('NANOCLAW_AUGENT_NOTES_FILE', file);
  vi.stubEnv('NANOCLAW_AUGENT_NOTES_GROUP_ID', 'group-a');
  vi.stubEnv('NANOCLAW_AUGENT_NOTES_SESSION_ID', 'session-a');
  write.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { force: true, recursive: true });
});

const patch = (...body: string[]) => ({ patch: ['*** Begin Patch', ...body, '*** End Patch'].join('\n') });
const add = (...body: string[]) => patch('*** Add File: working-note.md', ...body.map((line) => '+' + line));
const update = (...body: string[]) => patch('*** Update File: working-note.md', ...body);

it('applies native-style line hunks with context, multiple edits and EOF append; host stamps the result', () => {
  expect(readAugentNote(file)).toEqual({ text: '', updatedAt: null });
  const extra = '细节'.repeat(3000);
  expect(patchAugentNote(file, add('## This week', 'deadline: Sunday', 'obsolete', extra), 20)).toEqual({
    status: 'ok',
    updatedAt: '1970-01-01T00:00:00.020Z',
  });
  const change = update(
    '@@ ## This week',
    '-deadline: Sunday',
    '+deadline: Saturday',
    '-obsolete',
    '@@',
    ' ' + extra,
    '+exercise: Tuesday',
    '*** End of File',
  );
  expect(patchAugentNote(file, change, 20)).toEqual({ status: 'ok', updatedAt: '1970-01-01T00:00:00.021Z' });
  expect(readAugentNote(file).text).toBe('## This week\ndeadline: Saturday\n' + extra + '\nexercise: Tuesday\n');
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(patchAugentNote(file, update('@@', '+another line'))).toMatchObject({ status: 'ok' });
  expect(readAugentNote(file).text.endsWith('another line\n')).toBe(true);
});

it('rejects stale or ambiguous hunks atomically and cannot access arbitrary files', () => {
  patchAugentNote(file, add('repeat', 'repeat', 'z', 'tail'));
  const current = readAugentNote(file);
  for (const change of [
    update('@@', '-repeat', '+changed'),
    update('@@', '-z', '+edited', '@@', '-missing', '+changed'),
    update('@@', ' z', '+not EOF', '*** End of File'),
    add('a second file'),
  ]) {
    expect(patchAugentNote(file, change)).toMatchObject({ status: 'conflict', note: current });
    expect(readAugentNote(file)).toEqual(current);
  }
  for (const change of [
    patch('*** Update File: ../working-note.md', '@@', '+bad'),
    patch('*** Delete File: working-note.md'),
    update('@@', '-z', '+edited', '*** Add File: second.md', '+data'),
    { ...add('extra field'), updatedAt: 'not accepted' },
  ]) {
    expect(patchAugentNote(file, change)).toMatchObject({ status: 'invalid' });
    expect(readAugentNote(file)).toEqual(current);
  }
});

it('can append to an unsaved note or remove its last line without passing a timestamp', () => {
  expect(patchAugentNote(file, update('@@', '+first'))).toMatchObject({ status: 'ok' });
  expect(readAugentNote(file).text).toBe('first\n');
  expect(patchAugentNote(file, update('@@', '-first'))).toMatchObject({ status: 'ok' });
  expect(readAugentNote(file).text).toBe('');
});

it('only reads the private note for an enabled, matching morning target', () => {
  expect(morningAugentNote('morning', 'group-a', 'session-a')).toBeUndefined();
  patchAugentNote(file, add('Sunday deadline'));
  const current = readAugentNote(file);
  expect(morningAugentNote('morning', 'group-a', 'session-a')).toEqual(current);
  expect(morningAugentNote('morning', 'group-a', 'session-b')).toBeUndefined();
  expect(morningAugentNote('morning', 'group-b', 'session-a')).toBeUndefined();
  expect(morningAugentNote('day', 'group-a', 'session-a')).toBeUndefined();
  expect(morningAugentNote('bedtime', 'group-a', 'session-a')).toBeUndefined();
  vi.stubEnv('NANOCLAW_AUGENT_NOTES_FILE', '');
  expect(morningAugentNote('morning', 'group-a', 'session-a')).toBeUndefined();
});

it('checks live mailbox identity and returns results without waking the runner', async () => {
  const requestId = 'note-277cf402-6aca-44c9-b671-956cb6987bf0';
  const session = { id: 'session-a', agent_group_id: 'group-a' } as Session;
  const request = { requestId, operation: 'patch', args: add('Saturday deadline') };
  await handleAugentNoteRequest(request, { ...session, id: 'session-b' });
  expect(readAugentNote(file).updatedAt).toBeNull();
  expect(JSON.parse(write.mock.lastCall![2].content).frame.ok).toBe(false);
  await handleAugentNoteRequest(request, session);
  expect(readAugentNote(file).text).toBe('Saturday deadline\n');
  await handleAugentNoteRequest({ requestId, operation: 'read' }, session);
  expect(write.mock.lastCall![2]).toMatchObject({ kind: 'system', trigger: false });
  expect(JSON.parse(write.mock.lastCall![2].content).frame).toEqual({ ok: true, data: readAugentNote(file) });
});
