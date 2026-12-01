/**
 * Live data contract (CHART_ENGINE.md → Live data contract, rewritten for
 * card #325): the chart never invents candles. Bars arrive from ONE authority
 * — the backend's minute-bar builder (SIP prints bucketed by their own
 * timestamps, Alpaca `bars`/`updatedBars` replacing ours minute-for-minute)
 * — as `bar` frames, and the client's whole job is TradingView's rule:
 * same time → replace, newer → append, older → leave history alone.
 *
 * Nothing here consults the wall clock, a bare price, a staleness gate or a
 * plausibility band. Those lived in the browser from 07-11 to 08-17 and each
 * one was a bandaid over the vendor tail trailing real time.
 */

import type { EngineBar } from "./types";

/** A `bar` frame (or the `bar` field on a quote frame) from /ws/market. */
export type BarFrame = {
  symbol: string;
  timeframe: "1Min" | "1Day";
  /** Epoch ms, bucket start (minute, or the vendor's 04:00Z daily stamp). */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** True once the vendor's own bar for this bucket replaced the built one. */
  final: boolean;
  session: "pre" | "regular" | "post" | "overnight";
};

export type ApplyResult =
  | { kind: "ignored" }
  | { kind: "stale" }
  | { kind: "replaced"; index: number }
  | { kind: "appended"; index: number; skipped: number };

/**
 * Caller-owned memory for coarse-bucket roll-up. `base` is the bar's
 * volume when frames first touched this bucket (the vendor's figure, which may
 * already include the minute/day in progress at that moment); per frame time
 * we keep the first and latest volume seen. Also tracks whether the forming
 * coarse bucket's open came from its true start minute (`frame.time === bucket`)
 * and the latest constituent frame timestamp so late older frames widen
 * high/low without rewinding close backward. Reset to null whenever a fetched
 * payload replaces the bars — the new base then includes everything summed so
 * far, and summing on top would double count.
 */
export type VolumeMemory = {
  bucket: number;
  base: number;
  seen: Map<number, { first: number; latest: number }>;
  openFromStart?: boolean;
  liveAppended?: boolean;
  startFinalized?: boolean;
  earliestFrameTime?: number;
  latestFrameTime?: number;
};
export type VolumeMemoryRef = { current: VolumeMemory | null };

const MINUTE_MS = 60_000;

/**
 * Reconcile a freshly fetched WINDOW (the newest N bars, or a periodic
 * refresh of them) with the local series. The vendor's bars replace ours over
 * the span they cover; ours survive on both sides — history the browser
 * backfilled before the window, and the hub-built tail past it. Same-provider
 * ascending times on both sides, so this can neither duplicate a timestamp nor
 * reorder the series. An empty refresh keeps what we have (an upstream hiccup
 * must not wipe a chart); a symbol/timeframe switch never merges at all.
 */
export function mergeFetchedBars(
  fetched: EngineBar[],
  local: readonly EngineBar[],
): EngineBar[] {
  if (fetched.length === 0) return local.length ? [...local] : fetched;
  const first = fetched[0].time;
  const last = fetched[fetched.length - 1].time;
  const older = local.filter((b) => b.time < first);
  const newer = local.filter((b) => b.time > last);
  if (older.length === 0 && newer.length === 0) return fetched;
  return [...older, ...fetched, ...newer];
}

/**
 * Prepend an older page (bars strictly before our oldest) to the series.
 * Returns the new array and how many bars were added — the engine shifts the
 * view by that many so what's on screen stays put.
 */
export function prependFetchedBars(
  page: EngineBar[],
  local: readonly EngineBar[],
): { bars: EngineBar[]; added: number } {
  if (local.length === 0) return { bars: page, added: page.length };
  const cutoff = local[0].time;
  const older = page.filter((b) => b.time < cutoff);
  if (older.length === 0) return { bars: [...local], added: 0 };
  return { bars: [...older, ...local], added: older.length };
}

/**
 * Fold one bar frame into the series in place. Returns what happened so the
 * caller can repaint (and, on a skipped bucket, kick a refetch for the hole).
 *
 * - `frame.timeframe` picks the series' family: 1Min frames drive every
 *   intraday chart (rolled up into the chart's bucket by UTC floor — the
 *   vendor's own alignment); 1Day frames drive 1Day/1Week/1Month. A 1Min frame
 *   also widens (never opens) the last bar of a daily+ chart, which is the only
 *   thing moving a Schwab-fed daily candle — that lane sends no 1Day frame.
 * - Inside the last bucket: exact-interval charts (1Min ← 1Min, 1Day ← 1Day)
 *   REPLACE the bar — the frame is the authority. Coarser charts widen
 *   high/low, take the close, and grow volume by what the frames add on top
 *   of the vendor's figure (`memory`; see `rollupVolume`).
 * - Past the last bucket: append ONE bar in the bucket containing the frame,
 *   opening at the frame's open — a real print, never a guessed continuation.
 *   Buckets in between stay absent (`skipped > 0`) for the refetch to fill.
 * - Before the last bucket: replace an exact-time match on exact-interval
 *   charts (an `updatedBars` correction); otherwise ignore — history is the
 *   vendor's.
 */
