/**
 * Inbox — one feed of everything the agent does: pending approvals (actionable),
 * order proposals, fills/exits, and triggered price alerts. Filter chips up top,
 * newest first, unread floated up + marked with a dot. Pending approvals are
 * always actionable (the full Face-ID-gated card) and sort to the top.
 *
 * Replaces the old Approvals + Activity pages. Away-from-app approvals still
 * arrive via the lock-screen push.
 *
 * Three things keep it from reading as a wall of text:
 *  - labels + tones come from `notification-meta`, one row per kind, not a
 *    catch-all bucket;
 *  - rows sharing an `execution_id` thread into one (serv emits `execution`,
 *    `fill` and `fill_report` for a single order — 52 rows for 21 orders in the
 *    live feed);
 *  - day separators break the run of identical-looking rows.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, View } from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { useRouter, type Href } from 'expo-router';

import { getRecentAlerts, getRecentNotifications } from '@/api/endpoints';
import { usePendingProposals } from '@/api/queries';
import type { FeedNotification, MarketAlert, PendingProposal } from '@/api/types';
import { Badge, formatUsd, PageHeading, PressableScale, Row, Screen, Stack, Text } from '@/components/ui';
import { Icon } from '@/components/ui/icon';
import { ProposalCard } from '@/features/approvals/proposal-card';
import { notificationMeta, type InboxCategory, type NotificationMeta } from '@/features/inbox/notification-meta';
import { notificationRoute } from '@/features/inbox/notification-route';
import { usePullRefresh } from '@/hooks/use-pull-refresh';
import { symbolRoute } from '@/lib/symbol-route';
import { useAlerts } from '@/state/alerts';
import { hairline, spacing, useColors } from '@/theme';

type Filter = 'all' | InboxCategory;
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'approvals', label: 'Approvals' },
  { key: 'orders', label: 'Orders' },
  { key: 'reports', label: 'Reports' },
  { key: 'alerts', label: 'Alerts' },
];

type FeedRow =
  | { kind: 'approval'; id: string; ts: number; unread: true; proposal: PendingProposal }
  | { kind: 'event'; id: string; ts: number; unread: boolean; alert: MarketAlert; category: InboxCategory }
  | {
      kind: 'notification';
      id: string;
      ts: number;
      unread: boolean;
      notification: FeedNotification;
      meta: NotificationMeta;
      category: InboxCategory;
      /** Older lifecycle rows folded into this one, newest first. */
      thread: FeedNotification[];
      /** Every id this row stands for, so one tap marks the whole thread read. */
      ids: string[];
      route: string | null;
    };

/** Day separators are display-only, so they join the list after sorting. */
type Row_ = FeedRow | { kind: 'day'; id: string; label: string };

function categorize(a: MarketAlert): InboxCategory {
  const at = a.action?.type;
  const src = a.source ?? '';
  if (at === 'order_proposal' || src === 'proposal') return 'approvals';
  if (src === 'execution' || src === 'fill' || src === 'exit_engine' || at === 'trade') return 'orders';
  return 'alerts'; // rule / signal_scan / price_alert / other
}

/** Serv mirrors notifications into /api/alerts/recent; the notification stream renders them. */
function isGenuineAlert(raw: unknown): raw is MarketAlert {
  if (typeof raw !== 'object' || raw === null) return false;
  return typeof (raw as { kind?: unknown }).kind !== 'string';
}

function alertTitle(a: MarketAlert): string {
  if (a.source === 'price_alert' && a.symbol && a.direction && a.target_price != null) {
    const now = a.trigger_price != null ? ` — now ${formatUsd(a.trigger_price)}` : '';
    const note = a.note ? ` (${a.note})` : '';
    return `${a.symbol} ${a.direction} ${formatUsd(a.target_price)}${now}${note}`;
  }
  return a.action?.summary ?? a.action?.message ?? a.rule_name ?? a.symbol ?? 'Activity';
}

function tone(cat: InboxCategory): 'accent' | 'positive' | 'warning' | 'neutral' {
  if (cat === 'approvals') return 'accent';
  if (cat === 'orders') return 'positive';
  if (cat === 'alerts') return 'warning';
  return 'neutral';
}

