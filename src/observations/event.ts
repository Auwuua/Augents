/** Private Assistant deployment: Host-originated observations share the DM thread. */
export const OBSERVATIONS_SOURCE = 'observations';
const prefix = 'augents-observation:';
const validOpportunity = /^(?:morning-\d{4}-\d{2}-\d{2}|(?:day|bedtime)-\d{13})$/;
const reasons = {
  morning: 'morning_sleep_interval_ended',
  day: 'activity_grace_elapsed',
  bedtime: 'bedtime_sleep_timer_missing',
} as const;

export type ObservationPhase = keyof typeof reasons;
export type ObservationActivityType = 'Focus-Study' | 'Focus-Work' | 'Focus-Other' | 'Exercise' | 'Sleep';

export function observationActivityType(category: string | undefined): ObservationActivityType | undefined {
  switch (category?.trim().toLowerCase()) {
    case 'study':
      return 'Focus-Study';
    case 'work':
      return 'Focus-Work';
    case 'other':
      return 'Focus-Other';
    case 'exercise':
      return 'Exercise';
    case 'sleep':
      return 'Sleep';
    default:
      return undefined;
  }
}
export interface ObservationEvent {
  opportunityId: string;
  phase: ObservationPhase;
  reason: string;
  source: string;
  observedAt: string;
  status: string;
  endedAt?: string;
  lastActivityType?: ObservationActivityType;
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
export function mayRemindDuringDay(status: string): boolean {
  return status === 'idle' || status === 'paused';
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
    (event.phase !== 'day' || mayRemindDuringDay(event.status))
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
      content.source === OBSERVATIONS_SOURCE &&
      content.event === 'contact' &&
      (content.reminderPrompt === undefined ||
        (typeof content.reminderPrompt === 'string' &&
          !!content.reminderPrompt.trim() &&
          content.reminderPrompt.length <= 2000)) &&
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
export type ObservationDecision = { action: 'send'; text: string } | { action: 'skip' };

export function parseObservationDecision(result: string, morning: boolean): ObservationDecision | undefined {
  try {
    const fenced = result.trim().match(/^```(?:json)?\s*([\s\S]+?)\s*```$/i);
    const value = JSON.parse(fenced?.[1] ?? result);
    if (value?.action === 'skip' && !morning) return { action: 'skip' };
    const text = typeof value?.text === 'string' ? observationText(value.text) : undefined;
    if (text && (value.action === 'send' || (morning && value.action === 'skip'))) return { action: 'send', text };
  } catch {
    return;
  }
}

const DEFAULT_POLICY =
  'Observations has found an eligible reminder. Use the original DM context to decide whether to send or skip.';

export function morningObservation(id: string) {
  return opportunityFromId(id)?.startsWith('morning-') === true;
}

export function observationContactPrompt(row: MailboxEvent): string | undefined {
  const contact = JSON.parse(row.content).contact;
  return contact === undefined ? undefined : JSON.stringify(contact);
}

export function observationInstructions(row: MailboxEvent, policy?: string) {
  const morning = morningObservation(row.id);
  const content = JSON.parse(row.content);
  const custom = content.reminderPrompt as string | undefined;
  const calendar = content.contact?.payload?.appleCalendar;
  const linkInstruction =
    calendar?.status === 'busy' || calendar?.status === 'noActiveEvent' || calendar?.status === 'notBusy'
      ? '\nShare a Calendar event information link only if the user explicitly asks for it.'
      : '';
  const instruction =
    custom ??
    (morning
      ? 'Observations has confirmed a saved sleep interval ended. Send one brief morning greeting asking how the user is doing.'
      : policy?.trim() || DEFAULT_POLICY);
  return (
    instruction +
    linkInstruction +
    '\nReturn only {"action":"send","text":"brief message"}' +
    (morning ? ' for this morning greeting.' : ' to send, or {"action":"skip"} to skip.')
  );
}