export function applyBarFrame(
  bars: EngineBar[],
  frame: BarFrame,
  opts: {
    intraday: boolean;
    intervalMs: number;
    showExt: boolean;
    memory: VolumeMemoryRef;
  },
): ApplyResult {
  if (bars.length === 0) return { kind: "ignored" };
  if (!Number.isFinite(frame.close) || frame.close <= 0) {
    return { kind: "ignored" };
  }
  const isMinute = frame.timeframe === "1Min";
  // A 1Day frame carries nothing an intraday chart can use. The reverse is
  // allowed: minute frames roll up into a daily+ bucket (see below).
  if (opts.intraday && !isMinute) return { kind: "ignored" };
  if (isMinute && !opts.showExt && frame.session !== "regular") {
    return { kind: "ignored" };
  }
  const interval = opts.intervalMs;
  if (!(interval > 0)) return { kind: "ignored" };
  const frameInterval = isMinute ? MINUTE_MS : 86_400_000;
  const exact = interval === frameInterval;
  const last = bars[bars.length - 1];
  const lastIndex = bars.length - 1;

  // The chart bucket this frame belongs to. Exact charts keep the frame's own
  // stamp (daily bars carry the vendor's 04:00Z-style time, not a UTC floor);
  // coarser intraday charts floor to the interval (vendor alignment); weekly /
  // monthly step from the last bar since their buckets are calendar-shaped.
  let bucket: number;
  if (exact) {
    bucket = frame.time;
  } else if (isMinute && !opts.intraday) {
    // Minute frames driving a daily+ chart. Alpaca sends its own `1Day` frames
    // and those win (exact replace above), but the Schwab lane — every futures
    // symbol — sends none, so /ES's daily candle sat frozen from the open while
    // the header price ticked. The vendor owns where a daily bucket STARTS
    // (04:00Z equities, 05:00Z futures), so a minute only ever widens the bar
    // the vendor already opened; a regular-session minute on a newer day
    // signals `stale` so the chart refetches fresh vendor bars immediately.
    if (frame.time < last.time) {
      return { kind: "ignored" };
    }
    if (frame.time >= last.time + interval) {
      return { kind: "stale" };
    }
    bucket = last.time;
  } else if (isMinute) {
    bucket = frame.time - (frame.time % interval);
  } else if (frame.time < last.time) {
    return { kind: "ignored" };
  } else {
    const steps = Math.floor((frame.time - last.time) / interval);
    bucket = steps === 0 ? last.time : frame.time;
  }

  if (bucket < last.time) {
    if (exact) {
      // Correction to a kept bar (Alpaca updatedBars): exact-time replace.
      for (let i = lastIndex - 1; i >= 0 && bars[i].time >= frame.time; i--) {
        if (bars[i].time === frame.time) {
          bars[i] = toBar(frame);
          return { kind: "replaced", index: i };
        }
      }
    }
    return { kind: "ignored" };
  }

  if (bucket === last.time) {
    const prevMem = opts.memory.current?.bucket === bucket ? opts.memory.current : null;
    if (exact) {
      if (prevMem?.startFinalized && !frame.final) {
        return { kind: "ignored" };
      }
      if (frame.final || prevMem?.liveAppended) {
        // Official vendor bar (`final: true`) or our own live-appended bucket:
        // adopt the frame wholesale (vendor truth or out-of-order earlier open).
        bars[lastIndex] = toBar(frame);
        if (frame.final) {
          opts.memory.current = {
            bucket,
            base: 0,
            seen: new Map(),
            openFromStart: true,
            liveAppended: prevMem?.liveAppended ?? false,
            startFinalized: true,
            earliestFrameTime: frame.time,
            latestFrameTime: frame.time,
          };
        }
      } else {
        // Non-final print frame over a vendor-fetched bar: the hub may have
        // subscribed mid-minute, so preserve the vendor's open/wicks and only
        // widen high/low/volume + take the live close until `final: true` lands.
        widen(last, frame, true);
        if (frame.volume > last.volume) last.volume = frame.volume;
      }
      return { kind: "replaced", index: lastIndex };
    }
    const prevLatest = prevMem?.latestFrameTime;
    const isStartMinute = opts.intraday && isMinute && frame.time === bucket;
    const shouldAdoptStartOpen =
      isStartMinute &&
      (frame.final ||
        prevMem?.openFromStart === false ||
        (prevMem?.liveAppended === true && !prevMem.startFinalized));
    if (shouldAdoptStartOpen) {
      // Official :00 vendor bar, late :00 filling a provisional mid-bucket open,
      // or an earlier-print update to a live-appended :00 open.
      last.open = frame.open;
      if (frame.open > last.high) last.high = frame.open;
      if (frame.open < last.low) last.low = frame.open;
    }
    const updateClose = prevLatest == null || frame.time >= prevLatest;
    widen(last, frame, updateClose);
    const rolled = rollupVolume(opts.memory, bucket, frame, last.volume);
    last.volume = rolled.volume;
    if (shouldAdoptStartOpen || prevMem === null) {
      rolled.mem.openFromStart = true;
    }
    if (isStartMinute && frame.final) {
      rolled.mem.startFinalized = true;
    }
    if (rolled.mem.earliestFrameTime == null || frame.time < rolled.mem.earliestFrameTime) {
      rolled.mem.earliestFrameTime = frame.time;
    }
    if (rolled.mem.latestFrameTime == null || frame.time > rolled.mem.latestFrameTime) {
      rolled.mem.latestFrameTime = frame.time;
    }
    return { kind: "replaced", index: lastIndex };
  }

  // Past the tail: one bar in the bucket containing the frame.
  let skipped =
    exact || isMinute
      ? Math.max(0, Math.round((bucket - last.time) / interval) - 1)
      : 0;
  const fresh = toBar(frame);
  fresh.time = bucket;
  if (!exact) {
    const midBucket = opts.intraday && isMinute && frame.time > bucket;
    if (midBucket) {
      // Mid-bucket start (missing the :00 opening minute): anchor provisionally
      // to prior bar close and report a gap so the chart fetches fresh bars.
      fresh.open = last.close;
      fresh.high = Math.max(frame.high, last.close);
      fresh.low = Math.min(frame.low, last.close);
      skipped = Math.max(1, skipped);
    }
    opts.memory.current = null; // memory belongs to the forming bucket only
    const rolled = rollupVolume(opts.memory, bucket, frame, 0);
    fresh.volume = rolled.volume;
    if (opts.intraday && isMinute) {
      rolled.mem.openFromStart = !midBucket;
    }
    rolled.mem.liveAppended = true;
    rolled.mem.startFinalized = !midBucket && frame.final;
    rolled.mem.earliestFrameTime = frame.time;
    rolled.mem.latestFrameTime = frame.time;
  } else {
    opts.memory.current = {
      bucket,
      base: 0,
      seen: new Map(),
      openFromStart: true,
      liveAppended: true,
      startFinalized: frame.final,
      earliestFrameTime: frame.time,
      latestFrameTime: frame.time,
    };
  }
  bars.push(fresh);
  return { kind: "appended", index: lastIndex + 1, skipped };
}

