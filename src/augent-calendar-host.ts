import { augentCalendarEnabled } from './augent-calendar-policy.js';
import { queryAugentCalendar } from './augent-calendar.js';
import { registerDeliveryAction } from './delivery.js';
import { unguarded } from './guard/index.js';
import { observationRoute } from './modules/observations/config.js';
import { originalDM } from './modules/observations/host.js';
import { createEventKitCalendarReader } from './observations/eventkit-calendar.js';
import { writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

export async function handleAugentCalendar(content: Record<string, unknown>, session: Session) {
  const { requestId, name, args } = content;
  if (
    typeof requestId !== 'string' ||
    !/^cal-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)
  )
    return;
  let data: { status: string } = { status: 'unavailable' };
  try {
    if (process.platform === 'darwin' && augentCalendarEnabled(session.agent_group_id, session.id)) {
      const config = observationRoute(session.agent_group_id, session.id);
      if (
        config?.calendar &&
        session.id === config.target.sessionId &&
        session.agent_group_id === config.target.augentId &&
        (await originalDM(config.target, false))
      ) {
        const reader = createEventKitCalendarReader(config.calendar, undefined, { reuseSelection: true });
        data = await queryAugentCalendar(
          name,
          args,
          reader,
          config.readSettings().timezone,
          Date.now(),
          AbortSignal.timeout(23_000),
        );
      }
    }
  } catch {
    // Do not relay host paths, permissions, or raw calendar data.
  }
  const result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: 'cli-resp-' + requestId,
    kind: 'system',
    timestamp: new Date().toISOString(),
    trigger: false,
    content: JSON.stringify({ type: 'cli_response', requestId, frame: { result } }),
  });
}

registerDeliveryAction(
  'augent_calendar_tool',
  handleAugentCalendar,
  unguarded('Exact enabled original private session; authorized Apple Calendar read only'),
);
