// Symbol-screen chart: explicit candle INTERVAL (the candle size) + newest-window
// bar count (matching /api/bars's limit contract). Pannable/zoomable beyond the default view.
export const INTERVALS = [
  { key: '1m', timeframe: '1Min', limit: 300 },
  { key: '5m', timeframe: '5Min', limit: 300 },
  { key: '15m', timeframe: '15Min', limit: 300 },
  { key: '30m', timeframe: '30Min', limit: 300 },
  { key: '1h', timeframe: '1Hour', limit: 300 },
  { key: '4h', timeframe: '4Hour', limit: 300 },
  { key: '1D', timeframe: '1Day', limit: 300 },
  { key: '1W', timeframe: '1Week', limit: 300 },
] as const;

export type IntervalKey = (typeof INTERVALS)[number]['key'];

export function intervalFor(key: IntervalKey) {
  return INTERVALS.find((i) => i.key === key) ?? INTERVALS[6]; // default 1D
}
