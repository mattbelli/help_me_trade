/**
 * Live candles: fold serv's bar frames (api/bar-frames.ts) into a fetched
 * series. Mirrors the web chart's merge (frontend/lib/chart-engine/merge.ts):
 * the server builds the bars, the client only replaces/widens/appends by bar
 * time. The chart used to paint the header price onto the last FETCHED candle
 * with no memory — a wick vanished as soon as price came back, and a new
 * minute kept redrawing the old candle until the next fetch (2026-09-25).
 */

import { useEffect, useRef, useState } from 'react';

import { subscribeBarFrames, type BarFrame } from '@/api/bar-frames';
import type { Bar } from '@/api/types';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const TIMEFRAME_MS: Record<string, number> = {
  '1Min': MINUTE_MS,
  '5Min': 5 * MINUTE_MS,
  '15Min': 15 * MINUTE_MS,
  '30Min': 30 * MINUTE_MS,
  '1Hour': 60 * MINUTE_MS,
  '4Hour': 240 * MINUTE_MS,
  '1Day': DAY_MS,
  '1Week': 7 * DAY_MS,
};

function toBar(frame: BarFrame, time: number): Bar {
  return {
    time: new Date(time).toISOString(),
    open: frame.open,
    high: frame.high,
    low: frame.low,
    close: frame.close,
    volume: frame.volume,
  };
}

export interface LiveBucketMemory {
  bucket: number;
  openFromStart: boolean;
  liveAppended?: boolean;
  startFinalized?: boolean;
  latestFrameTime: number;
}
export type LiveBucketMemoryRef = { current: LiveBucketMemory | null };

const GAP_COOLDOWN_MS = 15_000;

/**
 * Fold one frame into `bars` in place (new objects, never mutating a fetched
 * bar). Intraday charts are extended-hours (the /api/bars default); daily+
 * charts take regular-session minutes only. Returns false when ignored, and
 * 'gap' when it appended past one or more missing buckets, opened a coarse
 * bucket mid-bucket (missing `:00`), or saw a regular-session minute for a
 * newer day on a daily+ chart — so the caller triggers a fresh refetch.
 */
