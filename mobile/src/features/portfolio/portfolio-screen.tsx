/**
 * Portfolio — the main surface. One account-scope dropdown (All · per-account ·
 * Schwab) drives EVERYTHING below it: headline value + range delta, the equity
 * curve, the range-scoped P&L pills, and holdings. Paper (Alpaca) and real
 * (Schwab) are never blended — same firewall as the web toolbar.
 *
 * 1D realized comes from GET /api/performance/day-pnl (calendar attribution,
 * ET-day). Longer Schwab ranges sum the same daily calendar rows. The inline
 * chart/calendar switch retains the account; equity and realized are labelled
 * separately because deposits and open holdings also affect equity.
 *
 * No entering animations on this scroll content — they were replaying on the
 * refetch and flicking the scroll. Values use tabular-nums so refreshes don't
 * shift layout. FlashList header holds the glance; positions are the list.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshControl, View } from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import Animated, { FadeInDown } from 'react-native-reanimated';

import {
  useDayPnl,
  usePendingProposals,
  usePerformanceDashboard,
  usePortfolioHistory,
  useSchwabAccounts,
  useSchwabEquityCurve,
  useSnapshot,
} from '@/api/queries';
import type {
  BrokerSnapshot,
  PortfolioRange,
  Position,
  SchwabAccount,
  Snapshot,
} from '@/api/types';
import {
  Card,
  Delta,
  EmptyState,
  ErrorState,
  Eyebrow,
  Money,
  PageHeading,
  Pct,
  PressableScale,
  Row,
  Screen,
  Segmented,
  Skeleton,
  Stack,
  Text,
} from '@/components/ui';
import { Icon } from '@/components/ui/icon';
import { EquityScrub } from '@/features/portfolio/equity-scrub';
import { mapSchwabEquityPoints } from './schwab-history';
import { TradingCalendar } from './trading-calendar';
import { dailyPnlAmount, etDate, isCashFlow, rangeStart } from './pnl-data';
import { usePullRefresh } from '@/hooks/use-pull-refresh';
import { symbolRoute } from '@/lib/symbol-route';
import { useNav } from '@/state/nav';
import { hairline, radius, spacing, useColors } from '@/theme';

const RANGES: PortfolioRange[] = ['1D', '1W', '1M', '1Y', 'ALL'];
/** Default = paper aggregate (never mixes Schwab). */
const DEFAULT_SCOPE = 'all_paper';

type AccountScope = string;

interface PositionRow {
  key: string;
  position: Position;
}

interface ScopeOption {
  id: AccountScope;
  label: string;
  group: 'paper' | 'real';
}

