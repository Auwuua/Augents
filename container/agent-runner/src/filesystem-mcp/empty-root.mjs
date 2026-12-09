// Keep Filesystem MCP available without exposing any workspace paths.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'augents-filesystem-empty-'));
const child = spawn(process.execPath, [...process.argv.slice(2), root], { stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal));
}
child.on('error', () => { process.exitCode = 1; });
child.on('close', (code) => {
  fs.rmdirSync(root);
  process.exitCode = code ?? 1;
});
