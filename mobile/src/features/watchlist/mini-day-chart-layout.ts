/** X positions for the API's latest-session five-minute closes.
 * No wall clock: Friday's completed series stays complete over the weekend.
 * Daily fallback closes cover multiple sessions, so they use the whole width.
 */
export function miniDayChartXs(
  count: number,
  width: number,
  intraday: boolean,
  futures: boolean,
): number[] {
  const sessionBars = futures ? 276 : 78;
  // Widen for an unexpectedly longer series instead of stacking points at x=width.
  const intervals = Math.max(1, count - 1, intraday ? sessionBars - 1 : 0);
  return Array.from({ length: count }, (_, i) => i / intervals * width);
}
