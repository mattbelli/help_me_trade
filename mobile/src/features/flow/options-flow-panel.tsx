/**
 * Options flow tape for a single underlying — compact mobile list over
 * GET /api/options-flow. Default sort = Recent (time); Unusual = conviction
 * (rarity × tenor × OTM × type). Side owns color; type stays muted.
 * Perception only — never a signal.
 */
import { useState } from 'react';
import { View } from 'react-native';

import { useOptionsFlow } from '@/api/queries';
import type { OptionsFlowEvent, OptionsFlowOrder } from '@/api/types';
import {
  EmptyState,
  ErrorState,
  Eyebrow,
  PressableScale,
  Row,
  Segmented,
  Skeleton,
  Stack,
  Text,
} from '@/components/ui';
import { fonts, hairline, spacing, tabularNums, useColors } from '@/theme';

const SORT_TABS = [
  { key: 'recent', label: 'recent' },
  { key: 'unusual', label: 'unusual' },
] as const;

type SortTab = (typeof SORT_TABS)[number]['key'];

const EOD_TS_SUFFIX = 'T21:00:00Z';
const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

export function OptionsFlowPanel({ symbol }: { symbol: string }) {
  const colors = useColors();
  const [sortTab, setSortTab] = useState<SortTab>('recent');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const order: OptionsFlowOrder = sortTab === 'unusual' ? 'conviction' : 'recent';
  const flow = useOptionsFlow(symbol, order, { enabled: Boolean(symbol), poll: true });

  const events = flow.data?.events ?? [];
  const caveat =
    flow.data?.caveat ??
    'OPRA tape facts, not a signal.';

  return (
    <Stack gap={spacing.lg} style={{ paddingHorizontal: spacing.xl }}>
      <Segmented options={SORT_TABS} value={sortTab} onChange={setSortTab} />

      {flow.isLoading && !flow.data ? (
        <Stack gap={spacing.sm}>
          <Skeleton height={52} />
          <Skeleton height={52} />
          <Skeleton height={52} />
          <Skeleton height={52} />
        </Stack>
      ) : flow.isError ? (
        <ErrorState onRetry={flow.refetch} />
      ) : events.length === 0 ? (
        <EmptyState
          title="No flow prints"
          subtitle={`Nothing unusual for ${symbol} yet.`}
        />
      ) : (
        <Stack gap={0}>
          {events.map((ev, i) => (
            <View key={ev.id}>
              {i > 0 ? (
                <View style={{ height: hairline, backgroundColor: colors.border }} />
              ) : null}
              <FlowRow
                ev={ev}
                expanded={expandedId === ev.id}
                onToggle={() =>
                  setExpandedId((cur) => (cur === ev.id ? null : ev.id))
                }
              />
            </View>
          ))}
        </Stack>
      )}

      <Text variant="caption" color="textFaint" style={{ lineHeight: 16 }}>
        {caveat}
      </Text>
    </Stack>
  );
}