function timeAgo(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Names the destination so an expanded row's link isn't a bare "Open". */
function routeLabel(route: string): string {
  if (route.startsWith('/report/')) return 'Open report';
  if (route.startsWith('/research/')) return 'Open research';
  if (route === '/alerts') return 'Open alerts';
  const sym = route.match(/^\/symbol\/(.+)$/)?.[1];
  return sym ? `Open ${decodeURIComponent(sym)}` : 'Open';
}

const DAY_MS = 86_400_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** Local midnight for `ts`, so the separators break where the user's day breaks. */
function dayStart(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Clock-relative like `timeAgo`, and kept out of the component for the same
 * reason: the compiler's purity rule rejects a bare `Date.now()` in a hook body.
 * A label one day stale until the next re-render is the accepted trade here.
 */
function todayStart(): number {
  return dayStart(Date.now());
}

function dayLabel(dayTs: number, todayTs: number): string {
  if (dayTs === todayTs) return 'Today';
  if (dayTs === todayTs - DAY_MS) return 'Yesterday';
  const d = new Date(dayTs);
  return `${WEEKDAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function InboxScreen() {
  const colors = useColors();
  const { alerts, notifications, seed, seedNotifications, readIds, markRead, markAllRead, clearRead } = useAlerts();
  const router = useRouter();
  const pending = usePendingProposals();
  const [filter, setFilter] = useState<Filter>('all');
  const [loadingSeed, setLoadingSeed] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const seeded = useRef(false);

  const toggleExpanded = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const { refreshing, onRefresh } = usePullRefresh(() =>
    Promise.all([
      pending.refetch(),
      getRecentAlerts().then((r) => seed((r.alerts ?? []).filter(isGenuineAlert))).catch(() => undefined),
      getRecentNotifications().then((r) => seedNotifications(r.notifications ?? [])).catch(() => undefined),
    ]),
  );

  // Seed this screen from REST; the provider also reconciles after foreground /
  // reconnect so notifications delivered while iOS suspended us cannot vanish.
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    let cancelled = false;
    void Promise.all([
      getRecentAlerts()
        .then((r) => { if (!cancelled) seed((r.alerts ?? []).filter(isGenuineAlert)); })
        .catch(() => {}),
      getRecentNotifications()
        .then((r) => { if (!cancelled) seedNotifications(r.notifications ?? []); })
        .catch(() => {}),
    ]).finally(() => { if (!cancelled) setLoadingSeed(false); });
    return () => { cancelled = true; };
  }, [seed, seedNotifications]);

  // Build rows with a STABLE identity — FlashList v2 re-anchors scroll on every
  // data-array change, so rebuilding this each render made the list jump/hide on
  // load and after marking read. Memoize so it only changes when inputs do.
  const { filtered, unreadCount, readCount } = useMemo(() => {
    const rows: FeedRow[] = [];
    for (const p of pending.data?.proposals ?? []) {
      rows.push({ kind: 'approval', id: `p-${p.id}`, ts: tsOf(p.created_at), unread: true, proposal: p });
    }
    for (const a of alerts) {
      rows.push({ kind: 'event', id: `a-${a.id}`, ts: tsOf(a.ts), unread: !readIds.has(a.id), alert: a, category: categorize(a) });
    }

    // Thread one order's lifecycle into a single row. The head is the latest
    // state — newest first, then furthest along, since serv can stamp the fill
    // and its fill_report in the same second.
    const meta = new Map<string, NotificationMeta>();
    const threads = new Map<string, FeedNotification[]>();
    for (const n of notifications) {
      const m = notificationMeta(n);
      meta.set(n.id, m);
      const key = m.threadKey ?? `id:${n.id}`;
      const bucket = threads.get(key);
      if (bucket) bucket.push(n);
      else threads.set(key, [n]);
    }
    const stageOf = (n: FeedNotification) => meta.get(n.id)?.stage ?? 0;
    for (const bucket of threads.values()) {
      bucket.sort((x, y) => tsOf(y.created_at) - tsOf(x.created_at) || stageOf(y) - stageOf(x));
      const head = bucket[0];
      const headMeta = head && meta.get(head.id);
      if (!head || !headMeta) continue;
      const ids = bucket.map((n) => n.id).filter(Boolean);
      rows.push({
        kind: 'notification',
        id: `n-${head.id}`,
        ts: tsOf(head.created_at),
        unread: ids.some((id) => !readIds.has(id)),
        notification: head,
        meta: headMeta,
        category: headMeta.category,
        thread: bucket.slice(1),
        ids,
        route: notificationRoute(head),
      });
    }

    const next = rows.filter((r) => {
      if (filter === 'all') return true;
      return r.kind === 'approval' ? filter === 'approvals' : r.category === filter;
    });
    // Actionable approvals pinned on top; everything else is chronological
    // (newest first) regardless of read state — so a read item stays in place
    // (greyed, no dot) like an email inbox rather than sinking out of view.
    next.sort((x, y) => Number(y.kind === 'approval') - Number(x.kind === 'approval') || y.ts - x.ts);

    // Day separators, over the chronological tail only — pinned approvals sit
    // above the first one because they're "now" regardless of when they landed.
    const today = todayStart();
    const withDays: Row_[] = [];
    let currentDay: number | null = null;
    for (const r of next) {
      // ts === 0 means serv sent no timestamp; those sort last and would open a
      // bogus "Thu Jan 1" section, so they just extend the preceding day.
      if (r.kind !== 'approval' && r.ts > 0) {
        const day = dayStart(r.ts);
        if (day !== currentDay) {
          currentDay = day;
          withDays.push({ kind: 'day', id: `d-${day}`, label: dayLabel(day, today) });
        }
      }
      withDays.push(r);
    }

    return {
      filtered: withDays,
      unreadCount: rows.filter((r) => r.unread).length,
      readCount: rows.filter((r) => (r.kind === 'event' || r.kind === 'notification') && !r.unread).length,
    };
  }, [pending.data?.proposals, alerts, notifications, readIds, filter]);

  return (
    <Screen>
      <FlashList
        data={filtered}
        keyExtractor={(r) => r.id}
        getItemType={(r) => r.kind}
        // v2 re-anchors scroll when data changes; this inbox is top-anchored, so
        // keep it put instead of jumping on seed / mark-read.
        maintainVisibleContentPosition={{ disabled: true }}
        contentContainerStyle={{ paddingHorizontal: spacing.xl, paddingBottom: 110 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />
        }
        ListHeaderComponent={
          <Stack gap={spacing.md} style={{ paddingTop: spacing.sm, paddingBottom: spacing.sm }}>
            <Row justify="space-between" align="center">
              <PageHeading title="inbox" />
              <Row gap={spacing.lg} align="center">
                {unreadCount > 0 ? (
                  <PressableScale onPress={markAllRead} haptic={false}>
                    <Text variant="caption" color="textMuted">Mark all read</Text>
                  </PressableScale>
                ) : null}
                {readCount > 0 ? (
                  <PressableScale onPress={clearRead} haptic>
                    <Text variant="caption" color="textMuted">Clear read</Text>
                  </PressableScale>
                ) : null}
              </Row>
            </Row>
            <Row gap={spacing.xs}>
              {FILTERS.map((f) => {
                const active = f.key === filter;
                return (
                  <PressableScale key={f.key} onPress={() => setFilter(f.key)} haptic={false}>
                    <View style={{ paddingHorizontal: spacing.md, paddingVertical: spacing.sm - 1, borderRadius: 999, backgroundColor: active ? colors.accentWash : colors.surface, borderWidth: hairline, borderColor: active ? colors.accent : colors.border }}>
                      <Text variant="caption" style={{ color: active ? colors.accent : colors.textMuted }}>{f.label}</Text>
                    </View>
                  </PressableScale>
                );
              })}
            </Row>
          </Stack>
        }
        renderItem={({ item }) => {
          if (item.kind === 'day') {
            return (
              <View style={{ paddingTop: spacing.lg, paddingBottom: spacing.xs }}>
                <Text variant="label" upper color="textFaint">{item.label}</Text>
              </View>
            );
          }
          if (item.kind === 'approval') {
            return (
              <View style={{ paddingVertical: spacing.sm }}>
                <ProposalCard proposal={item.proposal} />
              </View>
            );
          }
          if (item.kind === 'notification') {
            return (
              <NotificationRow
                item={item}
                expanded={expanded.has(item.id)}
                onPress={() => {
                  for (const id of item.ids) markRead(id);
                  // A row with nowhere to go, or one hiding its order's other
                  // lifecycle rows, opens in place instead of dead-ending.
                  if (item.thread.length > 0 || !item.route) toggleExpanded(item.id);
                  else router.push(item.route as Href);
                }}
                onOpen={item.route ? () => router.push(item.route as Href) : undefined}
              />
            );
          }
          return (
            <EventRow
              item={item}
              onPress={() => {
                markRead(item.alert.id);
                if (item.alert.symbol) router.push(symbolRoute(item.alert.symbol));
              }}
            />
          );
        }}
        ListEmptyComponent={
          loadingSeed && filtered.length === 0 ? null : (
            <View style={{ alignItems: 'center', paddingVertical: spacing['6xl'], gap: spacing.sm }}>
              <Text variant="heading" center>Quiet for now</Text>
              <Text variant="callout" color="textMuted" center>The agent&apos;s actions and approvals will stream here.</Text>
            </View>
          )
        }
      />
    </Screen>
  );
}

function NotificationRow({
  item,
  expanded,
  onPress,
  onOpen,
}: {
  item: Extract<Row_, { kind: 'notification' }>;
  expanded: boolean;
  onPress: () => void;
  onOpen?: () => void;
}) {
  const colors = useColors();
  const { notification, meta, thread, unread } = item;
  const expandable = thread.length > 0 || !item.route;
  return (
    <View style={{ borderBottomWidth: hairline, borderBottomColor: colors.border }}>
      <PressableScale onPress={onPress} haptic={false}>
        <Row gap={spacing.md} align="center" style={{ paddingVertical: spacing.md }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: unread ? colors.accent : 'transparent' }} />
          <Stack gap={4} style={{ flex: 1 }}>
            <Row gap={spacing.sm} align="center">
              <Badge label={meta.label} tone={meta.tone} />
              {thread.length > 0 ? (
                <Text variant="caption" color="textFaint">+{thread.length}</Text>
              ) : null}
            </Row>
            <Text variant={unread ? 'bodyStrong' : 'body'} numberOfLines={2}>{meta.title}</Text>
            {meta.body ? (
              <Text
                variant="caption"
                color="textFaint"
                numberOfLines={expanded ? undefined : notification.kind === 'job_watchdog' ? 3 : 1}
              >
                {meta.body}
              </Text>
            ) : null}
          </Stack>
          <Row gap={spacing.xs} align="center">
            <Text variant="caption" color="textFaint">{notification.created_at ? timeAgo(notification.created_at) : ''}</Text>
            {expandable ? (
              <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={14} color={colors.textFaint} />
            ) : null}
          </Row>
        </Row>
      </PressableScale>

      {expanded ? (
        <Stack gap={spacing.sm} style={{ paddingLeft: 8 + spacing.md, paddingBottom: spacing.md }}>
          {thread.map((t) => {
            const m = notificationMeta(t);
            return (
              <Row key={t.id} gap={spacing.sm} align="center">
                <Badge label={m.label} tone={m.tone} />
                <Text variant="caption" color="textMuted" numberOfLines={2} style={{ flex: 1 }}>
                  {m.body ? `${m.title} · ${m.body}` : m.title}
                </Text>
                <Text variant="caption" color="textFaint">{t.created_at ? timeAgo(t.created_at) : ''}</Text>
              </Row>
            );
          })}
          {onOpen && item.route ? (
            <PressableScale onPress={onOpen} haptic={false}>
              <Text variant="caption" style={{ color: colors.accent }}>{routeLabel(item.route)} →</Text>
            </PressableScale>
          ) : null}
        </Stack>
      ) : null}
    </View>
  );
}

function EventRow({ item, onPress }: { item: Extract<Row_, { kind: 'event' }>; onPress: () => void }) {
  const colors = useColors();
  const { alert, category, unread } = item;
  return (
    <PressableScale onPress={onPress} haptic={false}>
      <Row gap={spacing.md} align="center" style={{ paddingVertical: spacing.md, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: unread ? colors.accent : 'transparent' }} />
        <Stack gap={4} style={{ flex: 1 }}>
          <Row gap={spacing.sm} align="center">
            <Badge label={category} tone={tone(category)} />
            {alert.symbol ? <Text variant="caption" color="textFaint">{alert.symbol}</Text> : null}
          </Row>
          <Text variant={unread ? 'bodyStrong' : 'body'} numberOfLines={2}>{alertTitle(alert)}</Text>
        </Stack>
        <Text variant="caption" color="textFaint">{alert.ts ? timeAgo(alert.ts) : ''}</Text>
      </Row>
    </PressableScale>
  );
}

function tsOf(iso?: string | null): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}
