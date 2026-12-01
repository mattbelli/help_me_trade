import { useAuth } from '@/auth/auth-context';
import { focusManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';

import {
  approveProposal,
  createPriceAlert,
  deleteChatSession,
  deletePriceAlert,
  listChatSessions,
  pinChatSession,
  getBars,
  getDayPnl,
  getEarningsHistory,
  getHealth,
  getOptionsFlow,
  getPendingProposals,
  getPerformanceDashboard,
  getPortfolioHistory,
  getPriceAlerts,
  getRecentAlerts,
  getReport,
  getResearch,
  getSchwabAccounts,
  getSchwabEquityCurve,
  getSnapshot,
  getWatchlistMarket,
  getWatchlists,
  listApprovalDevices,
  rejectProposal,
  searchSymbols,
  getSettings,
  getStrategies,
  getTicker,
  updateSettings,
  updateStrategy,
  updateWatchlistSymbols,
} from './endpoints';
import type {
  OptionsFlowOrder,
  PortfolioRange,
  WatchlistMarket,
  WatchlistQuote,
  WatchlistsState,
} from './types';

function useAuthenticated(enabled = true) {
  const { token, isLoading } = useAuth();
  return { enabled: enabled && !isLoading && token !== null };
}

/**
 * Tab-gated polling. Pager surfaces stay mounted, so a query can't stop
 * polling by unmounting — the visible tab passes poll=true, the rest false.
 *
 * Deliberately NOT RQ's `refetchInterval`: flipping it false→6000 failed to
 * reschedule on device (verified via serv access logs 2026-07-10 — the
 * resume refetch fired but no interval followed), so we own the timer. A
 * plain effect keyed on `poll` re-runs by React's contract: on flip-on it
 * refetches immediately (the catch-up) and starts a 6s interval; on flip-off
 * the cleanup kills it. Ticks skip while backgrounded via the same
 * focusManager gate RQ's own intervals use (wired to AppState in _layout).
 */
function usePollWhile(poll: boolean, refetch: () => unknown, intervalMs = 6_000) {
  const prev = useRef(poll);
  useEffect(() => {
    const was = prev.current;
    prev.current = poll;
    if (!poll) return;
    // Catch up on re-entry (poll was off), but not on a poll-on mount — the
    // query's initial fetch is already in flight there.
    if (!was) void refetch();
    const id = setInterval(() => {
      if (focusManager.isFocused()) void refetch();
    }, intervalMs);
    return () => clearInterval(id);
  }, [poll, refetch, intervalMs]);
}

export function useSnapshot(opts?: { poll?: boolean }) {
  const poll = opts?.poll ?? true;
  const { enabled } = useAuthenticated();

  const query = useQuery({
    queryKey: ['snapshot'],
    queryFn: getSnapshot,
    enabled,
    staleTime: 4_000,
  });
  usePollWhile(poll && enabled, query.refetch);
  return query;
}

export function usePortfolioHistory(
  range: PortfolioRange,
  accountId?: string,
  opts?: { poll?: boolean; enabled?: boolean },
) {
  const poll = opts?.poll ?? false;
  const { enabled } = useAuthenticated(opts?.enabled ?? true);

  const query = useQuery({
    queryKey: ['portfolio-history', accountId ?? 'broker', range],
    queryFn: () => getPortfolioHistory(range, accountId),
    enabled,
    staleTime: 10_000,
  });
  // 15s keeps the headline delta and pills in step with the 6s snapshot poll
  // without hammering the (cheap, SQL-only) scoped endpoint.
  usePollWhile(poll && enabled, query.refetch, 15_000);
  return query;
}

export function useSchwabAccounts(opts?: { poll?: boolean }) {
  const poll = opts?.poll ?? true;
  const { enabled } = useAuthenticated();

  const query = useQuery({
    queryKey: ['schwab-accounts'],
    queryFn: () => getSchwabAccounts(),
    enabled,
    staleTime: 20_000,
  });
  usePollWhile(poll && enabled, query.refetch, 30_000);
  return query;
}

export function useSchwabEquityCurve(
  accountId: string | undefined,
  range: PortfolioRange,
  opts?: { poll?: boolean; enabled?: boolean },
) {
  const poll = opts?.poll ?? false;
  const { enabled } = useAuthenticated(opts?.enabled ?? true);

  const query = useQuery({
    queryKey: ['schwab-equity', accountId ?? 'all_real', range],
    queryFn: () => getSchwabEquityCurve(accountId, range),
    enabled,
    staleTime: 60_000,
  });
  usePollWhile(poll && enabled, query.refetch, 60_000);
  return query;
}

export function useDayPnl(
  accountId: string,
  opts?: { poll?: boolean; enabled?: boolean },
) {
  const poll = opts?.poll ?? true;
  const { enabled } = useAuthenticated(opts?.enabled ?? true);

  const query = useQuery({
    queryKey: ['day-pnl', accountId],
    queryFn: () => getDayPnl(accountId),
    enabled: enabled && Boolean(accountId),
    staleTime: 4_000,
  });
  usePollWhile(poll && enabled && Boolean(accountId), query.refetch);
  return query;
}

export function usePerformanceDashboard(
  accountId: string,
  fromDate: string | undefined,
  toDate: string,
  opts: { poll: boolean; enabled?: boolean },
) {
  const { enabled } = useAuthenticated(opts.enabled ?? true);
  const query = useQuery({
    queryKey: ['performance', accountId, fromDate ?? 'all', toDate],
    queryFn: () => getPerformanceDashboard(accountId, fromDate, toDate),
    enabled,
    staleTime: 20_000,
  });
  usePollWhile(opts.poll && enabled, query.refetch, 30_000);
  return query;
}

export function useOptionsFlow(
  symbol: string,
  order: OptionsFlowOrder,
  opts?: { poll?: boolean; enabled?: boolean; limit?: number },
) {
  const poll = opts?.poll ?? true;
  const limit = opts?.limit ?? 100;
  const { enabled } = useAuthenticated(opts?.enabled ?? true);
  const sym = symbol.trim().toUpperCase();

  const query = useQuery({
    queryKey: ['options-flow', sym, order, limit],
    queryFn: () => getOptionsFlow({ symbol: sym, order, limit }),
    enabled: enabled && Boolean(sym),
    staleTime: 3_000,
  });
  // 5s matches the web flow widget — local SQLite, cheap.
  usePollWhile(poll && enabled && Boolean(sym), query.refetch, 5_000);
  return query;
}

// Saved watchlists (shared with web). Which list the phone SHOWS is
// device-local (features/watchlist/use-selected-watchlist) — all symbol edits
// go through the per-list PUT below, never the active-list endpoints.
export function useWatchlists() {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['watchlists'],
    queryFn: getWatchlists,
    enabled,
    staleTime: 60_000,
    // Track list edits made on other devices while the app stays foregrounded
    // (focus refetch only covers background→foreground) — the WS subscription
    // is derived from this data, so a stale list means stale streaming symbols.
    refetchInterval: 30_000,
  });
}

