import { describe, expect, it, vi } from "vitest";

import type { BarFrame } from "@/lib/chart-engine/merge";
import {
  MarketWsMux,
  type CachedQuote,
  type QuoteUpdateFrame,
  type SocketLike,
} from "@/lib/market-ws-mux";

class FakeSocket implements SocketLike {
  readyState = 0; // CONNECTING
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  closed = false;

  constructor(public readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.onclose?.();
  }

  emitOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  emitMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitError(): void {
    this.onerror?.();
  }
}

function createHarness(opts: { reconnectMs?: number; closeGraceMs?: number } = {}) {
  const sockets: FakeSocket[] = [];
  const microtasks: Array<() => void> = [];
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();

  const mux = new MarketWsMux({
    url: "ws://test.local/ws/market",
    createSocket: (url) => {
      const sock = new FakeSocket(url);
      sockets.push(sock);
      return sock;
    },
    reconnectMs: opts.reconnectMs ?? 3_000,
    closeGraceMs: opts.closeGraceMs ?? 1_000,
    setTimeoutFn: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id as unknown as number);
    },
    scheduleMicrotask: (fn) => {
      microtasks.push(fn);
    },
  });

  function flushMicrotasks() {
    while (microtasks.length > 0) {
      const fn = microtasks.shift()!;
      fn();
    }
  }

  function fireAllTimers() {
    const entries = [...timers.entries()];
    timers.clear();
    for (const [, entry] of entries) {
      entry.fn();
    }
  }

  return { mux, sockets, timers, flushMicrotasks, fireAllTimers };
}

