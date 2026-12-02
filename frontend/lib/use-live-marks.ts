"use client";

import { useEffect, useState } from "react";

import { getMarketWsMux } from "@/lib/market-ws-mux";

// Positions are a P&L view, not a tape — a 1s refresh is the founder's call.
const FLUSH_MS = 1_000;

// Subscribes the given symbols to the shared market websocket multiplexer and
// returns the latest REGULAR-SESSION trade price per symbol. Outside RTH the
// backend freezes `price` and routes live ticks to ext_price (b41731b), so
// consuming `price` only means marks stop moving after the close exactly like
// the broker's own numbers.
export function useLiveMarks(symbols: string[]): Record<string, number> {
  const [marks, setMarks] = useState<Record<string, number>>({});

  const key = symbols.join(",");

  useEffect(() => {
    const symbolList = key ? key.split(",").filter(Boolean) : [];

    // Empty set → no subscription. Any marks left from a prior set are
    // harmless: markPaper/markReal only read marks[symbol] for currently
    // rendered rows, and each REST poll re-baselines, so a stale entry can
    // never walk.
    if (symbolList.length === 0) return;

    // Ticks arrive hundreds per second across a big book; one setState per
    // tick re-rendered the whole positions table each time and saturated the
    // main thread (prices froze, then lurched). Buffer and flush once a second
    // while visible, pausing timer churn while the tab is hidden.
    let pending: Record<string, number> = {};
    let hasPending = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    function isHidden(): boolean {
      return typeof document !== "undefined" && document.hidden;
    }

    function clearFlushTimer() {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    }

    function flush() {
      flushTimer = null;
      if (!hasPending) return;
      const batch = pending;
      pending = {};
      hasPending = false;
      setMarks((prev) => {
        let next = prev;
        for (const [symbol, price] of Object.entries(batch)) {
          if (next[symbol] === price) continue;
          if (next === prev) next = { ...prev };
          next[symbol] = price;
        }
        return next;
      });
    }

    function setMark(symbol: string, price: number | null | undefined) {
      if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
        return;
      }
      pending[symbol] = price;
      hasPending = true;
      if (!isHidden()) {
        flushTimer ??= setTimeout(flush, FLUSH_MS);
      }
    }

    const onVisibilityChange = () => {
      clearFlushTimer();
      if (!isHidden()) {
        flush();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    const handle = getMarketWsMux().subscribe({
      symbols: symbolList,
      onQuotes: (quotes) => {
        // Regular-session `price` only — ext fields are ignored on purpose.
        for (const [symbol, q] of Object.entries(quotes)) {
          setMark(symbol, q.price);
        }
      },
      onQuote: (symbol, frame) => {
        setMark(symbol, frame.price);
      },
    });

    return () => {
      clearFlushTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      handle.unsubscribe();
    };
  }, [key]);

  return marks;
}
