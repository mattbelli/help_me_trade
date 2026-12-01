import type { PortfolioHistoryPoint } from '../../api/types';

/** Daily dates stay calendar dates; never invent a 16:00 EDT observation. */
export function mapSchwabEquityPoints(
  points: { date: string; equity: number }[],
): PortfolioHistoryPoint[] {
  if (points.length === 0) return [];
  const start = points[0].equity;
  return points.map((p) => {
    const pl = p.equity - start;
    return {
      timestamp: Date.parse(`${p.date}T12:00:00Z`) / 1000,
      equity: p.equity,
      profit_loss: pl,
      profit_loss_pct: start ? (pl / start) * 100 : 0,
    };
  });
}
