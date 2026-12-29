import type { ObservationCheck } from './live-schedule.js';

export type ObservationStatusEntry =
  | ({ type: 'check'; role: string } & ObservationCheck)
  | { type: 'response'; at: string; role: string; outcome: 'posted' | 'skipped' };
export interface StatusLabels {
  phases?: Record<string, string>;
  states?: Record<string, string>;
  outcomes?: Record<string, string>;
  responses?: Record<string, string>;
}

const defaults: Required<StatusLabels> = {
  phases: { day: '日间', morning: '晨间', bedtime: '晚间', quiet: '静默' },
  states: { not_sampled: '按时间检查', running: '专注中', idle: '空闲', paused: '专注暂停', unknown: '未知' },
  outcomes: {
    wake_enqueued: '唤醒 {role}',
    duplicate_opportunity: '本轮已交接 {role}',
    wake_pending_host: '等待 Host 接收',
    wake_rejected_stale: '观测过期，跳过',
    wake_deferred_quota_reset: '额度不足，延后复查',
    wake_deferred_quota_unknown: '额度未知，延后复查',
    atl_running: '已有计时，跳过',
    atl_paused: '计时暂停，跳过',
    atl_current_unknown: '当前数据不可用，延后复查',
    atl_history_unknown: '历史数据不可用，延后复查',
    atl_history_uncertain: '历史时间不确定，继续观察',
    atl_history_empty: '缺少历史数据，继续观察',
    atl_authorization_paused: 'ATL 授权不可用',
    wake_admission_uncertain: '交接结果待确认',
    wake_rejected_window_ending: '窗口将结束，跳过',
    // Preserve the label for historical check rows. New scans do not emit this outcome.
    focus_under_threshold: '连续专注未满一小时，跳过',
    sleep_confirmed_quiet: '进入静默',
    sleep_running: '用户睡眠中，延后复查',
    sleep_paused: '睡眠计时已暂停，继续观察',
    no_night_sleep_end: '缺少晨间唤醒依据，继续观察',
  },
  responses: { posted: '消息已投递', skipped: '判断跳过本次发送' },
};

export function createStatusFormatter(timeZone: string) {
  const day = new Intl.DateTimeFormat('en-US', { timeZone, month: 'numeric', day: 'numeric' });
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true });
  const clock = (date: string) => time.format(Date.parse(date)).replace(/\s+/g, ' ');
  return (entry: ObservationStatusEntry, labels?: StatusLabels) => {
    const label = (category: keyof StatusLabels, code: string) => {
      const local = labels?.[category];
      if (local && Object.hasOwn(local, code) && typeof local[code] === 'string' && local[code].trim())
        return local[code];
      return Object.hasOwn(defaults[category], code) ? defaults[category][code] : '已记录';
    };
    const stamp = day.format(Date.parse(entry.at)) + ' ' + clock(entry.at);
    if (entry.type === 'response') return [stamp, entry.role, label('responses', entry.outcome)].join(' · ');
    return [
      stamp,
      label('phases', entry.phase),
      label('states', entry.status),
      label('outcomes', entry.outcome).replaceAll('{role}', entry.role),
      entry.nextAt ? '下次查询 ' + clock(entry.nextAt) : '暂无下次查询',
    ].join(' · ');
  };
}

export function slackWebhook(value: string) {
  let url: URL | undefined;
  try {
    url = new URL(value.trim());
  } catch {
    /* Do not expose the credential in a URL parse error. */
  }
  if (
    !url ||
    url.origin !== 'https://hooks.slack.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9_-]+$/.test(url.pathname)
  ) {
    throw new Error('Expected an approved Slack Incoming Webhook.');
  }
  return url;
}
