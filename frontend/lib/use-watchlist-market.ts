"use client";

import { useEffect, useRef, useState } from "react";

import { fetchWatchlistMarket, type WatchlistQuote } from "@/lib/api";
import { getMarketWsMux } from "@/lib/market-ws-mux";
import { usePageActive } from "@/lib/workspace/page-active-context";

// Full REST refresh cadence. The WS carries live prices (incl. extended/overnight ext_*
// fields), so this is the floor for when no broadcasts are flowing (e.g. web is the only
// client overnight). 5 min was far too long — the displayed ext_price went stale until a
// manual reload. 20 s steady polling matches the phone and is well under any burst limit.
const MARKET_REFRESH_MS = 20_000;

function symbolsFromKey(key: string): string[] {
  if (!key) return [];
  return key.split(",").filter(Boolean);
}

type Options = {
  symbols: string[];
  enabled?: boolean;
};

type FlushControl = {
  flushNow: () => void;
  cancelRaf: () => void;
};

export function useWatchlistMarket({ symbols, enabled = true }: Options) {
  // All mounted workspace pages stay subscribed to the mux (0 ms hotkey page
  // switching); while hidden/inactive, ticks accumulate in memory and flush in
  // one batch the instant the page becomes active and visible. Only the 20s
  // REST floor pauses while inactive.
  const pageActive = usePageActive();
  const pageActiveRef = useRef(pageActive);
  pageActiveRef.current = pageActive;

  const flushControlRef = useRef<FlushControl | null>(null);

  const [quotes, setQuotes] = useState<Record<string, WatchlistQuote>>({});
  const [spyChangePct, setSpyChangePct] = useState<number | null>(null);
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(true);

  const key = symbols.join(",");

  useEffect(() => {
    const symbolList = symbolsFromKey(key);
    const active = enabled && symbolList.length > 0;

    if (!active) {
      flushControlRef.current = null;
      setQuotes((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setLive((prev) => (prev ? false : prev));
      setLoading((prev) => (prev ? false : prev));
      return;
    }

    let cancelled = false;
    let sparkTimer: ReturnType<typeof setInterval> | null = null;

    // One setState per tick re-rendered every watchlist row hundreds of times
    // a second and starved the main thread; coalesce ticks to one flush per
    // animation frame while visible, or hold in memory while hidden/inactive.
    let pending: Record<string, Partial<WatchlistQuote>> = {};
    let hasPending = false;
    let flushFrame: number | null = null;

    function isVisibleAndActive(): boolean {
      return (
        pageActiveRef.current &&
        (typeof document === "undefined" || !document.hidden)
      );
    }

    function cancelPendingRaf() {
      if (flushFrame != null) {
        cancelAnimationFrame(flushFrame);
        flushFrame = null;
      }
    }

    function mergedQuote(
      prev: Record<string, WatchlistQuote>,
      symbol: string,
      patch: Partial<WatchlistQuote>,
    ): WatchlistQuote {
      return {
        ...prev[symbol],
        ...patch,
        price:
          patch.price != null && patch.price > 0
            ? patch.price
            : (prev[symbol]?.price ?? 0),
        change_pct:
          patch.change_pct !== undefined
            ? patch.change_pct
            : (prev[symbol]?.change_pct ?? 0),
        sparkline:
          patch.sparkline && patch.sparkline.length > 0
            ? patch.sparkline
            : (prev[symbol]?.sparkline ?? []),
        // Carry the extended/overnight fields through — the displayed price uses these
        // when the market_session is pre/post/overnight. Preserve explicit null so a
        // transition back to regular session clears a stale ext_price.
        ext_price:
          patch.ext_price !== undefined
            ? patch.ext_price
            : (prev[symbol]?.ext_price ?? null),
        ext_change_pct:
          patch.ext_change_pct !== undefined
            ? patch.ext_change_pct
            : (prev[symbol]?.ext_change_pct ?? null),
        market_session:
          patch.market_session !== undefined
            ? patch.market_session
            : prev[symbol]?.market_session,
        // REST polls don't carry bid/ask, so the last WS values must survive
        // the merge — carry them forward when a frame omits them.
        bid: patch.bid ?? prev[symbol]?.bid ?? null,
        ask: patch.ask ?? prev[symbol]?.ask ?? null,
      };
    }

    function flushQuotes() {
      flushFrame = null;
      if (!hasPending) return;
      const batch = pending;
      pending = {};
      hasPending = false;
      setQuotes((prev) => {
        const out = { ...prev };
        for (const [symbol, patch] of Object.entries(batch)) {
          out[symbol] = mergedQuote(prev, symbol, patch);
        }
        return out;
      });
    }

    function queueQuote(symbol: string, patch: Partial<WatchlistQuote>) {
      const merged: Record<string, unknown> = { ...pending[symbol] };
      for (const [k, v] of Object.entries(patch)) {
        if (k === "price" && (typeof v !== "number" || v <= 0)) continue;
        if (k === "sparkline" && (!Array.isArray(v) || v.length === 0)) {
          continue;
        }
        if (k === "ext_price" || k === "ext_change_pct") {
          if (v !== undefined) merged[k] = v;
        } else if (v != null) {
          merged[k] = v;
        }
      }
      pending[symbol] = merged as Partial<WatchlistQuote>;
      hasPending = true;
      if (isVisibleAndActive()) {
        flushFrame ??= requestAnimationFrame(flushQuotes);
      }
    }

    function mergeRestQuotes(next: Record<string, WatchlistQuote>) {
      // REST payloads never carry bid/ask (WS-only fields) — a plain spread
      // would wipe them on every 20s poll, blanking the Bid/Ask/Sprd columns.
      setQuotes((prev) => {
        const out = { ...prev };
        for (const [sym, q] of Object.entries(next)) {
          out[sym] = {
            ...q,
            bid: q.bid ?? prev[sym]?.bid ?? null,
            ask: q.ask ?? prev[sym]?.ask ?? null,
          };
        }
        return out;
      });
    }

    function mergeWsQuotes(next: Record<string, Partial<WatchlistQuote>>) {
      // Shared mux `quotes` snapshots fire whenever ANY widget changes its
      // subscription; merge over `prev[sym]` so REST-only columns (sparkline,
      // rvol, day range, etc.) are never wiped by a WS snapshot.
      setQuotes((prev) => {
        const out = { ...prev };
        for (const [sym, q] of Object.entries(next)) {
          out[sym] = mergedQuote(prev, sym, q);
        }
        return out;
      });
    }

    async function refreshMarket() {
      try {
        const data = await fetchWatchlistMarket(symbolList);
        if (!cancelled) {
          mergeRestQuotes(data.quotes);
          setSpyChangePct(data.spyChangePct);
        }
      } catch {
        // Keep streaming prices if REST refresh fails.
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    flushControlRef.current = {
      flushNow: () => {
        cancelPendingRaf();
        flushQuotes();
      },
      cancelRaf: cancelPendingRaf,
    };

    const onVisibilityChange = () => {
      if (isVisibleAndActive()) {
        cancelPendingRaf();
        flushQuotes();
      } else {
        cancelPendingRaf();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    setLoading(true);
    refreshMarket();

    const mux = getMarketWsMux();
    if (mux.isLive()) setLive(true);

    const handle = mux.subscribe({
      symbols: symbolList,
      onOpen: () => {
        if (!cancelled) setLive(true);
      },
      onClose: () => {
        if (!cancelled) setLive(false);
      },
      onQuotes: (incoming, isLive) => {
        if (cancelled) return;
        if (isVisibleAndActive()) {
          mergeWsQuotes(incoming);
        } else {
          for (const [sym, q] of Object.entries(incoming)) {
            queueQuote(sym, q);
          }
        }
        setLive(Boolean(isLive));
        setLoading(false);
      },
      onQuote: (sym, frame) => {
        if (cancelled) return;
        queueQuote(sym, {
          price: frame.price,
          change_pct: frame.change_pct,
          sparkline: frame.sparkline,
          ext_price: frame.ext_price,
          ext_change_pct: frame.ext_change_pct,
          market_session: frame.market_session,
          bid: frame.bid,
          ask: frame.ask,
        });
        setLive(true);
        setLoading(false);
      },
    });

    sparkTimer = setInterval(() => {
      if (!pageActiveRef.current) return;
      refreshMarket();
    }, MARKET_REFRESH_MS);

    return () => {
      cancelled = true;
      flushControlRef.current = null;
      if (sparkTimer) clearInterval(sparkTimer);
      cancelPendingRaf();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      handle.unsubscribe();
    };
  }, [enabled, key]);

  // Flush any ticks accumulated while hidden the instant this page becomes
  // active (or cancel any pending rAF when leaving the page).
  useEffect(() => {
    pageActiveRef.current = pageActive;
    const ctrl = flushControlRef.current;
    if (!ctrl) return;
    if (
      pageActive &&
      (typeof document === "undefined" || !document.hidden)
    ) {
      ctrl.flushNow();
    } else {
      ctrl.cancelRaf();
    }
  }, [pageActive]);

  return { quotes, spyChangePct, live, loading };
}
