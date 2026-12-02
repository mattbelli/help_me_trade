import { marketWsUrl, type WatchlistQuote } from "@/lib/api";
import type { BarFrame } from "@/lib/chart-engine/merge";

const WS_OPEN = 1;
const DEFAULT_RECONNECT_MS = 3_000;
const DEFAULT_CLOSE_GRACE_MS = 1_000;

export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export type CachedQuote = Partial<WatchlistQuote> & { bar?: BarFrame };

export type QuoteUpdateFrame = {
  type: "quote";
  symbol: string;
  live?: boolean;
  price?: number;
  change_pct?: number;
  sparkline?: number[];
  ext_price?: number | null;
  ext_change_pct?: number | null;
  market_session?: WatchlistQuote["market_session"];
  bid?: number | null;
  ask?: number | null;
  bid_size?: number | null;
  ask_size?: number | null;
  quote_ts?: number | null;
  volume?: number;
  bar?: BarFrame;
  [key: string]: unknown;
};

export type MuxSubscriberOptions = {
  /** Symbols to subscribe for trade/bar/quote updates (`action: "subscribe"`). */
  symbols?: readonly string[];
  /** Symbols to watch for upstream NBBO quotes (`action: "quotes"`). */
  quoteWatch?: readonly string[];
  /** Called on `quotes` snapshots (filtered to subscriber symbols unless `allQuotes`). */
  onQuotes?: (quotes: Record<string, CachedQuote>, live: boolean) => void;
  /** Called on single-symbol `quote` frames matching subscriber symbols (or all if `allQuotes`). */
  onQuote?: (
    symbol: string,
    frame: QuoteUpdateFrame,
    cached: CachedQuote,
  ) => void;
  /** Called on `bar` frames in exact arrival order for subscribed symbols. */
  onBar?: (symbol: string, bar: BarFrame) => void;
  /** Called for every parsed JSON message (`notification`, `notification_update`, `price_alerts_changed`, etc.). */
  onMessage?: (msg: Record<string, unknown>) => void;
  /** Called whenever the underlying WebSocket opens (initial connect and reconnects). */
  onOpen?: () => void;
  /** Called whenever the underlying WebSocket closes. */
  onClose?: () => void;
  /** Receive all quote frames even when `symbols` is empty. */
  allQuotes?: boolean;
};

export type MuxHandle = {
  setSymbols: (symbols: readonly string[]) => void;
  setQuoteWatch: (symbols: readonly string[]) => void;
  unsubscribe: () => void;
};

export type MarketWsMuxOptions = {
  url?: string | (() => string);
  createSocket?: (url: string) => SocketLike;
  reconnectMs?: number;
  closeGraceMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  scheduleMicrotask?: (fn: () => void) => void;
};

type SubscriberEntry = {
  active: boolean;
  symbols: Set<string>;
  quoteWatch: Set<string>;
  allQuotes: boolean;
  onQuotes?: (quotes: Record<string, CachedQuote>, live: boolean) => void;
  onQuote?: (
    symbol: string,
    frame: QuoteUpdateFrame,
    cached: CachedQuote,
  ) => void;
  onBar?: (symbol: string, bar: BarFrame) => void;
  onMessage?: (msg: Record<string, unknown>) => void;
  onOpen?: () => void;
  onClose?: () => void;
};

function normalizeSymbol(raw: string): string {
  return raw.trim().toUpperCase();
}

function normalizeSymbolSet(list?: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!list) return out;
  for (const raw of list) {
    const sym = normalizeSymbol(raw);
    if (sym) out.add(sym);
  }
  return out;
}

function sortedKeys(map: Map<string, number>): string[] {
  return [...map.keys()].sort();
}

