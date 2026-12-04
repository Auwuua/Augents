import { MINUTE } from './live-schedule.js';

export interface CodexQuotaWindow {
  usedPercent: number;
  resetsAt: number;
}
export type QuotaDecision =
  | { status: 'available' }
  | { status: 'unknown'; retryAt: number }
  | { status: 'low'; retryAt: number; resetsAt: number };

export function codexQuotaDecision(window: CodexQuotaWindow | undefined, at = Date.now(), minimum = 2): QuotaDecision {
  if (
    !window ||
    !Number.isFinite(window.usedPercent) ||
    window.usedPercent < 0 ||
    window.usedPercent > 100 ||
    !Number.isFinite(window.resetsAt) ||
    window.resetsAt <= at ||
    window.resetsAt > at + 5 * 60 * MINUTE
  ) {
    return { status: 'unknown', retryAt: at + MINUTE };
  }
  return window.usedPercent > 100 - minimum
    ? { status: 'low', retryAt: window.resetsAt + MINUTE, resetsAt: window.resetsAt }
    : { status: 'available' };
}

export function quotaNotice(resetsAt: number, timeZone: string) {
  const stamp = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(resetsAt);
  return '限额已用尽，预计' + stamp + '恢复';
}
