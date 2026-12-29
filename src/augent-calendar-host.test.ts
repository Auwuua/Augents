import { afterEach, expect, test, vi } from 'vitest';
import type { Session } from './types.js';

const f = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  attest: vi.fn(),
  register: vi.fn(),
  compiled: false,
  readerConfig: vi.fn(),
}));
vi.mock('./augent-route-policy.js', () => ({
  configuredAugentRoutes: () => (f.compiled ? [] : undefined),
  augentRoute: (group: string, session: string) =>
    group === 'friend' && session === 'friend-session' ? { features: { calendar: true } } : undefined,
}));
vi.mock('./delivery.js', () => ({ registerDeliveryAction: f.register }));
vi.mock('./session-manager.js', () => ({ writeSessionMessage: f.write }));
vi.mock('./modules/observations/host.js', () => ({ originalDM: f.attest }));
vi.mock('./modules/observations/config.js', () => ({
  observationRoute: (group: string, session: string) => ({
    target: { augentId: group, sessionId: session },
    calendar: { scope: group },
    readSettings: () => ({ timezone: 'America/Los_Angeles' }),
  }),
}));
vi.mock('./observations/eventkit-calendar.js', () => ({
  createEventKitCalendarReader: (config: unknown) => {
    f.readerConfig(config);
    return f.read;
  },
}));
import { handleAugentCalendar } from './augent-calendar-host.js';

const session = { id: 's', agent_group_id: 'g' } as Session;
const request = {
  requestId: 'cal-00000000-0000-4000-8000-000000000001',
  name: 'calendar_list_events',
  args: { date: '2026-12-10' },
};
const response = () => {
  const envelope = f.write.mock.lastCall![2];
  expect(envelope.trigger).toBe(false);
  return JSON.parse(JSON.parse(envelope.content).frame.result.content[0].text);
};
afterEach(() => {
  f.compiled = false;
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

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
  await handleAugentCalendar(
    {
      ...request,
      name: 'calendar_search_events',
      args: { query: 'test', startDate: '2026-12-10', endDate: '2026-12-10' },
    },
    session,
  );
  expect(response()).toMatchObject({ status: 'available', events: [] });
  expect(f.read).toHaveBeenCalledTimes(2);
});

test('compiled friend calendar grant reads only its configured route, not legacy caretaker', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  f.compiled = true;
  vi.stubEnv('NANOCLAW_AUGENT_CALENDAR', '1');
  vi.stubEnv('NANOCLAW_AUGENT_CALENDAR_GROUP_ID', 'g');
  vi.stubEnv('NANOCLAW_AUGENT_CALENDAR_SESSION_ID', 's');
  f.attest.mockResolvedValue(true);
  f.read.mockResolvedValue({ status: 'available', events: [] });
  await handleAugentCalendar(request, session);
  expect(response()).toEqual({ status: 'unavailable' });
  await handleAugentCalendar(request, { id: 's', agent_group_id: 'friend' } as Session);
  expect(response()).toEqual({ status: 'unavailable' });
  expect(f.readerConfig).not.toHaveBeenCalled();
  await handleAugentCalendar(request, { id: 'friend-session', agent_group_id: 'friend' } as Session);
  expect(response()).toMatchObject({ status: 'available' });
  expect(f.attest).toHaveBeenCalledWith({ augentId: 'friend', sessionId: 'friend-session' }, false);
  expect(f.readerConfig).toHaveBeenCalledExactlyOnceWith({ scope: 'friend' });
});
