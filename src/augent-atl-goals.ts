const origin = 'https://app.atimelogger.pro';
const DAY = 86_400_000;

export function goalPeriod(args: object): 'this_week' | 'last_week' {
  const period = (args as { period?: unknown }).period;
  if (Object.keys(args).some(key => key !== 'period') ||
      (period !== undefined && period !== 'this_week' && period !== 'last_week')) {
    throw new RangeError('period must be this_week or last_week.');
  }
  return period ?? 'this_week';
}

export function weekDates(period: ReturnType<typeof goalPeriod>, timezone: string, now: number) {
  // Use local calendar day first; add days to the date, not to the instant, for DST.
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(now).map(x => [x.type, x.value]));
  const localDay = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  const daysSinceMonday = (new Date(localDay).getUTCDay() + 6) % 7;
  const monday = localDay - (daysSinceMonday + (period === 'last_week' ? 7 : 0)) * DAY;
  const date = (offset: number) => new Date(monday + offset * DAY).toISOString().slice(0, 10);
  return { from: date(0), to: date(6), timezone };
}

function ids(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some(x => typeof x !== 'string' || !x.trim())) return;
  return [...new Set(value)] as string[];
}

type GoalResult =
  | { name: string; targetSeconds: number; completedSeconds: number; remainingSeconds: number }
  | { name: string; unavailable: 'unsupported_filters' | 'statistics_unavailable' | 'invalid_target' };

export async function getAtlGoalProgress(
  period: ReturnType<typeof goalPeriod>, timezone: string, token: string,
  options: { now?: number; fetch?: typeof fetch } = {},
) {
  const range = weekDates(period, timezone, options.now ?? Date.now());
  const fetcher = options.fetch ?? fetch;
  const signal = AbortSignal.timeout(10_000);
  async function request(endpoint: '/api/goals' | '/api/statistics', payload?: object): Promise<unknown> {
    const response = await fetcher(origin + endpoint, {
      method: payload ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, ...(payload && { 'Content-Type': 'application/json' }) },
      signal, redirect: 'error',
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!response.ok) throw new Error('ATL data unavailable');
    return response.json();
  }
  const definitions = await request('/api/goals');
  if (!Array.isArray(definitions)) throw new Error('Invalid ATL goal response');
  const goals: GoalResult[] = [];
  const definitionsByFilter = new Map<string, number>();
  for (const definition of definitions) {
    if (!definition || definition.archived !== false || definition.goalType !== 'TARGET' ||
        definition.goalDurationType !== 'DURATION_PER_WEEK' ||
        typeof definition.name !== 'string' || !definition.name.trim()) continue;
    const name = definition.name;
    const targetSeconds = definition.duration;
    if (!Number.isSafeInteger(targetSeconds) || targetSeconds <= 0) {
      goals.push({ name, unavailable: 'invalid_target' });
      continue;
    }
    const types = ids(definition.activityTypeIds);
    const tags = definition.tags == null ? [] : ids(definition.tags);
    if (!types || !tags || (!types.length && !tags.length) || definition.weekdays != null) {
      goals.push({ name, unavailable: 'unsupported_filters' });
      continue;
    }
    // Keep to inclusive calendar dates, matching the upstream statistics API.
    const filters = { ...(types.length && { types: types.sort() }), ...(tags.length && { tags: tags.sort() }) };
    const key = JSON.stringify(filters);
    try {
      let completedSeconds = definitionsByFilter.get(key);
      if (completedSeconds === undefined) {
        const stat = await request('/api/statistics', { ...range, ...filters, groupBy: 'WEEK' }) as
          { total?: { info?: { total?: unknown } } } | null;
        const total = stat?.total?.info?.total;
        if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) throw new Error('Invalid ATL statistics');
        completedSeconds = total;
        definitionsByFilter.set(key, total);
      }
      goals.push({ name, targetSeconds, completedSeconds, remainingSeconds: Math.max(0, targetSeconds - completedSeconds) });
    } catch {
      goals.push({ name, unavailable: 'statistics_unavailable' });
    }
  }
  return { period, ...range, goalBasis: 'current_goal_definitions', goals };
}
