const notePath = 'working-note.md';

interface Hunk {
  anchor?: string;
  before: string[];
  after: string[];
  eof: boolean;
}

type Patch = { add: string[] } | { hunks: Hunk[] };
type PatchResult = { status: 'ok'; text: string } | { status: 'invalid' | 'conflict'; message: string };

function lines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
}

function parse(input: string): Patch | undefined {
  const [begin, file, ...body] = lines(input.trim());
  if (begin !== '*** Begin Patch' || body.pop() !== '*** End Patch') return;
  if (file === '*** Add File: ' + notePath) {
    if (body.length && body.every((line) => line.startsWith('+'))) {
      return { add: body.map((line) => line.slice(1)) };
    }
    return;
  }
  if (file !== '*** Update File: ' + notePath) return;
  const hunks: Hunk[] = [];
  let hunk: Hunk | undefined;
  let changed = false;
  for (const line of body) {
    if (line === '@@' || line.startsWith('@@ ')) {
      if (hunk && !changed) return;
      hunk = { anchor: line.slice(3) || undefined, before: [], after: [], eof: false };
      hunks.push(hunk);
      changed = false;
    } else {
      if (!hunk || hunk.eof) return;
      if (line === '*** End of File') {
        hunk.eof = true;
      } else {
        const marker = line[0];
        if (marker !== ' ' && marker !== '-' && marker !== '+') return;
        if (marker !== '+') hunk.before.push(line.slice(1));
        if (marker !== '-') hunk.after.push(line.slice(1));
        if (marker !== ' ') changed = true;
      }
    }
  }
  if (hunk && changed) return { hunks };
}

function uniqueMatch(lines: string[], needle: string[], from: number, eof: boolean): number {
  const last = lines.length - needle.length;
  let found = -1;
  for (let index = eof ? Math.max(from, last) : from; index <= last; index++) {
    if (!needle.every((line, offset) => line === lines[index + offset])) continue;
    if (found !== -1) return -1;
    found = index;
  }
  return found;
}

/** Codex apply_patch syntax for a single virtual Markdown document. No filesystem paths are resolved. */
export function applyWorkingNotePatch(current: string, input: string): PatchResult {
  const patch = parse(input);
  if (!patch)
    return {
      status: 'invalid',
      message: 'Use a single Codex-style Add File or Update File patch for working-note.md.',
    };
  const doc = lines(current);
  const render = (body: string[]) => (body.length ? body.join('\n') + '\n' : '');
  if ('add' in patch) {
    if (doc.length) return { status: 'conflict', message: 'The note already exists. Use Update File instead.' };
    return { status: 'ok', text: render(patch.add) };
  }

  let cursor = 0;
  for (const hunk of patch.hunks) {
    if (hunk.anchor !== undefined) {
      const anchor = uniqueMatch(doc, [hunk.anchor], cursor, false);
      if (anchor === -1) {
        return {
          status: 'conflict',
          message: 'The hunk anchor did not match one exact line. Read the note and retry.',
        };
      }
      cursor = anchor + 1;
    }
    // As in apply_patch, a hunk with only added lines appends at the end.
    const at = hunk.before.length ? uniqueMatch(doc, hunk.before, cursor, hunk.eof) : doc.length;
    if (at < 0) {
      return { status: 'conflict', message: 'The hunk did not match one exact block. Read the note and retry.' };
    }
    // Avoid spreading document-sized arrays into function arguments.
    const rest = doc.slice(at + hunk.before.length);
    doc.length = at;
    for (const line of hunk.after) doc.push(line);
    cursor = doc.length;
    for (const line of rest) doc.push(line);
  }
  return { status: 'ok', text: render(doc) };
}
