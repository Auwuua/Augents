/** Private Assistant deployment: Host-originated observations share the DM thread. */
const prefix = 'augents-observation:';
const validOpportunity = /^(?:morning-\d{4}-\d{2}-\d{2}|(?:day|bedtime)-\d{13})$/;
const reasons = {
  morning: 'morning_sleep_interval_ended',
  day: 'activity_grace_elapsed',
  bedtime: 'bedtime_sleep_timer_missing',
} as const;

export type ObservationPhase = keyof typeof reasons;
export interface ObservationEvent {
  opportunityId: string;
  phase: ObservationPhase;
  reason: string;
  source: string;
  observedAt: string;
  status: string;
  endedAt?: string;
  expiresAt: string;
}
export function observationId(opportunity: string): string {
  if (!validOpportunity.test(opportunity)) throw new Error('Invalid observation opportunity');
  return prefix + opportunity;
}
export function opportunityFromId(id: string | null | undefined): string | undefined {
  if (!id?.startsWith(prefix)) return;
  const opportunity = id.slice(prefix.length);
  return validOpportunity.test(opportunity) ? opportunity : undefined;
}
export function validObservation(event: ObservationEvent): boolean {
  if (
    !event ||
    !validOpportunity.test(event.opportunityId) ||
    !Object.hasOwn(reasons, event.phase) ||
    !event.opportunityId.startsWith(event.phase + '-') ||
    reasons[event.phase] !== event.reason ||
    event.source !== 'atimelogger-cloud' ||
    !['idle', 'running', 'paused'].includes(event.status)
  )
    return false;
  const observed = Date.parse(event.observedAt);
  const expires = Date.parse(event.expiresAt);
  const ended = event.endedAt ? Date.parse(event.endedAt) : undefined;
  return (
    expires > observed &&
    expires <= observed + 180_000 &&
    (event.phase === 'bedtime' ? ended === undefined : ended !== undefined && ended < expires) &&
    (event.phase !== 'day' || event.status === 'idle')
  );
}

type MailboxEvent = { id: string; kind: string; content: string; trigger: number };
export function isObservation(row: MailboxEvent): boolean {
  return row.kind === 'webhook' && !!opportunityFromId(row.id);
}
export function observationBatch<T extends MailboxEvent>(rows: T[]): T[] {
  const index = rows.findIndex(isObservation);
  if (index < 0) return rows;
  const preceding = rows.slice(0, index);
  return preceding.some((row) => row.trigger === 1) ? preceding : [rows[index]!];
}
export function usableObservation(row: MailboxEvent, now = Date.now()): boolean {
  try {
    const content = JSON.parse(row.content);
    const event: ObservationEvent = content.payload;
    return (
      content.source === 'augents-observations' &&
      content.event === 'contact' &&
      validObservation(event) &&
      row.id === observationId(event.opportunityId) &&
      Date.parse(event.observedAt) <= now &&
      (!event.endedAt || Date.parse(event.endedAt) <= now) &&
      now < Date.parse(event.expiresAt)
    );
  } catch {
    return false;
  }
}
export function observationText(result: string): string | undefined {
  const text = result.trim();
  return text && text.length <= 300 && !/(?:[<>]|https?:\/\/)/i.test(text) ? text : undefined;
}
export type ObservationDecision =
  { action: 'send'; text: string } | { action: 'skip'; text: string; instructionId: number; skipUntil?: string };

export function parseObservationDecision(result: string): ObservationDecision | undefined {
  try {
    const fenced = result.trim().match(/^```(?:json)?\s*([\s\S]+?)\s*```$/i);
    const value = JSON.parse(fenced?.[1] ?? result);
    const text = typeof value?.text === 'string' ? observationText(value.text) : undefined;
    if (!text) return;
    if (value.action === 'send') return { action: 'send', text };
    const instructionId = Number(value.instructionId);
    if (value.action !== 'skip' || !Number.isSafeInteger(instructionId) || instructionId < 1) return;
    const skipUntil = value.skipUntil;
    if (
      skipUntil !== undefined &&
      (typeof skipUntil !== 'string' ||
        !/(?:Z|[+-]\d{2}:\d{2})$/.test(skipUntil) ||
        !Number.isFinite(Date.parse(skipUntil)))
    )
      return;
    return { action: 'skip', text, instructionId, ...(skipUntil && { skipUntil }) };
  } catch {
    return;
  }
}

const DEFAULT_POLICY =
  'Observations has found an eligible reminder. By default, briefly check on the user and encourage focus. ' +
  'Skip only when their earlier message explicitly asked to skip this occasion or the current time.';

export function observationInstructions(policy?: string) {
  return (
    (policy?.trim() || DEFAULT_POLICY) +
    '\n' +
    'Apply this only to the current trusted Host webhook with source "augents-observations" and event "contact". ' +
    'Return only JSON, using no tools or recipient markup. To send, return {"action":"send","text":"brief message"}.' +
    'To skip, return {"action":"skip","instructionId":123,"text":"message if the request already expired"}.' +
    'instructionId must be the numeric id of the earlier user <message> explicitly asking to skip. ' +
    'A one-time instruction can be used once. Include skipUntil as an ISO timestamp with a timezone only if the user explicitly set an end time that applies to this observation. ' +
    'Never infer distraction, treat a timer end as the exact wake-up time, or expose the raw record. ' +
    'Only act on a contact event in the current input. Earlier events are context. When asked later, distinguish the observation time and saved activity end from newer evidence.'
  );
}
