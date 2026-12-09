import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { syncAugentFiles } from './augent-synced-files.js';

it('exports explicitly mapped notes, updates atomically, and removes revoked and unavailable copies', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'synced-files-')));
  try {
    const manifest = path.join(root, 'settings');
    const output = path.join(root, 'output');
    const source = path.join(root, 'private-phone-note.md');
    const map = path.join(manifest, 'plan', 'check-in.source');
    const dest = path.join(output, 'plan', 'check-in.md');
    fs.mkdirSync(path.dirname(map), { recursive: true });
    fs.writeFileSync(source, 'One');
    fs.writeFileSync(map, source + '\n');
    fs.symlinkSync(map, path.join(manifest, 'not-authorized.source'));
    expect(syncAugentFiles(manifest, output)).toEqual({ unavailable: 0 });
    expect(fs.readFileSync(dest, 'utf8')).toBe('One');
    expect(fs.readdirSync(output)).toEqual(['plan']);
    const inode = fs.statSync(output).ino;
    fs.writeFileSync(source, 'Two');
    syncAugentFiles(manifest, output);
    expect(fs.readFileSync(dest, 'utf8')).toBe('Two');
    expect(fs.statSync(output).ino).toBe(inode);
    fs.unlinkSync(source);
    expect(syncAugentFiles(manifest, output)).toEqual({ unavailable: 1 });
    expect(fs.existsSync(dest)).toBe(false);
    fs.writeFileSync(source, 'Three');
    syncAugentFiles(manifest, output);
    fs.unlinkSync(map);
    syncAugentFiles(manifest, output);
    expect(fs.readdirSync(output)).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