function arraysEqual(a: readonly string[] | null, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function mergeCachedQuote(
  prev: CachedQuote | undefined,
  incoming: Partial<CachedQuote>,
): CachedQuote {
  const nextPrice =
    incoming.price != null && incoming.price > 0 ? incoming.price : prev?.price;
  const nextSparkline =
    incoming.sparkline && incoming.sparkline.length > 0
      ? incoming.sparkline
      : prev?.sparkline;
  return {
    ...prev,
    ...incoming,
    ...(nextPrice !== undefined ? { price: nextPrice } : { price: undefined }),
    change_pct:
      incoming.change_pct !== undefined
        ? incoming.change_pct
        : prev?.change_pct,
    ...(nextSparkline !== undefined
      ? { sparkline: nextSparkline }
      : { sparkline: undefined }),
    ext_price:
      incoming.ext_price !== undefined
        ? incoming.ext_price
        : (prev?.ext_price ?? null),
    ext_change_pct:
      incoming.ext_change_pct !== undefined
        ? incoming.ext_change_pct
        : (prev?.ext_change_pct ?? null),
    market_session:
      incoming.market_session !== undefined
        ? incoming.market_session
        : prev?.market_session,
    bid: incoming.bid ?? prev?.bid ?? null,
    ask: incoming.ask ?? prev?.ask ?? null,
    bid_size: incoming.bid_size ?? prev?.bid_size ?? null,
    ask_size: incoming.ask_size ?? prev?.ask_size ?? null,
    quote_ts: incoming.quote_ts ?? prev?.quote_ts ?? null,
    volume: incoming.volume ?? prev?.volume,
    bar: incoming.bar ?? prev?.bar,
  };
}

function quotePatchFromFrame(frame: QuoteUpdateFrame): Partial<CachedQuote> {
  const patch: Partial<CachedQuote> = {};
  if (frame.price != null && frame.price > 0) patch.price = frame.price;
  if (frame.change_pct != null) patch.change_pct = frame.change_pct;
  if (frame.sparkline && frame.sparkline.length > 0) {
    patch.sparkline = frame.sparkline;
  }
  if (frame.ext_price !== undefined) patch.ext_price = frame.ext_price;
  if (frame.ext_change_pct !== undefined) {
    patch.ext_change_pct = frame.ext_change_pct;
  }
  if (frame.market_session !== undefined) {
    patch.market_session = frame.market_session;
  }
  if (frame.bid != null) patch.bid = frame.bid;
  if (frame.ask != null) patch.ask = frame.ask;
  if (frame.bid_size != null) patch.bid_size = frame.bid_size;
  if (frame.ask_size != null) patch.ask_size = frame.ask_size;
  if (frame.quote_ts !== undefined) patch.quote_ts = frame.quote_ts;
  if (frame.volume != null) patch.volume = frame.volume;
  if (frame.bar) patch.bar = frame.bar;
  return patch;
}

/**
 * Tab-level singleton multiplexer for `/ws/market`.
 *
 * Maintains ONE WebSocket connection shared by all frontend hooks, ref-counting
 * both `subscribe` and NBBO `quotes` replace-sets, coalescing bursts via
 * microtask, caching live quotes in memory for zero-round-trip symbol switches,
 * and guarding against StrictMode/switch churn with a close-grace timer.
 */
export class MarketWsMux {
  private readonly resolveUrl: () => string;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly reconnectMs: number;
  private readonly closeGraceMs: number;
  private readonly setTimeoutFn: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  private readonly scheduleMicrotaskFn: (fn: () => void) => void;

  private ws: SocketLike | null = null;
  private connected = false;
  private live = false;
  private readonly subscribers = new Set<SubscriberEntry>();
  private readonly symbolRefs = new Map<string, number>();
  private readonly quoteWatchRefs = new Map<string, number>();
  private sentSymbols: string[] | null = null;
  private sentQuoteWatch: string[] = [];
  private readonly quoteCache = new Map<string, CachedQuote>();
  private flushScheduled = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closeGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: MarketWsMuxOptions = {}) {
    const optUrl = options.url;
    this.resolveUrl =
      typeof optUrl === "function"
        ? optUrl
        : typeof optUrl === "string"
          ? () => optUrl
          : () => marketWsUrl();
    this.createSocket =
      options.createSocket ??
      ((url) => new WebSocket(url) as unknown as SocketLike);
    this.reconnectMs = options.reconnectMs ?? DEFAULT_RECONNECT_MS;
    this.closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
    this.setTimeoutFn =
      options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((id) => clearTimeout(id));
    this.scheduleMicrotaskFn =
      options.scheduleMicrotask ?? ((fn) => queueMicrotask(fn));
  }

  isConnected(): boolean {
    return this.connected;
  }

  isLive(): boolean {
    return this.live;
  }

  getCachedQuote(symbol: string): CachedQuote | undefined {
    const sym = normalizeSymbol(symbol);
    if (!sym) return undefined;
    return this.quoteCache.get(sym);
  }

  getSubscriberCount(): number {
    return this.subscribers.size;
  }

  subscribe(options: MuxSubscriberOptions): MuxHandle {
    const entry: SubscriberEntry = {
      active: true,
      symbols: normalizeSymbolSet(options.symbols),
      quoteWatch: normalizeSymbolSet(options.quoteWatch),
      allQuotes: Boolean(options.allQuotes),
      onQuotes: options.onQuotes,
      onQuote: options.onQuote,
      onBar: options.onBar,
      onMessage: options.onMessage,
      onOpen: options.onOpen,
      onClose: options.onClose,
    };

    this.subscribers.add(entry);
    for (const sym of entry.symbols) this.incRef(this.symbolRefs, sym);
    for (const sym of entry.quoteWatch) this.incRef(this.quoteWatchRefs, sym);

    if (this.closeGraceTimer !== null) {
      this.clearTimeoutFn(this.closeGraceTimer);
      this.closeGraceTimer = null;
    }

    this.ensureSocket();
    this.scheduleFlush();
    this.deliverCachedSnapshot(entry);

    return {
      setSymbols: (symbols) => {
        if (!entry.active) return;
        const next = normalizeSymbolSet(symbols);
        const added: string[] = [];
        for (const sym of next) {
          if (!entry.symbols.has(sym)) {
            added.push(sym);
            this.incRef(this.symbolRefs, sym);
          }
        }
        for (const sym of entry.symbols) {
          if (!next.has(sym)) {
            this.decRef(this.symbolRefs, sym);
          }
        }
        entry.symbols = next;
        this.scheduleFlush();
        if (added.length > 0) {
          this.deliverCachedSnapshot(entry, added);
        }
      },
      setQuoteWatch: (symbols) => {
        if (!entry.active) return;
        const next = normalizeSymbolSet(symbols);
        const added: string[] = [];
        for (const sym of next) {
          if (!entry.quoteWatch.has(sym)) {
            added.push(sym);
            this.incRef(this.quoteWatchRefs, sym);
          }
        }
        for (const sym of entry.quoteWatch) {
          if (!next.has(sym)) {
            this.decRef(this.quoteWatchRefs, sym);
          }
        }
        entry.quoteWatch = next;
        this.scheduleFlush();
        if (added.length > 0) {
          this.deliverCachedSnapshot(entry, added);
        }
      },
      unsubscribe: () => {
        if (!entry.active) return;
        entry.active = false;
        for (const sym of entry.symbols) this.decRef(this.symbolRefs, sym);
        for (const sym of entry.quoteWatch) {
          this.decRef(this.quoteWatchRefs, sym);
        }
        entry.symbols.clear();
        entry.quoteWatch.clear();
        this.subscribers.delete(entry);
        this.scheduleFlush();

        if (this.subscribers.size === 0 && this.closeGraceTimer === null) {
          this.closeGraceTimer = this.setTimeoutFn(() => {
            this.closeGraceTimer = null;
            if (this.subscribers.size === 0) {
              this.teardownSocket();
            }
          }, this.closeGraceMs);
        }
      },
    };
  }

  /** Immediately close any open socket and timers (intended for tests/cleanup). */
  dispose(): void {
    if (this.closeGraceTimer !== null) {
      this.clearTimeoutFn(this.closeGraceTimer);
      this.closeGraceTimer = null;
    }
    this.subscribers.clear();
    this.symbolRefs.clear();
    this.quoteWatchRefs.clear();
    this.teardownSocket();
  }

  private incRef(map: Map<string, number>, sym: string): void {
    map.set(sym, (map.get(sym) ?? 0) + 1);
  }

  private decRef(map: Map<string, number>, sym: string): void {
    const next = (map.get(sym) ?? 0) - 1;
    if (next <= 0) {
      map.delete(sym);
    } else {
      map.set(sym, next);
    }
  }

  private deliverCachedSnapshot(
    entry: SubscriberEntry,
    onlySymbols?: readonly string[],
  ): void {
    if (!entry.onQuotes || this.quoteCache.size === 0) return;
    const snap: Record<string, CachedQuote> = {};
    let hasAny = false;
    if (onlySymbols) {
      for (const sym of onlySymbols) {
        const cached = this.quoteCache.get(sym);
        if (cached) {
          snap[sym] = cached;
          hasAny = true;
        }
      }
    } else if (entry.allQuotes) {
      for (const [sym, cached] of this.quoteCache.entries()) {
        snap[sym] = cached;
        hasAny = true;
      }
    } else {
      for (const sym of entry.symbols) {
        const cached = this.quoteCache.get(sym);
        if (cached) {
          snap[sym] = cached;
          hasAny = true;
        }
      }
      for (const sym of entry.quoteWatch) {
        if (sym in snap) continue;
        const cached = this.quoteCache.get(sym);
        if (cached) {
          snap[sym] = cached;
          hasAny = true;
        }
      }
    }
    if (hasAny) {
      entry.onQuotes(snap, this.live);
    }
  }

  private ensureSocket(): void {
    if (this.ws !== null || this.reconnectTimer !== null) return;
    if (this.subscribers.size === 0) return;

    const socket = this.createSocket(this.resolveUrl());
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.connected = true;
      this.live = true;
      this.sentSymbols = null;
      this.sentQuoteWatch = [];

      const syms = sortedKeys(this.symbolRefs);
      if (syms.length > 0) {
        socket.send(JSON.stringify({ action: "subscribe", symbols: syms }));
      }
      this.sentSymbols = syms;

      const watch = sortedKeys(this.quoteWatchRefs);
      if (watch.length > 0) {
        socket.send(JSON.stringify({ action: "quotes", symbols: watch }));
        this.sentQuoteWatch = watch;
      }

      for (const sub of [...this.subscribers]) {
        if (sub.active) sub.onOpen?.();
      }
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      this.handleMessage(event.data);
    };

    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.connected = false;
      this.live = false;
      this.sentSymbols = null;
      this.sentQuoteWatch = [];
      this.quoteCache.clear();

      for (const sub of [...this.subscribers]) {
        if (sub.active) sub.onClose?.();
      }

      if (this.subscribers.size > 0) {
        this.reconnectTimer = this.setTimeoutFn(() => {
          this.reconnectTimer = null;
          this.ensureSocket();
        }, this.reconnectMs);
      } else if (this.closeGraceTimer !== null) {
        this.clearTimeoutFn(this.closeGraceTimer);
        this.closeGraceTimer = null;
      }
    };

    socket.onerror = () => {
      if (this.ws !== socket) return;
      socket.close();
    };
  }

  private teardownSocket(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    this.ws = null;
    this.connected = false;
    this.live = false;
    this.sentSymbols = null;
    this.sentQuoteWatch = [];
    this.quoteCache.clear();
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.scheduleMicrotaskFn(() => {
      this.flushScheduled = false;
      this.flushSubscriptions();
    });
  }

  private flushSubscriptions(): void {
    // Evict cached quotes for symbols no longer watched by any subscriber.
    for (const sym of [...this.quoteCache.keys()]) {
      if (!this.symbolRefs.has(sym) && !this.quoteWatchRefs.has(sym)) {
        this.quoteCache.delete(sym);
      }
    }

    const socket = this.ws;
    if (!socket || socket.readyState !== WS_OPEN || !this.connected) return;

    const nextSymbols = sortedKeys(this.symbolRefs);
    if (!arraysEqual(this.sentSymbols, nextSymbols)) {
      socket.send(
        JSON.stringify({ action: "subscribe", symbols: nextSymbols }),
      );
      this.sentSymbols = nextSymbols;
    }

    const nextWatch = sortedKeys(this.quoteWatchRefs);
    if (!arraysEqual(this.sentQuoteWatch, nextWatch)) {
      // Only send empty `quotes` when transitioning from non-empty back to empty.
      if (nextWatch.length > 0 || this.sentQuoteWatch.length > 0) {
        socket.send(JSON.stringify({ action: "quotes", symbols: nextWatch }));
        this.sentQuoteWatch = nextWatch;
      }
    }
  }

  private handleMessage(rawData: unknown): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(rawData)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const type = msg.type;

    if (
      type === "quotes" &&
      msg.quotes &&
      typeof msg.quotes === "object" &&
      !Array.isArray(msg.quotes)
    ) {
      const isLive = Boolean(msg.live);
      this.live = isLive;
      const incoming = msg.quotes as Record<string, CachedQuote>;
      const updated: Record<string, CachedQuote> = {};
      for (const [rawSym, quote] of Object.entries(incoming)) {
        const sym = normalizeSymbol(rawSym);
        if (!sym || !quote || typeof quote !== "object") continue;
        const merged = mergeCachedQuote(this.quoteCache.get(sym), quote);
        if (this.symbolRefs.has(sym) || this.quoteWatchRefs.has(sym)) {
          this.quoteCache.set(sym, merged);
        }
        updated[sym] = merged;
      }

      const updatedSyms = Object.keys(updated);
      if (updatedSyms.length > 0) {
        for (const sub of [...this.subscribers]) {
          if (!sub.active || !sub.onQuotes) continue;
          if (sub.allQuotes) {
            sub.onQuotes(updated, isLive);
            continue;
          }
          let filtered: Record<string, CachedQuote> | null = null;
          for (const sym of updatedSyms) {
            if (sub.symbols.has(sym) || sub.quoteWatch.has(sym)) {
              filtered ??= {};
              filtered[sym] = updated[sym];
            }
          }
          if (filtered) {
            sub.onQuotes(filtered, isLive);
          }
        }
      }
    } else if (type === "quote" && typeof msg.symbol === "string") {
      const sym = normalizeSymbol(msg.symbol);
      if (sym) {
        this.live = true;
        const frame = { ...msg, symbol: sym } as QuoteUpdateFrame;
        const merged = mergeCachedQuote(
          this.quoteCache.get(sym),
          quotePatchFromFrame(frame),
        );
        if (this.symbolRefs.has(sym) || this.quoteWatchRefs.has(sym)) {
          this.quoteCache.set(sym, merged);
        }

        for (const sub of [...this.subscribers]) {
          if (!sub.active || !sub.onQuote) continue;
          if (sub.allQuotes || sub.symbols.has(sym) || sub.quoteWatch.has(sym)) {
            sub.onQuote(sym, frame, merged);
          }
        }
      }
    } else if (type === "bar" && typeof msg.symbol === "string") {
      const sym = normalizeSymbol(msg.symbol);
      const bar = msg as unknown as BarFrame;
      if (sym && typeof bar.time === "number") {
        for (const sub of [...this.subscribers]) {
          if (!sub.active || !sub.onBar) continue;
          if (sub.allQuotes || sub.symbols.has(sym)) {
            sub.onBar(sym, bar);
          }
        }
      }
    }

    for (const sub of [...this.subscribers]) {
      if (sub.active && sub.onMessage) {
        sub.onMessage(msg);
      }
    }
  }
}

let singleton: MarketWsMux | null = null;

export function getMarketWsMux(): MarketWsMux {
  singleton ??= new MarketWsMux();
  return singleton;
}
