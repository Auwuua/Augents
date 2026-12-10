import { afterEach, expect, test, vi } from 'vitest';
import type { Session } from './types.js';

const f = vi.hoisted(() => ({
  read: vi.fn(), write: vi.fn(), attest: vi.fn(), register: vi.fn(),
}));
vi.mock('./delivery.js', () => ({ registerDeliveryAction: f.register }));
vi.mock('./session-manager.js', () => ({ writeSessionMessage: f.write }));
vi.mock('./modules/observations/host.js', () => ({ originalDM: f.attest }));
vi.mock('./modules/observations/config.js', () => ({
  observationsConfig: () => ({
    target: { augentId: 'g', sessionId: 's' }, calendar: {},
    readSettings: () => ({ timezone: 'America/Los_Angeles' }),
  }),
}));
vi.mock('./observations/eventkit-calendar.js', () => ({ createEventKitCalendarReader: () => f.read }));
import { handleAugentCalendar } from './augent-calendar-host.js';

const session = { id: 's', agent_group_id: 'g' } as Session;
const request = { requestId: 'cal-00000000-0000-4000-8000-000000000001', name: 'calendar_list_events', args: { date: '2026-12-10' } };
const response = () => {
  const envelope = f.write.mock.lastCall![2];
  expect(envelope.trigger).toBe(false);
  return JSON.parse(JSON.parse(envelope.content).frame.result.content[0].text);
};
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

test('mailbox accepts the two read operations in the enabled original session only', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  f.attest.mockResolvedValue(true);
  f.read.mockResolvedValue({ status: 'available', events: [] });
  await handleAugentCalendar(request, session);
  expect(response()).toEqual({ status: 'unavailable' });
  vi.stubEnv('NANOCLAW_AUGENT_CALENDAR', '1');
  vi.stubEnv('NANOCLAW_AUGENT_CALENDAR_GROUP_ID', 'g');
  vi.stubEnv('NANOCLAW_AUGENT_CALENDAR_SESSION_ID', 's');
  await handleAugentCalendar(request, { ...session, id: 'other' });
  expect(response()).toEqual({ status: 'unavailable' });
  f.attest.mockResolvedValueOnce(false);
  await handleAugentCalendar(request, session);
  expect(response()).toEqual({ status: 'unavailable' });
  await handleAugentCalendar({ ...request, name: 'delete_event' }, session);
  expect(response()).toMatchObject({ status: 'invalid' });
  expect(f.read).not.toHaveBeenCalled();
  await handleAugentCalendar(request, session);
  expect(response()).toMatchObject({ status: 'available', events: [] });
  expect(f.read).toHaveBeenCalledTimes(1);
  await handleAugentCalendar({ ...request, name: 'calendar_search_events', args: { query: 'test', startDate: '2026-12-10', endDate: '2026-12-10' } }, session);
  expect(response()).toMatchObject({ status: 'available', events: [] });
  expect(f.read).toHaveBeenCalledTimes(2);
});