describe("MarketWsMux", () => {
  it("shares one socket across many subscribers and coalesces bursts via microtask", () => {
    const { mux, sockets, flushMicrotasks } = createHarness();

    const handles = Array.from({ length: 15 }, (_, i) =>
      mux.subscribe({ symbols: [`SYM${i}`, "spy"] }),
    );
    expect(sockets).toHaveLength(1);
    expect(sockets[0].url).toBe("ws://test.local/ws/market");

    // Socket connects — sends ONE subscribe frame with the deduplicated sorted union.
    sockets[0].emitOpen();
    flushMicrotasks();

    expect(sockets[0].sent).toHaveLength(1);
    expect(sockets[0].sent[0]).toEqual({
      action: "subscribe",
      symbols: [
        "SPY",
        "SYM0",
        "SYM1",
        "SYM10",
        "SYM11",
        "SYM12",
        "SYM13",
        "SYM14",
        "SYM2",
        "SYM3",
        "SYM4",
        "SYM5",
        "SYM6",
        "SYM7",
        "SYM8",
        "SYM9",
      ],
    });

    // Adding 3 more subscribers synchronously on an open socket coalesces to ONE frame.
    const extra1 = mux.subscribe({ symbols: ["AAPL"] });
    const extra2 = mux.subscribe({ symbols: ["MSFT"] });
    const extra3 = mux.subscribe({ symbols: ["NVDA", "SPY"] });
    expect(sockets[0].sent).toHaveLength(1);

    flushMicrotasks();
    expect(sockets[0].sent).toHaveLength(2);
    expect(sockets[0].sent[1].action).toBe("subscribe");
    expect(sockets[0].sent[1].symbols).toContain("AAPL");
    expect(sockets[0].sent[1].symbols).toContain("MSFT");
    expect(sockets[0].sent[1].symbols).toContain("NVDA");

    for (const h of [...handles, extra1, extra2, extra3]) h.unsubscribe();
    mux.dispose();
  });

  it("ref-counts symbols across consumers and drops only when the last consumer leaves", () => {
    const { mux, sockets, flushMicrotasks } = createHarness();

    const h1 = mux.subscribe({ symbols: ["SPY", "AAPL"] });
    const h2 = mux.subscribe({ symbols: ["SPY"] });
    sockets[0].emitOpen();
    flushMicrotasks();

    expect(sockets[0].sent).toEqual([
      { action: "subscribe", symbols: ["AAPL", "SPY"] },
    ]);

    // Removing h2 still leaves SPY held by h1 — no redundant subscribe frame!
    h2.unsubscribe();
    flushMicrotasks();
    expect(sockets[0].sent).toHaveLength(1);

    // Updating h1 to drop SPY removes it cleanly.
    h1.setSymbols(["AAPL"]);
    flushMicrotasks();
    expect(sockets[0].sent).toEqual([
      { action: "subscribe", symbols: ["AAPL", "SPY"] },
      { action: "subscribe", symbols: ["AAPL"] },
    ]);

    // Setting h1 to [] removes AAPL as well.
    h1.setSymbols([]);
    flushMicrotasks();
    expect(sockets[0].sent).toEqual([
      { action: "subscribe", symbols: ["AAPL", "SPY"] },
      { action: "subscribe", symbols: ["AAPL"] },
      { action: "subscribe", symbols: [] },
    ]);

    mux.dispose();
  });

  it("ref-counts NBBO quoteWatch and sends empty quotes frame only when transitioning back to empty", () => {
    const { mux, sockets, flushMicrotasks } = createHarness();

    const base = mux.subscribe({ symbols: ["SPY"] });
    sockets[0].emitOpen();
    flushMicrotasks();
    // Non-NBBO subscriber never sends action:"quotes".
    expect(sockets[0].sent).toEqual([
      { action: "subscribe", symbols: ["SPY"] },
    ]);

    const nbbo1 = mux.subscribe({ symbols: ["SPY"], quoteWatch: ["SPY"] });
    const nbbo2 = mux.subscribe({ symbols: ["SPY"], quoteWatch: ["SPY", "QQQ"] });
    flushMicrotasks();
    expect(sockets[0].sent).toEqual([
      { action: "subscribe", symbols: ["SPY"] },
      { action: "quotes", symbols: ["QQQ", "SPY"] },
    ]);

    // Dropping nbbo2 drops QQQ from quoteWatch while keeping SPY watched.
    nbbo2.unsubscribe();
    flushMicrotasks();
    expect(sockets[0].sent[sockets[0].sent.length - 1]).toEqual({
      action: "quotes",
      symbols: ["SPY"],
    });

    // Dropping nbbo1 transitions quoteWatch from ["SPY"] -> [] so server unsubscribes NBBO.
    nbbo1.unsubscribe();
    flushMicrotasks();
    expect(sockets[0].sent[sockets[0].sent.length - 1]).toEqual({
      action: "quotes",
      symbols: [],
    });

    // Subsequent symbol-only change does NOT re-send empty action:"quotes".
    const prevLen = sockets[0].sent.length;
    base.setSymbols(["SPY", "NVDA"]);
    flushMicrotasks();
    expect(sockets[0].sent.slice(prevLen)).toEqual([
      { action: "subscribe", symbols: ["NVDA", "SPY"] },
    ]);

    mux.dispose();
  });

  it("reconnects after close/error, re-sends subscribe & quoteWatch, and notifies onOpen/onClose", () => {
    const { mux, sockets, timers, flushMicrotasks, fireAllTimers } = createHarness({
      reconnectMs: 3_000,
    });

    const onOpen = vi.fn();
    const onClose = vi.fn();
    mux.subscribe({
      symbols: ["SPY"],
      quoteWatch: ["SPY"],
      onOpen,
      onClose,
    });

    sockets[0].emitOpen();
    flushMicrotasks();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(mux.isConnected()).toBe(true);
    expect(mux.isLive()).toBe(true);

    // Socket error triggers close -> onClose + 3s reconnect timer.
    sockets[0].emitError();
    expect(sockets[0].closed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mux.isConnected()).toBe(false);
    expect(mux.isLive()).toBe(false);
    expect([...timers.values()].map((t) => t.ms)).toEqual([3_000]);

    // Timer fires -> opens second socket and re-subscribes both sets.
    fireAllTimers();
    expect(sockets).toHaveLength(2);
    sockets[1].emitOpen();
    flushMicrotasks();

    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(sockets[1].sent).toEqual([
      { action: "subscribe", symbols: ["SPY"] },
      { action: "quotes", symbols: ["SPY"] },
    ]);

    mux.dispose();
  });

  it("holds the socket open during close-grace to avoid churn on rapid resubscribe, then closes cleanly", () => {
    const { mux, sockets, timers, flushMicrotasks, fireAllTimers } = createHarness({
      closeGraceMs: 1_000,
    });

    const h1 = mux.subscribe({ symbols: ["GLD"] });
    sockets[0].emitOpen();
    flushMicrotasks();

    // Unsubscribe last consumer -> grace timer armed, socket still open.
    h1.unsubscribe();
    expect(sockets[0].closed).toBe(false);
    expect([...timers.values()].map((t) => t.ms)).toEqual([1_000]);

    // Rapid resubscribe cancels grace timer and reuses the SAME socket.
    const h2 = mux.subscribe({ symbols: ["TSLA"] });
    expect(timers.size).toBe(0);
    expect(sockets).toHaveLength(1);
    flushMicrotasks();
    expect(sockets[0].sent).toEqual([
      { action: "subscribe", symbols: ["GLD"] },
      { action: "subscribe", symbols: ["TSLA"] },
    ]);

    // Now unsubscribe for real and let grace timer expire -> socket closes and does NOT reconnect.
    h2.unsubscribe();
    expect([...timers.values()].map((t) => t.ms)).toEqual([1_000]);
    fireAllTimers();
    expect(sockets[0].closed).toBe(true);
    expect(timers.size).toBe(0);
    expect(sockets).toHaveLength(1);
  });

  it("fans out quotes, quote, ordered bar frames, raw messages, and hydrates cached quotes instantly", () => {
    const { mux, sockets, flushMicrotasks } = createHarness();

    const spyQuotes: Array<Record<string, CachedQuote>> = [];
    const spyTicks: Array<{ sym: string; frame: QuoteUpdateFrame }> = [];
    const spyBars: BarFrame[] = [];
    const aaplTicks: string[] = [];
    const rawMsgs: Array<Record<string, unknown>> = [];

    const hSpy = mux.subscribe({
      symbols: ["SPY"],
      onQuotes: (q) => spyQuotes.push(q),
      onQuote: (sym, frame) => spyTicks.push({ sym, frame }),
      onBar: (_sym, bar) => spyBars.push(bar),
    });
    const hAapl = mux.subscribe({
      symbols: ["AAPL"],
      onQuote: (sym) => aaplTicks.push(sym),
    });
    const hNotif = mux.subscribe({
      onMessage: (m) => rawMsgs.push(m),
    });

    sockets[0].emitOpen();
    flushMicrotasks();

    const bar1: BarFrame = {
      symbol: "SPY",
      timeframe: "1Min",
      time: 1_700_000_000_000,
      open: 500,
      high: 501,
      low: 499.5,
      close: 500.5,
      volume: 1000,
      final: false,
      session: "regular",
    };
    const bar2: BarFrame = {
      ...bar1,
      time: 1_700_000_060_000,
      close: 502,
      final: true,
    };

    // Quotes snapshot
    sockets[0].emitMessage({
      type: "quotes",
      live: true,
      quotes: {
        SPY: {
          price: 500.25,
          change_pct: 0.42,
          sparkline: [499, 500.25],
          bid: 500.24,
          ask: 500.26,
          bar: bar1,
        },
        UNWATCHED: { price: 10, change_pct: 0, sparkline: [] },
      },
    });
    expect(spyQuotes).toHaveLength(1);
    expect(Object.keys(spyQuotes[0])).toEqual(["SPY"]);
    expect(mux.getCachedQuote("SPY")?.price).toBe(500.25);
    expect(mux.getCachedQuote("UNWATCHED")).toBeUndefined();

    // Single quote tick updates cache and fans out only to matching subscribers.
    sockets[0].emitMessage({
      type: "quote",
      symbol: "SPY",
      price: 501.0,
      change_pct: 0.57,
      bar: bar2,
    });
    expect(spyTicks).toHaveLength(1);
    expect(spyTicks[0].frame.price).toBe(501.0);
    expect(aaplTicks).toHaveLength(0);
    expect(mux.getCachedQuote("SPY")?.price).toBe(501.0);
    expect(mux.getCachedQuote("SPY")?.bid).toBe(500.24); // preserved across quote tick

    // Bar frames delivered in exact arrival order.
    sockets[0].emitMessage({ type: "bar", ...bar1 });
    sockets[0].emitMessage({ type: "bar", ...bar2 });
    expect(spyBars.map((b) => b.time)).toEqual([bar1.time, bar2.time]);

    // Notification delivered to onMessage listener.
    sockets[0].emitMessage({
      type: "notification",
      id: "n1",
      kind: "alert",
      title: "SPY hit target",
      body: "501.00",
      created_at: "2026-12-01T15:00:00Z",
    });
    expect(rawMsgs.some((m) => m.type === "notification" && m.id === "n1")).toBe(
      true,
    );

    // Late subscriber for SPY hydrates instantaneously from cache with zero WS round-trip.
    const lateHydrated: Array<{ quotes: Record<string, CachedQuote>; live: boolean }> =
      [];
    const sentBefore = sockets[0].sent.length;
    const hLate = mux.subscribe({
      symbols: ["SPY"],
      onQuotes: (quotes, live) => lateHydrated.push({ quotes, live }),
    });
    flushMicrotasks();
    expect(lateHydrated).toHaveLength(1);
    expect(lateHydrated[0].live).toBe(true);
    expect(lateHydrated[0].quotes.SPY.price).toBe(501.0);
    expect(lateHydrated[0].quotes.SPY.bar?.time).toBe(bar2.time);
    expect(sockets[0].sent).toHaveLength(sentBefore);

    // Evicts from cache once the last consumer of SPY leaves.
    hSpy.unsubscribe();
    hLate.unsubscribe();
    flushMicrotasks();
    expect(mux.getCachedQuote("SPY")).toBeUndefined();

    hAapl.unsubscribe();
    hNotif.unsubscribe();
    mux.dispose();
  });

  it("never synthesizes price=0 on partial NBBO frames and preserves non-empty sparklines", () => {
    const { mux, sockets, flushMicrotasks } = createHarness();

    const h = mux.subscribe({ symbols: ["NVDA"], quoteWatch: ["NVDA"] });
    sockets[0].emitOpen();
    flushMicrotasks();

    // NBBO-only quote tick before any trade price must not fabricate price=0.
    sockets[0].emitMessage({
      type: "quote",
      symbol: "NVDA",
      bid: 130.1,
      ask: 130.12,
      bid_size: 400,
      ask_size: 300,
    });
    const afterNbbo = mux.getCachedQuote("NVDA");
    expect(afterNbbo?.bid).toBe(130.1);
    expect(afterNbbo?.price).toBeUndefined();
    expect(afterNbbo?.sparkline).toBeUndefined();

    // Priced snapshot with sparkline populates both.
    sockets[0].emitMessage({
      type: "quotes",
      live: true,
      quotes: {
        NVDA: {
          price: 130.11,
          change_pct: 1.5,
          sparkline: [128, 129, 130.11],
        },
      },
    });
    expect(mux.getCachedQuote("NVDA")?.price).toBe(130.11);
    expect(mux.getCachedQuote("NVDA")?.sparkline).toEqual([128, 129, 130.11]);

    // Later re-subscribe snapshot with empty sparkline / zero price must not clobber them.
    sockets[0].emitMessage({
      type: "quotes",
      live: true,
      quotes: {
        NVDA: {
          price: 0,
          change_pct: 1.5,
          sparkline: [],
        },
      },
    });
    expect(mux.getCachedQuote("NVDA")?.price).toBe(130.11);
    expect(mux.getCachedQuote("NVDA")?.sparkline).toEqual([128, 129, 130.11]);

    h.unsubscribe();
    mux.dispose();
  });
});
