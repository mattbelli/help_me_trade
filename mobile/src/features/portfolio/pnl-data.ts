import type { DailyPnl, PortfolioRange } from '../../api/types';

/** The web calendar's exact precedence; zero is a value, not a fallback. */
export function dailyPnlAmount(day: DailyPnl): number {
  return Number(day.realized_avg ?? day.realized ?? day.net_amount);
}

export function isCashFlow(day: DailyPnl): boolean {
  return day.realized_avg == null && day.realized == null;
}

export function etDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  return ['year', 'month', 'day'].map((key) => parts.find((p) => p.type === key)!.value).join('-');
}

export function rangeStart(range: PortfolioRange, today: string): string | undefined {
  if (range === 'ALL') return undefined;
  const day = new Date(`${today}T12:00:00Z`);
  const days = { '1D': 1, '3D': 3, '1W': 7, '1M': 30, '1Y': 365 }[range];
  day.setUTCDate(day.getUTCDate() - days + 1);
  return day.toISOString().slice(0, 10);
}

export function monthBounds(month: string): { from: string; to: string } {
  const [year, m] = month.split('-').map(Number);
  return { from: `${month}-01`, to: new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10) };
}

export function moveMonth(month: string, delta: number): string {
  const [year, m] = month.split('-').map(Number);
  return new Date(Date.UTC(year, m - 1 + delta, 1)).toISOString().slice(0, 7);
}
