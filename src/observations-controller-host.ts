import { registerDeliveryAction } from './delivery.js';
import { unguarded } from './guard/index.js';
import { runObservationsController } from './modules/observations/host.js';
import { writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

const requestIdPattern = /^obsctl-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export async function handleObservationsController(content: Record<string, unknown>, session: Session) {
  const { requestId, name, args } = content;
  if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) return;

  let data: unknown;
  try {
    // session is provided by Host's outbox reader, never by the inbound payload.
    // The controller verifies the active route, original DM and capability before accessing state.
    data = await runObservationsController(session, name, args);
  } catch {
    data = {
      error: 'unavailable',
      message: 'Host could not confirm this Observations request. Read settings before retrying an update.',
    };
  }

  await writeSessionMessage(session.agent_group_id, session.id, {
    id: 'cli-resp-' + requestId,
    kind: 'system',
    timestamp: new Date().toISOString(),
    trigger: false,
    content: JSON.stringify({ type: 'cli_response', requestId, frame: { data } }),
  });
}

registerDeliveryAction(
  'observations_controller_tool',
  handleObservationsController,
  unguarded('Exact enabled Observations original private session; bounded updates to its own routine rule only'),
);
