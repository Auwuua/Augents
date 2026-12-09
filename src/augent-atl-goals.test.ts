import { expect, it, vi } from 'vitest';
import { getAtlGoalProgress, goalPeriod, weekDates } from './augent-atl-goals.js';

const timezone = 'America/Los_Angeles';
const at = (value: string) => Date.parse(value);
const definition = {
  name: 'Focus', duration: 144000, archived: false, goalType: 'TARGET',
  goalDurationType: 'DURATION_PER_WEEK', activityTypeIds: ['study', 'work'], tags: [], weekdays: null,
};
it('defaults to this week and rejects an unsupported range', () => {
  expect(goalPeriod({})).toBe('this_week');
  expect(goalPeriod({ period: 'last_week' })).toBe('last_week');
  expect(() => goalPeriod({ period: 'today' })).toThrow();
  expect(() => goalPeriod({ from: '2026-12-01' })).toThrow();
});
it('uses the local Monday across a daylight-saving transition', () => {
  expect(weekDates('this_week', timezone, at('2026-03-09T06:59:00Z')))
    .toEqual({ from: '2026-03-02', to: '2026-03-08', timezone });
  expect(weekDates('this_week', timezone, at('2026-03-09T07:00:00Z')))
    .toEqual({ from: '2026-03-09', to: '2026-03-15', timezone });
  expect(weekDates('last_week', timezone, at('2026-01-05T08:00:00Z')))
    .toEqual({ from: '2025-12-29', to: '2026-01-04', timezone });
});
it('uses current definitions, the correct filters and an explicit zero', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([definition, { ...definition, name: 'Old', archived: true },
      { ...definition, name: 'Run', activityTypeIds: ['exercise'], tags: ['outdoors'], duration: 9000 }]))
    .mockResolvedValueOnce(Response.json({ total: { info: { total: 150000 } } }))
    .mockResolvedValueOnce(Response.json({ total: { info: { total: 0 } } }));
  const data = await getAtlGoalProgress('last_week', timezone, 'fixture', {
    now: at('2026-12-09T03:00:00Z'), fetch: fetcher,
  });
  expect(data).toEqual({
    period: 'last_week', from: '2026-11-30', to: '2026-12-06', timezone,
    goalBasis: 'current_goal_definitions',
    goals: [
      { name: 'Focus', targetSeconds: 144000, completedSeconds: 150000, remainingSeconds: 0 },
      { name: 'Run', targetSeconds: 9000, completedSeconds: 0, remainingSeconds: 9000 },
    ],
  });
  expect(fetcher.mock.calls[0]?.[1]?.method).toBe('GET');
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://app.atimelogger.pro/api/goals');
  expect(JSON.parse(fetcher.mock.calls[2]?.[1]?.body as string)).toEqual({
    from: '2026-11-30', to: '2026-12-06', timezone, types: ['exercise'], tags: ['outdoors'], groupBy: 'WEEK',
  });
});
it('does not turn failed statistics or unsupported goal filters into zeros', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([definition, { ...definition, name: 'Weekend', weekdays: ['SUNDAY'] }]))
    .mockResolvedValueOnce(Response.json({ total: {} }));
  const data = await getAtlGoalProgress('this_week', timezone, 'fixture', { fetch: fetcher });
  expect(data.goals).toEqual([
    { name: 'Focus', unavailable: 'statistics_unavailable' },
    { name: 'Weekend', unavailable: 'unsupported_filters' },
  ]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