export function useReorderWatchlist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, symbols }: { id: string; symbols: string[] }) => updateWatchlistSymbols(id, symbols),
    onSuccess: (data: WatchlistsState) => {
      qc.setQueryData(['watchlists'], data);
    },
  });
}

export function useSymbolSearch(query: string) {
  const { enabled } = useAuthenticated();
  const q = query.trim();
  return useQuery({
    queryKey: ['symbol-search', q],
    queryFn: () => searchSymbols(q),
    enabled: enabled && q.length >= 1,
    staleTime: 60_000,
  });
}

export function useWatchlistMarket(symbols: string[] | undefined, opts?: { poll?: boolean }) {
  const poll = opts?.poll ?? true;
  const { enabled } = useAuthenticated();
  const qc = useQueryClient();
  const symbolsKey = symbols?.slice().sort().join(',') ?? '';

  const query = useQuery({
    queryKey: ['watchlist-market', symbolsKey],
    queryFn: async () => {
      const data = await getWatchlistMarket(symbols);
      const prev = qc.getQueryData<WatchlistMarket>(['watchlist-market', symbolsKey]);
      return { ...data, quotes: { ...prev?.quotes, ...data.quotes } };
    },
    enabled: enabled && Boolean(symbolsKey),
    staleTime: 4_000,
    // Show instantly from any already-cached watchlist-market entry (e.g. the
    // full watchlist) while the fresh single-symbol fetch lands — so tapping a
    // ticker doesn't blank the price.
    placeholderData: () => {
      if (!symbols?.length) return undefined;
      const caches = qc.getQueriesData<WatchlistMarket>({ queryKey: ['watchlist-market'] });
      const quotes: Record<string, WatchlistQuote> = {};
      for (const sym of symbols) {
        for (const [, data] of caches) {
          const q = data?.quotes?.[sym];
          if (q) {
            quotes[sym] = q;
            break;
          }
        }
      }
      return Object.keys(quotes).length ? { quotes } : undefined;
    },
  });
  usePollWhile(poll && enabled && Boolean(symbolsKey), query.refetch);
  return query;
}

// Focus-resume / WS-reconnect fresh window for bar queries: when the app returns
// to foreground or the market WS reconnects, bypass the server's 3-10m
// _BARS_CACHE TTL (server enforces its own 5s anti-storm floor). Subscribed at
// module load so it runs before React Query's own focus observers trigger.
let barsFreshUntilMs = 0;
let lastFocusState = focusManager.isFocused();
focusManager.subscribe((focused) => {
  const isFocused = focused ?? true;
  if (isFocused && !lastFocusState) {
    barsFreshUntilMs = Math.max(barsFreshUntilMs, Date.now() + 2_000);
  }
  lastFocusState = isFocused;
});

export function markBarsNeedFresh(windowMs = 2_000): void {
  barsFreshUntilMs = Math.max(barsFreshUntilMs, Date.now() + windowMs);
}

