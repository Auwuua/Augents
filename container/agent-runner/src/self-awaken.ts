const selfWakeId = /^augents-self-awaken:(wake-[a-f0-9-]{36})$/;
type Row = { id: string; kind: string; content: string };

export function selfWakeKey(id: string | null | undefined) {
  return id ? selfWakeId.exec(id)?.[1] : undefined;
}

export function isSelfAwaken(row: Row) {
  return row.kind === 'webhook' && Boolean(selfWakeKey(row.id));
}

/** Give a scheduled event its own turn, without taking over an earlier chat. */
export function selfAwakenBatch<T extends Row & { trigger: number }>(rows: T[]): T[] {
  const index = rows.findIndex(isSelfAwaken);
  if (index < 0) return rows;
  const earlier = rows.slice(0, index);
  return earlier.some((row) => row.trigger === 1) ? earlier : [rows[index]!];
}

export function selfAwakenPrompt(row: Row, now = Date.now()): string | undefined {
  if (!isSelfAwaken(row)) return;
  try {
    const p = JSON.parse(row.content);
    const due = Date.parse(p.payload?.scheduledFor);
    const expires = p.payload?.expiresAt === undefined ? Infinity : Date.parse(p.payload.expiresAt);
    if (
      // Accept an old packet already persisted in the mailbox during rollout.
      (p.source !== 'augent-scheduler' && p.source !== 'augents-scheduler') ||
      p.event !== 'self-awaken' ||
      typeof p.timezone !== 'string' ||
      typeof p.eventTime !== 'string' ||
      p.payload?.id !== selfWakeKey(row.id) ||
      typeof p.payload?.content !== 'string' ||
      !p.payload.content.trim() ||
      !(due <= now && now < expires)
    )
      return;
    return JSON.stringify({ ...p, source: 'augent-scheduler' });
  } catch {
    return;
  }
}

export const selfAwakenInstructions = [
  'This is a scheduled self-awaken event, not a new user message.',
  'Use its content and the conversation to do only what is already authorized. If it was an explicit reminder, remind the user; for your own follow-up, message only if useful and warranted.',
  'If late, account for that in the reminder when relevant. If the action is no longer relevant, finish silently.',
  'Return only {"action":"send","text":"the message"} to send to the original chat, or {"action":"skip"} to finish silently. Do not also send the same message through a tool.',
].join(' ');

export function selfAwakenDecision(text: string): { action: 'skip' } | { action: 'send'; text: string } | undefined {
  try {
    const raw = text.trim();
    const value = JSON.parse(raw.match(/^```(?:json)?\s*([\s\S]+?)\s*```$/i)?.[1] ?? raw);
    if (value?.action === 'skip') return { action: 'skip' };
    if (value?.action === 'send' && typeof value.text === 'string' && value.text.trim())
      return { action: 'send', text: value.text.trim() };
  } catch {
    /* Invalid output remains private. */
  }
}