function toBar(f: BarFrame): EngineBar {
  return {
    time: f.time,
    open: f.open,
    high: f.high,
    low: f.low,
    close: f.close,
    volume: f.volume,
  };
}

function widen(bar: EngineBar, f: BarFrame, updateClose = true): void {
  if (f.high > bar.high) bar.high = f.high;
  if (f.low < bar.low) bar.low = f.low;
  if (updateClose) bar.close = f.close;
}

/**
 * Volume of a coarse forming bucket = base + Σ over frame times of
 * (latest − first-seen), except that frame times which began AFTER we started
 * watching count in full. `base` is the bar's volume at first touch — the
 * vendor's figure, which can already include the minute/day in progress at
 * that moment, so that one contributes only its growth since; later minutes
 * cannot be in the base and count whole. Exact to within one frame; the
 * caller resets the memory when a fetched payload replaces the bars.
 */
function rollupVolume(
  memory: VolumeMemoryRef,
  bucket: number,
  f: BarFrame,
  current: number,
): { volume: number; mem: VolumeMemory } {
  let m = memory.current;
  if (!m || m.bucket !== bucket) {
    m = { bucket, base: current, seen: new Map() };
    memory.current = m;
  }
  const rec = m.seen.get(f.time);
  if (rec) rec.latest = f.volume;
  else m.seen.set(f.time, { first: f.volume, latest: f.volume });
  let firstTime = Infinity;
  for (const t of m.seen.keys()) if (t < firstTime) firstTime = t;
  let sum = m.base;
  for (const [t, r] of m.seen) {
    // Only a non-zero base can already contain the first-seen frame's start.
    sum += t === firstTime && m.base > 0 ? r.latest - r.first : r.latest;
  }
  return { volume: sum, mem: m };
}