export function useBars(symbol: string, timeframe = '1Day', limit = 300) {
  const { enabled } = useAuthenticated();
  const freshNextRef = useRef(false);

  const query = useQuery({
    queryKey: ['bars', symbol, timeframe, limit],
    queryFn: () => {
      const fresh = freshNextRef.current || Date.now() < barsFreshUntilMs;
      freshNextRef.current = false;
      return getBars(symbol, timeframe, limit, fresh ? { fresh: true } : undefined);
    },
    enabled: enabled && Boolean(symbol),
    staleTime: 60_000,
    // Live frames move the forming candle; this reconciles sealed bars with
    // the vendor (the futures stream skips ticks, so live wicks run short).
    refetchInterval: timeframe === '1Day' || timeframe === '1Week' ? 300_000 : 60_000,
    // A backgrounded app's socket is suspended, so every minute spent in
    // another app is missing from the live fold — refetch the moment we're
    // foreground again (focusManager is wired to AppState in _layout).
    refetchOnWindowFocus: 'always',
  });

  const refetch = query.refetch;
  const refetchFresh = useCallback(() => {
    if (!enabled || !symbol) return Promise.resolve(undefined);
    freshNextRef.current = true;
    return refetch();
  }, [enabled, symbol, refetch]);

  return { ...query, refetchFresh };
}

export function useEarningsHistory(symbol: string, n = 6, enabledOverride = true) {
  const { enabled } = useAuthenticated();

  return useQuery({
    queryKey: ['earnings-history', symbol, n],
    queryFn: () => getEarningsHistory(symbol, n),
    enabled: enabled && enabledOverride && Boolean(symbol),
    staleTime: 60 * 60_000, // EPS history is quarterly — cache an hour
  });
}

export function useTicker(symbol: string, enabledOverride = true) {
  const { enabled } = useAuthenticated();

  return useQuery({
    queryKey: ['ticker', symbol],
    queryFn: () => getTicker(symbol),
    enabled: enabled && enabledOverride && Boolean(symbol),
    staleTime: 10 * 60_000, // profile/metrics are server-cached ~24h, news ~15min
  });
}

export function usePendingProposals() {
  const { enabled } = useAuthenticated();

  return useQuery({
    queryKey: ['proposals', 'pending'],
    queryFn: getPendingProposals,
    enabled,
    refetchInterval: 10_000,
    staleTime: 8_000,
  });
}

export function useApprovalDevices() {
  return useQuery({
    queryKey: ['approval-devices'],
    queryFn: listApprovalDevices,
    ...useAuthenticated(),
  });
}

export function useHealth() {
  return useQuery({
    queryKey: ['health'],
    queryFn: getHealth,
    refetchInterval: 30_000,
  });
}

export function useSettings() {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['settings'],
    queryFn: getSettings,
    enabled,
    staleTime: 60_000,
  });
}

export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Record<string, unknown>) => updateSettings(patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
  });
}

export function useStrategies() {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['strategies'],
    queryFn: getStrategies,
    enabled,
    staleTime: 60_000,
  });
}

export function useUpdateStrategy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Record<string, unknown> }) =>
      updateStrategy(id, patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['strategies'] });
    },
  });
}

export function useRecentAlerts() {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['alerts', 'recent'],
    queryFn: getRecentAlerts,
    enabled,
    refetchInterval: 15_000,
    staleTime: 12_000,
  });
}

export function useReport(id: string) {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['report', id],
    queryFn: () => getReport(id),
    enabled: enabled && !!id,
    staleTime: 5 * 60_000,
  });
}

export function useResearch(id: string) {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['research', id],
    queryFn: () => getResearch(id),
    enabled: enabled && !!id,
    staleTime: 5 * 60_000,
  });
}

export function usePriceAlerts(symbol?: string) {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['price-alerts', symbol ?? 'all'],
    queryFn: () => getPriceAlerts(symbol),
    enabled,
    staleTime: 30_000,
    // Socket invalidations make normal cross-device sync immediate. Always
    // reconcile on navigation/cold start, with a small fallback poll for a
    // direct deep link where the cockpit's shared market socket is not mounted.
    refetchOnMount: 'always',
    refetchInterval: 20_000,
  });
}

export function useCreatePriceAlert() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createPriceAlert,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['price-alerts'] }),
  });
}

export function useDeletePriceAlert() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deletePriceAlert,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['price-alerts'] }),
  });
}

export function useChatSessions() {
  const { enabled } = useAuthenticated();
  return useQuery({
    queryKey: ['chat-sessions'],
    queryFn: () => listChatSessions(),
    enabled,
    staleTime: 10_000,
  });
}

export function usePinChatSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) => pinChatSession(id, pinned),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['chat-sessions'] });
    },
  });
}

export function useDeleteChatSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteChatSession(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['chat-sessions'] });
    },
  });
}

export function useApproveProposal() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      id,
      payloadHash,
    }: {
      id: string;
      payloadHash: string;
    }) => approveProposal(id, payloadHash),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['proposals', 'pending'] }),
        queryClient.invalidateQueries({ queryKey: ['snapshot'] }),
      ]);
    },
  });
}

export function useRejectProposal() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => rejectProposal(id),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['proposals', 'pending'] }),
        queryClient.invalidateQueries({ queryKey: ['snapshot'] }),
      ]);
    },
  });
}
