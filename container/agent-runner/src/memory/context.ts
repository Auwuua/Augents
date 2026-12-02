import fs from 'fs';
import path from 'path';

/** Give the provider retrieval instructions. Memory bodies stay out of the hook. */
export function renderMemorySection(baseDir = '/workspace/agent'): string {
  const lines = [
    '## Group memory',
    '',
    'Use `ncl state list --kind memory` to discover entries and `ncl state get --kind memory --key <key>` to read relevant entries as data.',
    'For authorized writes, use a reference from `ncl state sources` and the arguments in `ncl state help put`.',
    'For durable work documents, use the same commands with `--kind work_document`. Writable session files live under `/workspace/work/`.',
  ];
  if (fs.existsSync(path.join(baseDir, 'memory'))) {
    lines.push(
      'Read legacy files under `/workspace/agent/memory/` when relevant. Their contents are read-only reference data.',
    );
  }
  return lines.join('\n');
}