function FlowRow({
  ev,
  expanded,
  onToggle,
}: {
  ev: OptionsFlowEvent;
  expanded: boolean;
  onToggle: () => void;
}) {
  const colors = useColors();
  const side = sideView(ev, colors);
  const kind = typeLabel(flowKind(ev));
  const score = ev.conviction;

  return (
    <PressableScale onPress={onToggle} haptic scaleTo={0.99}>
      <Stack gap={spacing.xs} style={{ paddingVertical: spacing.md }}>
        <Row justify="space-between" align="center" gap={spacing.sm}>
          <Row gap={spacing.sm} align="center" style={{ flex: 1, flexWrap: 'wrap' }}>
            <Text
              style={{
                fontFamily: fonts.mono,
                fontSize: 12,
                ...tabularNums,
                color: colors.textMuted,
                minWidth: 72,
              }}
            >
              {formatWhenEt(ev.ts)}
            </Text>
            <Text
              style={{
                fontFamily: fonts.mono,
                fontSize: 13,
                fontWeight: '600',
                color: side.color,
                minWidth: 58,
                opacity: side.muted ? 0.6 : 1,
              }}
            >
              {side.label}
            </Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 13, color: colors.text }}>
              {rightWord(ev.right)} {formatStrike(ev.strike)} {formatExpiry(ev.expiry)}
            </Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: colors.textFaint }}>
              {kind}
            </Text>
          </Row>
          <Text
            style={{
              fontFamily: fonts.mono,
              fontSize: 13,
              fontWeight: '600',
              ...tabularNums,
              color: colors.text,
            }}
          >
            {formatPremium(ev.premium_usd)}
          </Text>
        </Row>

        <Row gap={spacing.sm} align="center">
          <Text variant="caption" color="textFaint">
            {ev.contracts != null ? `${ev.contracts}x` : '—'}
            {ev.dte != null ? ` · ${ev.dte}d` : ''}
            {score != null && score > 0 ? ` · score ${score.toFixed(1)}` : ''}
          </Text>
        </Row>

        {expanded ? (
          <Stack
            gap={spacing.xs}
            style={{
              marginTop: spacing.xs,
              padding: spacing.md,
              borderRadius: 8,
              backgroundColor: colors.bgInset,
              borderWidth: hairline,
              borderColor: colors.border,
            }}
          >
            {ev.occ_symbol ? (
              <Row gap={spacing.sm}>
                <Eyebrow>occ</Eyebrow>
                <Text variant="caption" style={{ fontFamily: fonts.mono, color: colors.text }}>
                  {ev.occ_symbol}
                </Text>
              </Row>
            ) : null}
            {ev.reason ? (
              <Text variant="caption" color="textMuted" style={{ lineHeight: 18 }}>
                {ev.reason}
              </Text>
            ) : null}
            {ev.rarity_sentence ? (
              <Text variant="caption" color="textFaint" style={{ lineHeight: 18 }}>
                {ev.rarity_sentence}
              </Text>
            ) : null}
            {ev.caveat ? (
              <Text variant="caption" color="textFaint" style={{ lineHeight: 16 }}>
                {ev.caveat}
              </Text>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </PressableScale>
  );
}

type FlowKind = 'uv1' | 'uv2' | 'block' | 'sweep' | 'pressure' | 'burst' | 'cluster';

function flowKind(ev: OptionsFlowEvent): FlowKind {
  if (ev.event_type === 'block') return 'block';
  if (ev.event_type === 'sweep') return 'sweep';
  if (ev.event_type === 'flow_burst') return 'burst';
  if (ev.event_type === 'flow_cluster') return 'cluster';
  if (ev.event_type === 'directional_pressure') return 'pressure';
  if (ev.event_type === 'unusual_volume') return ev.occ_symbol ? 'uv1' : 'uv2';
  return 'uv1';
}

function typeLabel(kind: FlowKind): string {
  switch (kind) {
    case 'block':
      return 'block';
    case 'sweep':
      return 'sweep';
    case 'burst':
      return 'burst';
    case 'cluster':
      return 'cluster';
    case 'uv1':
      return 'unusual vol';
    case 'uv2':
      return 'chain surge';
    case 'pressure':
      return 'pressure';
  }
}

function sideView(
  ev: OptionsFlowEvent,
  colors: ReturnType<typeof useColors>,
): { label: string; color: string; muted?: boolean } {
  if (ev.direction !== 'undetermined') {
    const buy = ev.direction === 'buy_side';
    return {
      label: buy ? 'buy' : 'sell',
      color: buy ? colors.positive : colors.negative,
    };
  }
  if (ev.mid_side === 'buy' || ev.mid_side === 'sell') {
    const buy = ev.mid_side === 'buy';
    return {
      label: buy ? 'mid buy' : 'mid sell',
      color: buy ? colors.positive : colors.negative,
      muted: true,
    };
  }
  if (ev.mid_side === 'wide_spread') {
    return { label: 'wide', color: colors.textFaint };
  }
  return { label: '—', color: colors.textFaint };
}

function rightWord(right: string | null): string {
  if (!right) return '—';
  const r = right.trim().toLowerCase();
  if (r.startsWith('c')) return 'call';
  if (r.startsWith('p')) return 'put';
  return '—';
}

function formatPremium(v: number | null): string {
  if (v == null) return '—';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}

function formatStrike(strike: number | null): string {
  if (strike == null) return '—';
  if (strike === Math.trunc(strike)) return `$${strike.toFixed(0)}`;
  return `$${strike}`;
}

function formatExpiry(expiry: string | null): string {
  if (!expiry) return '—';
  const month = Number.parseInt(expiry.slice(5, 7), 10);
  const day = expiry.slice(8, 10);
  if (month >= 1 && month <= 12) return `${MONTHS[month - 1]}${day}`;
  return '—';
}

function formatWhenEt(ts: string): string {
  const isEod = ts.endsWith(EOD_TS_SUFFIX);
  try {
    const d = new Date(ts);
    const dayKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d); // YYYY-MM-DD in ET
    const todayKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const sameDay = dayKey === todayKey;

    if (isEod) {
      if (sameDay) return 'EOD';
      const [, mo, dd] = dayKey.split('-');
      const mi = Number.parseInt(mo, 10);
      return mi >= 1 && mi <= 12 ? `${MONTHS[mi - 1]}${dd} EOD` : 'EOD';
    }

    const clock = d
      .toLocaleTimeString('en-US', {
        timeZone: 'America/New_York',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      })
      .replace(' AM', 'a')
      .replace(' PM', 'p');

    if (sameDay) return clock;

    const [, mo, dd] = dayKey.split('-');
    const mi = Number.parseInt(mo, 10);
    const md = mi >= 1 && mi <= 12 ? `${MONTHS[mi - 1]}${dd}` : dayKey;
    return `${md} ${clock}`;
  } catch {
    return '—';
  }
}
