"use client";

import { useEffect, useState } from "react";

import type { WatchlistQuote } from "@/lib/api";
import type { BarFrame } from "@/lib/chart-engine/merge";
import {
  getMarketWsMux,
  type CachedQuote,
  type QuoteUpdateFrame,
} from "@/lib/market-ws-mux";

/**
 * NBBO quote hook for the manual-trading surfaces (ticket + DOM ladder).
 *
 * Subscribes to the shared `/ws/market` multiplexer with BOTH `symbols` and
 * `quoteWatch` (`action: "quotes"`) so the backend subscribes the upstream
 * NBBO channel for this symbol. Sizes are SHARES. State resets cleanly on
 * every symbol switch (hydrating immediately from mux cache when present).
 */

export type NbboQuote = {
  live: boolean;
  price?: number;
  changePct?: number;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  quoteTs?: number | null;
  volume?: number;
  marketSession?: WatchlistQuote["market_session"] | null;
  formingBar?: BarFrame;
};

export function useNbboQuote(symbol: string, enabled = true): NbboQuote {
  const [state, setState] = useState<NbboQuote>({ live: false });

  const normalized = symbol.trim().toUpperCase();

  useEffect(() => {
    if (!enabled || !normalized) {
      setState({ live: false });
      return;
    }

    const applyQuote = (
      q: QuoteUpdateFrame | CachedQuote,
      isLive: boolean,
    ) => {
      setState((prev) => ({
        ...prev,
        live: isLive,
        price: q.price != null && q.price > 0 ? q.price : prev.price,
        changePct: q.change_pct ?? prev.changePct,
        bid: q.bid ?? prev.bid,
        ask: q.ask ?? prev.ask,
        bidSize: q.bid_size ?? prev.bidSize,
        askSize: q.ask_size ?? prev.askSize,
        quoteTs: q.quote_ts ?? prev.quoteTs,
        volume: q.volume ?? prev.volume,
        marketSession:
          q.market_session !== undefined
            ? q.market_session
            : prev.marketSession,
        formingBar: q.bar ?? prev.formingBar,
      }));
    };

    // Reset before subscribing so a symbol switch never carries the previous
    // symbol's book; if the mux already holds a live cached quote, subscribe()
    // immediately invokes onQuotes to hydrate on top of this clean state.
    setState({ live: false });

    const handle = getMarketWsMux().subscribe({
      symbols: [normalized],
      quoteWatch: [normalized],
      onQuotes: (quotes, isLive) => {
        const q = quotes[normalized];
        if (q) applyQuote(q, isLive);
      },
      onQuote: (sym, frame) => {
        if (sym === normalized) applyQuote(frame, true);
      },
      onClose: () => {
        setState((prev) => ({ ...prev, live: false }));
      },
    });

    return () => {
      handle.unsubscribe();
    };
  }, [enabled, normalized]);

  return state;
}
