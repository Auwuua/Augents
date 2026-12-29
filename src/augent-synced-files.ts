import { augentRoute, configuredAugentRoutes } from './augent-route-policy.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function augentFilesEnabled(kind: 'WORKSPACE' | 'SYNC_FILES', group: string, session?: string): boolean {
  if (configuredAugentRoutes() !== undefined)
    return augentRoute(group, session)?.features[kind === 'WORKSPACE' ? 'workspace' : 'sync_files'] === true;
  return process.env['NANOCLAW_AUGENT_' + kind] === '1' &&
    group === process.env.NANOCLAW_AUGENT_FILES_GROUP_ID &&
    (session === undefined || session === process.env.NANOCLAW_AUGENT_FILES_SESSION_ID);
}

/** The operator-owned manifest contains absolute paths, one per .source file. */
function readRegular(file: string): Buffer {
  const full = path.resolve(file);
  const canonical = fs.realpathSync(full);
  if (canonical !== full) throw new Error('Refusing a linked path');
  const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Expected a regular file');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Sync into a dedicated, operator-owned export root. Do not replace the root inode. */
export function augentSyncPaths(group: string, session: string) {
  if (!augentFilesEnabled('SYNC_FILES', group, session)) return;
  if (configuredAugentRoutes() !== undefined) {
    const paths = augentRoute(group, session)?.paths;
    return paths && {manifest: paths.manifest, output: paths.output};
  }
  return {manifest: process.env.NANOCLAW_AUGENT_FILES_MANIFEST, output: process.env.NANOCLAW_AUGENT_FILES_OUTPUT};
}

export function syncAugentFiles(manifest: string, published: string): { unavailable: number } {
  const files = new Map<string, Buffer>();
  let unavailable = 0;
  function collect(dir: string, relative: string): void {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { unavailable++; return; }
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      const rel = path.join(relative, entry.name);
      if (entry.isDirectory()) collect(child, rel);
      else if (entry.isFile() && entry.name.endsWith('.source')) {
        try {
          const source = readRegular(child).toString('utf8').replace(/\r?\n$/, '');
          if (!path.isAbsolute(source) || /[\r\n\0]/.test(source) || path.extname(source).toLowerCase() !== '.md') {
            throw new Error('Expected one absolute Markdown path');
          }
          files.set(rel.slice(0, -'.source'.length) + '.md', readRegular(source));
        } catch { unavailable++; }
      }
    }
  }
  try {
    if (fs.lstatSync(manifest).isDirectory()) collect(manifest, '');
    else unavailable++;
  } catch { unavailable++; }
  fs.mkdirSync(published, { recursive: true });
  if (!fs.lstatSync(published).isDirectory()) throw new Error('Invalid export directory');
  fs.chmodSync(published, 0o755);
  function prune(dir: string, relative: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const rel = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        prune(file, rel);
        if (fs.readdirSync(file).length === 0) fs.rmdirSync(file);
      } else if (!entry.isFile() || !files.has(rel)) fs.unlinkSync(file);
    }
  }
  prune(published, '');
  for (const [rel, bytes] of files) {
    const file = path.join(published, rel);
    for (let dir = path.dirname(file); dir !== published; dir = path.dirname(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.chmodSync(dir, 0o755);
    }
    if (fs.existsSync(file) && fs.readFileSync(file).equals(bytes)) continue;
    const temporary = path.join(path.dirname(file), '.sync-' + randomUUID());
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      fs.chmodSync(temporary, 0o644);
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  return { unavailable };
}
