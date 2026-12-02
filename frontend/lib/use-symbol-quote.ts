"use client";

import { useEffect, useRef, useState } from "react";

import type { WatchlistQuote } from "@/lib/api";
import type { BarFrame } from "@/lib/chart-engine/merge";
import { getMarketWsMux } from "@/lib/market-ws-mux";

type Options = {
  symbol: string;
  enabled?: boolean;
};

/**
 * One `bar` frame with a monotonic sequence number, so consumers can apply
 * every frame in order from an effect (a plain "latest bar" state would
 * collapse two frames that land in one render — a sealed minute followed by
 * the vendor's copy, for instance).
 */
export type BarEvent = { seq: number; bar: BarFrame };

export function useSymbolQuote({ symbol, enabled = true }: Options) {
  const [price, setPrice] = useState<number | undefined>();
  const [live, setLive] = useState(false);
  const [changePct, setChangePct] = useState<number | undefined>();
  const [extPrice, setExtPrice] = useState<number | null | undefined>();
  const [extChangePct, setExtChangePct] = useState<number | null | undefined>();
  const [marketSession, setMarketSession] = useState<
    WatchlistQuote["market_session"] | null | undefined
  >();
  // Which symbol the values above belong to. State outlives a symbol switch,
  // and the new subscription may need a round-trip before the first frame lands
  // — in that window the previous symbol's price would otherwise be reported
  // for the new one. The chart merges live prices into the forming candle, so a
  // switch from GLD (~406) to TSLA (~340) painted a 406 wick on every TSLA
  // timeframe (2026-08-17). Values are only returned while this tag matches.
  const [quoteSymbol, setQuoteSymbol] = useState<string | undefined>();
  // Live bars (card #325): the forming minute off the quote frame, and the
  // sealed / vendor-final / daily bars as an ordered event stream.
  const [formingBar, setFormingBar] = useState<BarFrame | undefined>();
  const [barEvent, setBarEvent] = useState<BarEvent | undefined>();
  const seqRef = useRef(0);

  const normalized = symbol.trim().toUpperCase();

  useEffect(() => {
    if (!enabled || !normalized) return;

    const mux = getMarketWsMux();
    setLive(mux.isLive());

    const handle = mux.subscribe({
      symbols: [normalized],
      onOpen: () => {
        setLive(true);
      },
      onClose: () => {
        setLive(false);
      },
      onQuotes: (quotes, isLive) => {
        const quote = quotes[normalized];
        if (!quote) return;
        if (quote.price != null && quote.price > 0) {
          setQuoteSymbol(normalized);
          setPrice(quote.price);
        }
        if (quote.change_pct !== undefined) {
          setQuoteSymbol(normalized);
          setChangePct(quote.change_pct);
        }
        if (quote.ext_price !== undefined) {
          setQuoteSymbol(normalized);
          setExtPrice(quote.ext_price);
        }
        if (quote.ext_change_pct !== undefined) {
          setExtChangePct(quote.ext_change_pct);
        }
        if (quote.market_session !== undefined) {
          setMarketSession(quote.market_session);
        }
        if (quote.bar) {
          setQuoteSymbol(normalized);
          setFormingBar(quote.bar);
        }
        setLive(Boolean(isLive));
      },
      onQuote: (sym, frame) => {
        if (sym !== normalized) return;
        setQuoteSymbol(normalized);
        if (frame.bar) setFormingBar(frame.bar);
        if (frame.price != null && frame.price > 0) setPrice(frame.price);
        if (frame.change_pct != null) setChangePct(frame.change_pct);
        if (frame.ext_price !== undefined) setExtPrice(frame.ext_price);
        if (frame.ext_change_pct !== undefined) {
          setExtChangePct(frame.ext_change_pct);
        }
        if (frame.market_session !== undefined) {
          setMarketSession(frame.market_session);
        }
        setLive(true);
      },
      onBar: (sym, bar) => {
        if (sym !== normalized || typeof bar.time !== "number") return;
        seqRef.current += 1;
        setBarEvent({ seq: seqRef.current, bar });
      },
    });

    return () => {
      handle.unsubscribe();
    };
  }, [enabled, normalized]);

  if (quoteSymbol !== normalized) {
    return {
      price: undefined,
      live,
      changePct: undefined,
      extPrice: undefined,
      extChangePct: undefined,
      marketSession: undefined,
      formingBar: undefined,
      barEvent: undefined,
    };
  }
  return {
    price,
    live,
    changePct,
    extPrice,
    extChangePct,
    marketSession,
    formingBar: formingBar?.symbol === normalized ? formingBar : undefined,
    barEvent: barEvent?.bar.symbol === normalized ? barEvent : undefined,
  };
}