export function PortfolioScreen() {
  const colors = useColors();
  const { openInbox, activeTab } = useNav();
  const [range, setRange] = useState<PortfolioRange>('1D');
  const [accountScope, setAccountScope] = useState<AccountScope>(DEFAULT_SCOPE);
  const [menuOpen, setMenuOpen] = useState(false);
  const [view, setView] = useState<'chart' | 'calendar'>('chart');
  const queryClient = useQueryClient();

  // Pager keeps every surface mounted, so gate the polls to the visible tab
  // (refetch-on-resume covers freshness when swiping back).
  const focused = activeTab === 'home';
  const snapshot = useSnapshot({ poll: focused });
  const schwab = useSchwabAccounts({ poll: focused });

  const paperSnapshots = useMemo(
    () => (snapshot.data?.snapshots ?? []).filter((s) => s.money_type !== 'real'),
    [snapshot.data?.snapshots],
  );
  const realAccounts = useMemo(
    () => schwab.data?.authenticated ? (schwab.data.accounts ?? []) : [],
    [schwab.data],
  );
  const realSummary = schwab.data?.totals;

  const scopeOptions = useMemo(
    () => buildScopeOptions(paperSnapshots, realAccounts),
    [paperSnapshots, realAccounts],
  );
  const showSelector = scopeOptions.length > 1 || accountScope !== DEFAULT_SCOPE;

  // Preserve the choice through disconnects; never silently switch to paper.
  const effectiveScope = accountScope;
  const isReal = isRealScope(effectiveScope);

  const selectedPaper =
    !isReal && effectiveScope !== DEFAULT_SCOPE
      ? paperSnapshots.find((s) => accountKey(s) === effectiveScope)
      : undefined;
  const selectedReal = isReal
    ? effectiveScope === 'all_real'
      ? undefined
      : realAccounts.find((a) => a.id === effectiveScope)
    : undefined;

  const paperHistory = usePortfolioHistory(range, isReal ? undefined : effectiveScope, {
    poll: focused && !isReal,
    enabled: !isReal,
  });
  const schwabHistory = useSchwabEquityCurve(
    effectiveScope === 'all_real' ? undefined : effectiveScope,
    range,
    { poll: focused && isReal, enabled: isReal },
  );
  // Ledger ET-day realized — scopes to All / acct_* / all_real / schwab_*.
  // Used for the 1D headline + realized pill (not equity-curve MTM / broker day_pl).
  const dayPnlQ = useDayPnl(effectiveScope, { poll: focused });
  const today = etDate();
  const realizedQ = usePerformanceDashboard(effectiveScope, rangeStart(range, today), today, {
    poll: focused && isReal && range !== '1D',
    enabled: isReal && range !== '1D',
  });

  const pending = usePendingProposals();
  const pendingCount = pending.data?.proposals.length ?? 0;

  const { refreshing, onRefresh } = usePullRefresh(() =>
    Promise.all([
      snapshot.refetch(),
      schwab.refetch(),
      dayPnlQ.refetch(),
      queryClient.invalidateQueries({ queryKey: ['performance', effectiveScope] }),
      isReal ? schwabHistory.refetch() : paperHistory.refetch(),
    ]),
  );

  const summary = snapshot.data?.all_accounts_summary;
  const account = snapshot.data?.account;

  let value = 0;
  let cash = 0;
  let unrealizedLive = 0;
  let moneyPillLabel = 'buying power';
  let moneyPillValue = 0;

  if (isReal) {
    if (selectedReal) {
      value = selectedReal.liquidation_value;
      cash = selectedReal.cash;
      unrealizedLive = selectedReal.unrealized_pl;
      moneyPillValue = selectedReal.long_market_value;
    } else {
      value = realSummary?.liquidation_value ?? 0;
      cash = realSummary?.cash ?? 0;
      unrealizedLive = realSummary?.unrealized_pl ?? 0;
      moneyPillValue = realSummary?.long_market_value ?? 0;
    }
    moneyPillLabel = 'invested';
  } else if (selectedPaper) {
    value = selectedPaper.account.portfolio_value;
    cash = selectedPaper.account.cash;
    moneyPillValue = selectedPaper.account.buying_power;
    unrealizedLive = selectedPaper.positions.reduce((sum, p) => sum + p.unrealized_pl, 0);
  } else {
    value = summary?.portfolio_value ?? account?.portfolio_value ?? 0;
    cash = summary?.cash ?? account?.cash ?? 0;
    moneyPillValue = summary?.buying_power ?? account?.buying_power ?? 0;
    unrealizedLive = summary?.unrealized_pl ?? 0;
  }

  const schwabPoints = useMemo(
    () => (isReal ? mapSchwabEquityPoints(schwabHistory.data?.points ?? []) : []),
    [isReal, schwabHistory.data?.points],
  );

  const win = isReal ? null : paperHistory.data;
  const points = isReal ? schwabPoints : (win?.points ?? []);
  const historyLoading = isReal
    ? schwabHistory.isLoading && schwabPoints.length === 0
    : paperHistory.isLoading && !win;

  // has_activity false → 0 (matches web toolbar / calendar).
  const ledgerDayPnl = dayPnlQ.data?.has_activity ? (dayPnlQ.data.day_pnl ?? 0) : 0;
  const dayPnlReady = dayPnlQ.data !== undefined && !dayPnlQ.data.scope_fallback;
  const rangeReady = realizedQ.data !== undefined && !realizedQ.data.scope_fallback;
  const pnlUnavailable = range === '1D' ? !dayPnlReady : isReal ? !rangeReady : !win;
  const pnlError = range === '1D' ? dayPnlQ.isError : isReal ? realizedQ.isError : paperHistory.isError;
  const pnlApprox = range === '1D' ? dayPnlQ.data?.avg_approx : isReal && realizedQ.data?.daily_realized.some((d) => d.avg_approx);
  const pnlCashFlow = range === '1D' ? dayPnlQ.data?.cash_flow_fallback : isReal && realizedQ.data?.daily_realized.some(isCashFlow);
  const realUnavailable = isReal && (!schwab.data?.authenticated || (effectiveScope === 'all_real' ? realAccounts.length === 0 : !selectedReal));

  let change = 0;
  let changePct = 0;
  let realized = 0;
  let unrealizedChange = 0;
  if (range === '1D') {
    change = ledgerDayPnl;
    realized = ledgerDayPnl;
    unrealizedChange = isReal ? unrealizedLive : (win?.unrealized_change ?? unrealizedLive);
  } else if (isReal) {
    // Calendar attribution, including partial closes; equity also includes transfers.
    realized = realizedQ.data?.daily_realized.reduce((sum, day) => sum + dailyPnlAmount(day), 0) ?? 0;
    change = realized;
    unrealizedChange = unrealizedLive;
  } else {
    change = win?.change ?? 0;
    changePct = win?.start_equity ? (change / win.start_equity) * 100 : 0;
    realized = win?.realized ?? 0;
    unrealizedChange = win?.unrealized_change ?? 0;
  }

  const rangeLabel = range === '1D' ? 'today' : range.toLowerCase();
  const scopeLabel =
    scopeOptions.find((o) => o.id === effectiveScope)?.label ??
    (isReal ? 'Schwab' : 'All');
  const deltaLoading =
    range === '1D' ? dayPnlQ.isLoading && !dayPnlReady : isReal ? realizedQ.isLoading : historyLoading;

  const positions = useMemo(() => {
    if (isReal) {
      return collectRealPositions(realAccounts, effectiveScope);
    }
    return snapshot.data ? collectPaperPositions(snapshot.data, paperSnapshots, effectiveScope) : [];
  }, [isReal, realAccounts, effectiveScope, snapshot.data, paperSnapshots]);

  const selectScope = (id: AccountScope) => {
    setAccountScope(id);
    setMenuOpen(false);
  };

  if (snapshot.isError && !isReal) {
    return (
      <Screen>
        <View style={{ flex: 1, paddingTop: spacing['4xl'], paddingHorizontal: spacing.xl }}>
          <ErrorState onRetry={snapshot.refetch} />
        </View>
      </Screen>
    );
  }

  return (
    <Screen>
      <FlashList
        data={positions}
        keyExtractor={(item) => item.key}
        contentContainerStyle={{ paddingHorizontal: spacing.xl, paddingBottom: 110 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />
        }
        ListHeaderComponent={
          <Stack gap={spacing.xl} style={{ paddingTop: spacing.sm, paddingBottom: spacing.lg }}>
            {/* Page header + account scope under the title */}
            <Stack gap={spacing.sm}>
              <PageHeading title="portfolio" />
              {showSelector ? (
                <PressableScale
                  onPress={() => setMenuOpen((o) => !o)}
                  haptic
                  style={{ alignSelf: 'flex-start' }}
                >
                  <Row
                    gap={4}
                    align="center"
                    style={{
                      paddingHorizontal: spacing.sm,
                      paddingVertical: 3,
                      borderRadius: 6,
                      backgroundColor: colors.surface,
                      borderWidth: hairline,
                      borderColor: colors.border,
                    }}
                  >
                    <Text variant="caption" style={{ color: colors.text }}>
                      {scopeLabel}
                    </Text>
                    <Icon
                      name={menuOpen ? 'chevron-up' : 'chevron-down'}
                      size={13}
                      color={colors.textMuted}
                    />
                  </Row>
                </PressableScale>
              ) : null}
              {menuOpen && showSelector ? (
                <AccountScopeMenu
                  options={scopeOptions}
                  selectedId={effectiveScope}
                  onSelect={selectScope}
                />
              ) : null}
            </Stack>

            {/* Value + range delta */}
            <Stack gap={spacing.xs}>
              <Eyebrow>
                {effectiveScope === DEFAULT_SCOPE
                  ? 'portfolio value'
                  : `${scopeLabel} · value`}
              </Eyebrow>
              {snapshot.isLoading && !isReal ? (
                <Skeleton height={44} width="65%" />
              ) : isReal && schwab.isLoading && !schwab.data ? (
                <Skeleton height={44} width="65%" />
              ) : realUnavailable ? (
                <Text variant="body" color="warning">Schwab balance unavailable</Text>
              ) : (
                <Text variant="display">{usd0(value)}</Text>
              )}
              {deltaLoading ? (
                <Skeleton height={18} width={160} />
              ) : pnlUnavailable ? (
                <Text variant="caption" color="warning">P&L unavailable · pull to refresh</Text>
              ) : (
                <Row gap={spacing.sm} align="baseline">
                  <Delta value={change} size="sm" />
                  {!isReal && range !== '1D' ? <Pct value={changePct} signed pnl size="sm" /> : null}
                  <Eyebrow>{range === '1D' || isReal ? `${pnlCashFlow ? 'cash flow' : 'realized'} · ${rangeLabel}` : rangeLabel}</Eyebrow>
                </Row>
              )}
            </Stack>

            {pnlError && !pnlUnavailable ? <Text variant="caption" color="warning">P&L refresh failed · showing last loaded values</Text> : null}
            {pnlApprox ? <Text variant="caption" color="warning">Realized P&L is approximate where cost basis is incomplete.</Text> : null}
            {isReal && (schwab.isError || schwab.data?.error || schwab.data?.stale || realUnavailable) ? (
              <Text variant="caption" color="warning">{realUnavailable ? 'Schwab is unavailable. Your account selection is preserved.' : 'Schwab balances may be stale · pull to retry'}</Text>
            ) : isReal && schwab.data?.fetched_at ? (
              <Text variant="caption" color="textFaint">Balances updated {new Date(schwab.data.fetched_at * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · cached up to 2 min</Text>
            ) : null}
            <Segmented options={[{ key: 'chart', label: 'chart' }, { key: 'calendar', label: 'calendar' }]} value={view} onChange={setView} />
            {view === 'calendar' ? <TradingCalendar accountId={effectiveScope} focused={focused} /> : <>
            {/* Equity curve (long-press to scrub) + range row */}
            {historyLoading ? (
              <Skeleton height={144} />
            ) : points.length > 1 ? (
              <EquityScrub points={points} height={144} daily={isReal} />
            ) : (
              <View style={{ height: 144, alignItems: 'center', justifyContent: 'center' }}>
                <Text variant="caption" color="textFaint">
                  {isReal && !schwab.data?.authenticated
                    ? 'Schwab not connected'
                    : points.length === 1 ? 'One recorded balance · more history needed for a line' : `No history for ${range}`}
                </Text>
              </View>
            )}
            <Row gap={spacing.xs}>
              {RANGES.map((r) => {
                const active = r === range;
                return (
                  <PressableScale key={r} onPress={() => setRange(r)} haptic>
                    <View
                      style={{
                        paddingHorizontal: spacing.md,
                        paddingVertical: spacing.sm,
                        borderRadius: radius.pill,
                        backgroundColor: active ? colors.accentWash : 'transparent',
                      }}
                    >
                      <Text
                        variant="label"
                        upper
                        style={{ color: active ? colors.accent : colors.textMuted }}
                      >
                        {r}
                      </Text>
                    </View>
                  </PressableScale>
                );
              })}
            </Row>

            {isReal ? <Text variant="caption" color="textFaint">
              Daily account value{schwabHistory.data?.history_start ? ` · recorded since ${schwabHistory.data.history_start}` : ''}. Includes holdings and cash transfers.
              {range === '1D' ? ' Latest two recorded balances.' : ''}
            </Text> : null}
            {isReal && schwabHistory.data?.stale ? <Text variant="caption" color="warning">Account history is showing saved balances while Schwab refresh is unavailable.</Text> : null}
            {(isReal ? schwabHistory.isError : paperHistory.isError) ? <Text variant="caption" color="warning">Equity history could not refresh.</Text> : null}
            {/* Realized is ledger-backed for every Schwab range. */}
            <Stack gap={spacing.sm}>
              <Row gap={spacing.sm}>
                <StatPill
                  label={`${pnlCashFlow ? 'cash flow' : 'realized'} · ${rangeLabel}`}
                  loading={
                    range === '1D'
                      ? dayPnlQ.isLoading && !dayPnlReady
                      : isReal ? realizedQ.isLoading : historyLoading
                  }
                >
                  {pnlUnavailable ? <Text variant="caption" color="textMuted">Unavailable</Text> : <Delta value={realized} size="sm" />}
                </StatPill>
                <StatPill
                  label={isReal ? 'unrealized' : `unrealized · ${rangeLabel}`}
                  loading={historyLoading && !isReal && range !== '1D'}
                >
                  {realUnavailable ? <Text variant="caption" color="textMuted">Unavailable</Text> : <Delta value={unrealizedChange} size="sm" />}
                </StatPill>
              </Row>
              <Row gap={spacing.sm}>
                <StatPill
                  label={moneyPillLabel}
                  loading={isReal ? schwab.isLoading && !schwab.data : snapshot.isLoading}
                >
                  {realUnavailable ? <Text variant="caption" color="textMuted">Unavailable</Text> : <Money value={moneyPillValue} size="sm" />}
                </StatPill>
                <StatPill
                  label="cash"
                  loading={isReal ? schwab.isLoading && !schwab.data : snapshot.isLoading}
                >
                  {realUnavailable ? <Text variant="caption" color="textMuted">Unavailable</Text> : <Money value={cash} size="sm" />}
                </StatPill>
              </Row>
            </Stack>

            </>}

            {/* Pending approvals → Inbox */}
            {pendingCount > 0 ? (
              <PressableScale onPress={openInbox}>
                <Card style={{ borderColor: colors.accent, backgroundColor: colors.accentWash }}>
                  <Row justify="space-between">
                    <Stack gap={2}>
                      <Text variant="bodyStrong" color="accent">
                        {pendingCount} approval{pendingCount > 1 ? 's' : ''} waiting
                      </Text>
                      <Text variant="caption" color="textMuted">
                        Tap to review in your Inbox.
                      </Text>
                    </Stack>
                    <Text variant="title" color="accent">
                      →
                    </Text>
                  </Row>
                </Card>
              </PressableScale>
            ) : null}

            <Eyebrow>
              {effectiveScope === DEFAULT_SCOPE ? 'holdings' : `holdings · ${scopeLabel}`}
            </Eyebrow>
          </Stack>
        }
        renderItem={({ item }) => <PositionRowItem position={item.position} />}
        ListEmptyComponent={
          (isReal ? schwab.isLoading : snapshot.isLoading) ? null : realUnavailable ? (
            <ErrorState message="Schwab holdings unavailable." onRetry={schwab.refetch} />
          ) : (
            <EmptyState title="No positions" subtitle={isReal ? 'No open holdings reported by Schwab.' : "The agent hasn't opened anything yet."} />
          )
        }
      />
    </Screen>
  );
}

function AccountScopeMenu({
  options,
  selectedId,
  onSelect,
}: {
  options: ScopeOption[];
  selectedId: AccountScope;
  onSelect: (id: AccountScope) => void;
}) {
  const colors = useColors();
  const hasBoth =
    options.some((o) => o.group === 'paper') && options.some((o) => o.group === 'real');
  const firstRealIdx = options.findIndex((o) => o.group === 'real');

  return (
    <Animated.View
      entering={FadeInDown.duration(140)}
      style={{
        borderRadius: radius.lg,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface,
        overflow: 'hidden',
      }}
    >
      {options.map((opt, idx) => {
        const showGroupLabel =
          hasBoth && (idx === 0 || idx === firstRealIdx);
        const active = opt.id === selectedId;
        return (
          <View key={opt.id}>
            {showGroupLabel ? (
              <View
                style={{
                  paddingHorizontal: spacing.md,
                  paddingTop: spacing.sm,
                  paddingBottom: 2,
                }}
              >
                <Eyebrow>{opt.group === 'real' ? 'Real · Schwab' : 'Paper · Alpaca'}</Eyebrow>
              </View>
            ) : null}
            <PressableScale onPress={() => onSelect(opt.id)} haptic>
              <Row
                justify="space-between"
                align="center"
                style={{ paddingVertical: spacing.md, paddingHorizontal: spacing.md }}
              >
                <Text
                  variant={active ? 'bodyStrong' : 'body'}
                  style={active ? undefined : { color: colors.textMuted }}
                >
                  {opt.label}
                </Text>
                {active ? <Icon name="check" size={16} color={colors.accent} /> : null}
              </Row>
            </PressableScale>
          </View>
        );
      })}
    </Animated.View>
  );
}

/** Compact stat pill — a quarter-width surface chip: tiny label over a small figure. */
function StatPill({
  label,
  loading,
  children,
}: {
  label: string;
  loading?: boolean;
  children: ReactNode;
}) {
  const colors = useColors();
  return (
    <View
      style={{
        flex: 1,
        gap: 3,
        paddingHorizontal: spacing.sm,
        paddingVertical: spacing.sm,
        borderRadius: radius.lg,
        backgroundColor: colors.surface,
        borderWidth: hairline,
        borderColor: colors.border,
      }}
    >
      <Eyebrow>{label}</Eyebrow>
      {loading ? <Skeleton height={16} width="80%" /> : children}
    </View>
  );
}

function PositionRowItem({ position }: { position: Position }) {
  const router = useRouter();
  return (
    <PressableScale onPress={() => router.push(symbolRoute(position.symbol))} haptic>
      <Row justify="space-between" align="center" style={{ paddingVertical: spacing.md }}>
        <Stack gap={2} style={{ flex: 1 }}>
          <Text variant="bodyStrong">{position.symbol}</Text>
          <Text variant="caption" color="textFaint">
            {position.qty} @ {position.avg_entry_price.toFixed(2)}
          </Text>
        </Stack>
        <Stack gap={2} style={{ alignItems: 'flex-end' }}>
          <Money value={position.market_value} size="sm" />
          <Delta value={position.unrealized_pl} size="sm" />
        </Stack>
      </Row>
    </PressableScale>
  );
}

function usd0(v: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(v);
}

function accountKey(s: BrokerSnapshot): string {
  return s.account_id ?? s.broker;
}

function isRealScope(scope: AccountScope): boolean {
  return scope === 'all_real' || scope.startsWith('schwab_');
}

function buildScopeOptions(
  paper: BrokerSnapshot[],
  real: SchwabAccount[],
): ScopeOption[] {
  const opts: ScopeOption[] = [{ id: DEFAULT_SCOPE, label: 'All paper', group: 'paper' }];
  if (paper.length > 0) {
    if (paper.length > 1) {
      for (const s of paper) {
        const id = accountKey(s);
        opts.push({
          id,
          label: s.account_label ?? s.broker,
          group: 'paper',
        });
      }
    }
  }
  if (real.length > 1) {
    opts.push({ id: 'all_real', label: 'All Schwab', group: 'real' });
  }
  for (const a of real) {
    opts.push({ id: a.id, label: a.label, group: 'real' });
  }
  return opts;
}

function collectPaperPositions(
  data: Snapshot,
  paper: BrokerSnapshot[],
  scope: AccountScope,
): PositionRow[] {
  if (paper.length <= 1) {
    return (data.positions ?? []).map((p) => ({
      key: `${p.symbol}-${data.broker ?? 'default'}`,
      position: p,
    }));
  }
  if (scope === DEFAULT_SCOPE) {
    return paper.flatMap((s) =>
      s.positions.map((p) => ({
        key: `${p.symbol}-${accountKey(s)}`,
        position: p,
      })),
    );
  }
  const sel = paper.find((s) => accountKey(s) === scope);
  return (sel?.positions ?? []).map((p) => ({
    key: `${p.symbol}-${scope}`,
    position: p,
  }));
}

function collectRealPositions(accounts: SchwabAccount[], scope: AccountScope): PositionRow[] {
  const scoped =
    scope === 'all_real' ? accounts : accounts.filter((a) => a.id === scope);
  return scoped.flatMap((a) =>
    (a.positions ?? []).map((p) => ({
      key: `${p.symbol}-${a.id}`,
      position: {
        symbol: p.symbol,
        qty: p.qty,
        side: p.qty >= 0 ? 'long' : 'short',
        market_value: p.market_value,
        unrealized_pl: p.unrealized_pl,
        avg_entry_price: p.avg_price,
        current_price: p.current_price,
      },
    })),
  );
}
