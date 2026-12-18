import fs from 'node:fs';
import path from 'node:path';

import { slackTimestamp, slackTsPattern } from './history.js';

interface CheckpointData {
  activation: string;
  scannedThrough: string;
}

/** Only a completed scan can advance this file. Real-time ingress never writes it. */
export function openCheckpoint(file: string, now = Date.now()) {
  const save = (next: CheckpointData) => {
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  };
  let data: CheckpointData;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      !data ||
      !slackTsPattern.test(data.activation) ||
      !slackTsPattern.test(data.scannedThrough) ||
      data.scannedThrough < data.activation
    )
      throw new Error('Invalid Slack recovery checkpoint');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    data = { activation: slackTimestamp(now), scannedThrough: slackTimestamp(now) };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    save(data);
  }
  return {
    get activation() {
      return data.activation;
    },
    get scannedThrough() {
      return data.scannedThrough;
    },
    advance(through: string) {
      if (through <= data.scannedThrough) return;
      const next = { activation: data.activation, scannedThrough: through };
      save(next);
      data = next;
    },
  };
}