export function applyBarFrame(
  bars: Bar[],
  frame: BarFrame,
  intervalMs: number,
  memory?: LiveBucketMemoryRef,
): boolean | 'gap' {
  if (bars.length === 0 || !(intervalMs > 0)) return false;
  if (!Number.isFinite(frame.close) || frame.close <= 0) return false;
  const intraday = intervalMs < DAY_MS;
  const isMinute = frame.timeframe === '1Min';
  if (intraday && !isMinute) return false;
  if (!intraday && isMinute && frame.session !== 'regular') return false;
  const exact = intervalMs === (isMinute ? MINUTE_MS : DAY_MS);
  const lastIndex = bars.length - 1;
  const last = bars[lastIndex];
  const lastTime = Date.parse(last.time);

  let bucket: number;
  if (exact) {
    bucket = frame.time;
  } else if (isMinute && !intraday) {
    // A minute only widens the daily+ bar the vendor already opened — the
    // vendor owns where those buckets start; a regular-session minute for a
    // newer day signals 'gap' so the chart immediately fetches today's bar.
    if (frame.time < lastTime) return false;
    if (frame.time >= lastTime + intervalMs) return 'gap';
    bucket = lastTime;
  } else if (isMinute) {
    bucket = frame.time - (frame.time % intervalMs);
  } else if (frame.time < lastTime) {
    return false;
  } else {
    bucket = frame.time - lastTime < intervalMs ? lastTime : frame.time;
  }

  if (bucket < lastTime) {
    if (!exact) return false;
    // Correction to a kept bar (a sealed minute / vendor update).
    for (let i = lastIndex - 1; i >= 0; i--) {
      const t = Date.parse(bars[i].time);
      if (t < bucket) return false;
      if (t === bucket) {
        bars[i] = toBar(frame, bucket);
        return true;
      }
    }
    return false;
  }

  if (bucket === lastTime) {
    const mem = memory?.current?.bucket === bucket ? memory.current : null;
    if (exact) {
      if (mem?.startFinalized && !frame.final) {
        return false;
      }
      if (frame.final) {
        // Official vendor bar (`final: true`) is authoritative.
        bars[lastIndex] = toBar(frame, bucket);
        if (memory) {
          memory.current = {
            bucket,
            openFromStart: true,
            liveAppended: mem?.liveAppended ?? false,
            startFinalized: true,
            latestFrameTime: frame.time,
          };
        }
      } else if (mem?.liveAppended) {
        // Live-appended bucket: accept hub's open/close/volume while widening
        // high/low (Schwab futures stream can skip ticks).
        bars[lastIndex] = {
          ...toBar(frame, bucket),
          high: Math.max(last.high, frame.high),
          low: Math.min(last.low, frame.low),
        };
      } else {
        // Non-final print frame over a vendor-fetched bar: preserve the vendor's
        // open/wicks so a mid-minute hub subscription cannot shift open.
        bars[lastIndex] = {
          ...last,
          high: Math.max(last.high, frame.high),
          low: Math.min(last.low, frame.low),
          close: frame.close,
          volume: Math.max(last.volume, frame.volume),
        };
      }
      return true;
    }
    const isStartMinute = intraday && isMinute && frame.time === bucket;
    const shouldAdoptStartOpen =
      isStartMinute &&
      (frame.final ||
        mem?.openFromStart === false ||
        (mem?.liveAppended === true && !mem.startFinalized));
    const updateClose = mem == null || frame.time >= mem.latestFrameTime;
    const nextOpen = shouldAdoptStartOpen ? frame.open : last.open;
    const nextHigh = shouldAdoptStartOpen
      ? Math.max(last.high, frame.open, frame.high)
      : Math.max(last.high, frame.high);
    const nextLow = shouldAdoptStartOpen
      ? Math.min(last.low, frame.open, frame.low)
      : Math.min(last.low, frame.low);
    const nextClose = updateClose ? frame.close : last.close;
    bars[lastIndex] = {
      ...last,
      open: nextOpen,
      high: nextHigh,
      low: nextLow,
      close: nextClose,
    };
    if (memory) {
      memory.current = {
        bucket,
        openFromStart: shouldAdoptStartOpen || mem === null ? true : mem.openFromStart,
        liveAppended: mem?.liveAppended ?? false,
        startFinalized: Boolean(mem?.startFinalized || (isStartMinute && frame.final)),
        latestFrameTime: mem ? Math.max(mem.latestFrameTime, frame.time) : frame.time,
      };
    }
    return true;
  }

  const midBucket = !exact && intraday && isMinute && frame.time > bucket;
  const nextBar: Bar = midBucket
    ? {
        time: new Date(bucket).toISOString(),
        open: last.close,
        high: Math.max(frame.high, last.close),
        low: Math.min(frame.low, last.close),
        close: frame.close,
        volume: frame.volume,
      }
    : toBar(frame, bucket);
  bars.push(nextBar);
  if (memory) {
    memory.current = {
      bucket,
      openFromStart: exact ? true : !midBucket,
      liveAppended: true,
      startFinalized: Boolean((exact || !midBucket) && frame.final),
      latestFrameTime: frame.time,
    };
  }
  if (midBucket) return 'gap';
  // Weekly/daily buckets are calendar-shaped (weekends, holidays): only an
  // intraday step can be measured as a hole.
  return intraday && bucket - lastTime > intervalMs ? 'gap' : true;
}

const EMPTY: Bar[] = [];

/**
 * The fetched series with serv's live bar frames folded in, repainted at most
 * once per animation frame. `onGap` fires (at most once per 15s) when a frame
 * lands past missing candles, starts a coarse bucket mid-bucket, or crosses
 * into a new trading day on daily+ charts.
 */
export function useLiveBars(
  symbol: string,
  fetched: Bar[] | undefined,
  timeframe: string,
  onGap?: () => void,
  dataUpdatedAt?: number,
): Bar[] {
  const base = fetched ?? EMPTY;
  const [bars, setBars] = useState<Bar[]>(base);
  const ref = useRef<Bar[]>(base);
  const memoryRef = useRef<LiveBucketMemoryRef>({ current: null });
  const onGapRef = useRef(onGap);
  const lastGapRef = useRef(0);

  useEffect(() => {
    onGapRef.current = onGap;
  }, [onGap]);

  useEffect(() => {
    ref.current = base.slice();
    memoryRef.current.current = null;
    setBars(ref.current);
  }, [base, dataUpdatedAt]);

  useEffect(() => {
    lastGapRef.current = 0;
    memoryRef.current.current = null;
  }, [symbol, timeframe]);

  useEffect(() => {
    const intervalMs = TIMEFRAME_MS[timeframe];
    if (!symbol || !intervalMs) return;
    let raf: number | null = null;
    const unsubscribe = subscribeBarFrames(symbol, (frame) => {
      const applied = applyBarFrame(ref.current, frame, intervalMs, memoryRef.current);
      if (!applied) return;
      if (applied === 'gap') {
        const now = Date.now();
        if (now - lastGapRef.current >= GAP_COOLDOWN_MS) {
          lastGapRef.current = now;
          onGapRef.current?.();
        }
      }
      raf ??= requestAnimationFrame(() => {
        raf = null;
        setBars(ref.current.slice());
      });
    });
    return () => {
      unsubscribe();
      if (raf != null) cancelAnimationFrame(raf);
    };
  }, [symbol, timeframe]);

  return bars;
}
