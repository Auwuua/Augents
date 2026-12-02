import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { renderMemorySection } from './context.js';

describe('renderMemorySection', () => {
  it('advertises Host-managed state at cold start without creating legacy files', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-memory-context-'));
    try {
      expect(renderMemorySection(base)).toContain('ncl state list --kind memory');
      expect(renderMemorySection(base)).toContain('/workspace/work/');
      expect(fs.readdirSync(base)).toEqual([]);
    } finally {
      fs.rmSync(base, { recursive: true });
    }
  });

  it('keeps old files discoverable without injecting their bodies into instructions', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-memory-context-'));
    try {
      fs.mkdirSync(path.join(base, 'memory'));
      const index = path.join(base, 'memory', 'index.md');
      fs.writeFileSync(index, 'legacy reference text');
      const context = renderMemorySection(base);
      expect(context).toContain('/workspace/agent/memory/');
      expect(context).not.toContain('legacy reference text');
      expect(fs.readFileSync(index, 'utf-8')).toBe('legacy reference text');
    } finally {
      fs.rmSync(base, { recursive: true });
    }
  });
});
