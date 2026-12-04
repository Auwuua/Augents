import { opportunityFromId } from '../../observations/event.js';
import type { Session } from '../../types.js';

interface ObservationOutbound {
  inReplyTo: string | null;
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
  kind: string;
}
export type ObservationDeliveryPolicy = (
  id: string,
  message: ObservationOutbound,
  payload: unknown,
  session: Session,
) => Promise<boolean>;
let policy: ObservationDeliveryPolicy | undefined;

export function setObservationDeliveryPolicy(value?: ObservationDeliveryPolicy) {
  policy = value;
}

export async function permitObservationDelivery(
  message: ObservationOutbound,
  payload: unknown,
  session: Session,
): Promise<boolean> {
  const id = opportunityFromId(message.inReplyTo);
  return !id || (policy ? policy(id, message, payload, session) : false);
}
