import { useState } from 'react';
import { View } from 'react-native';

import { usePerformanceDashboard } from '@/api/queries';
import { Card, Delta, ErrorState, Eyebrow, PressableScale, Row, Skeleton, Stack, Text } from '@/components/ui';
import { Icon } from '@/components/ui/icon';
import { fonts, hairline, radius, spacing, useColors } from '@/theme';

import { dailyPnlAmount, etDate, isCashFlow, monthBounds, moveMonth } from './pnl-data';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** Inline Home surface. Shares the web calendar's ledger rows and account scope. */
export function TradingCalendar({ accountId, focused }: { accountId: string; focused: boolean }) {
  const colors = useColors();
  const today = etDate();
  const [month, setMonth] = useState(() => today.slice(0, 7));
  const [selected, setSelected] = useState<string | null>(null);
  const { from, to } = monthBounds(month);
  const query = usePerformanceDashboard(accountId, from, to, { poll: focused });
  const days = query.data?.daily_realized ?? [];
  const byDate = new Map(days.map((day) => [day.date, day]));
  const total = days.reduce((sum, day) => sum + dailyPnlAmount(day), 0);
  const approx = days.some((day) => day.avg_approx);
  const cashFlow = days.some(isCashFlow);
  const leading = (new Date(`${from}T12:00:00Z`).getUTCDay() + 6) % 7;
  const count = Number(to.slice(-2));
  const cells = Array.from({ length: Math.ceil((leading + count) / 7) }, (_, week) =>
    Array.from({ length: 5 }, (_, weekday) => {
      const day = week * 7 + weekday - leading + 1;
      return day >= 1 && day <= count ? day : null;
    }),
  ).filter((week) => week.some((day) => day !== null)).flat();
  const selectedDay = selected ? byDate.get(selected) : undefined;
  const unavailable = !query.data || query.data.scope_fallback;
  const navigate = (delta: number) => {
    setMonth(moveMonth(month, delta));
    setSelected(null);
  };

  return (
    <Stack gap={spacing.md}>
      <Row justify="space-between" align="center">
        <PressableScale accessibilityRole="button" accessibilityLabel="Previous month" onPress={() => navigate(-1)} style={{ padding: spacing.sm }}>
          <Icon name="chevron-left" size={20} />
        </PressableScale>
        <PressableScale onPress={() => { setMonth(today.slice(0, 7)); setSelected(null); }} accessibilityLabel="Show current month">
          <Text variant="bodyStrong">
            {new Date(`${from}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}
          </Text>
        </PressableScale>
        <PressableScale accessibilityRole="button" accessibilityLabel="Next month" disabled={month >= today.slice(0, 7)} onPress={() => navigate(1)} style={{ padding: spacing.sm, opacity: month >= today.slice(0, 7) ? 0.3 : 1 }}>
          <Icon name="chevron-right" size={20} />
        </PressableScale>
      </Row>
      {query.isLoading ? <Skeleton height={300} /> : unavailable ? (
        <ErrorState message={query.data?.scope_fallback ? 'Could not match this account to its trading history.' : 'Calendar unavailable. Pull to refresh or try again.'} onRetry={query.refetch} />
      ) : (
        <>
          <Row justify="space-between" align="baseline">
            <Eyebrow>{cashFlow ? 'month · includes cash flow' : 'month realized'}</Eyebrow>
            <Delta value={total} size="md" />
          </Row>
          {query.isError ? <Text variant="caption" color="warning">Refresh failed · showing last loaded calendar</Text> : null}
          <View style={{ flexDirection: 'row' }}>
            {WEEKDAYS.map((day, i) => <View key={i} style={{ flex: 1 }}><Text variant="caption" color="textFaint" center>{day}</Text></View>)}
          </View>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
            {cells.map((n, i) => {
              if (n === null) return <View key={`blank-${i}`} style={{ width: '20%', height: 62 }} />;
              const date = `${month}-${String(n).padStart(2, '0')}`;
              const day = byDate.get(date);
              const amount = day ? dailyPnlAmount(day) : 0;
              const color = amount > 0 ? colors.positive : amount < 0 ? colors.negative : colors.textMuted;
              return (
                <View key={date} style={{ width: '20%', padding: 2 }}>
                  <PressableScale
                    onPress={() => setSelected(date)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: selected === date }}
                    accessibilityLabel={`${date}, ${day ? `${isCashFlow(day) ? 'cash flow' : 'realized P&L'} ${amount.toFixed(2)} dollars${day.avg_approx ? ', approximate' : ''}, ${day.event_count} events` : 'no activity'}`}
                    style={{ height: 58, justifyContent: 'center', gap: 5, borderRadius: radius.sm, borderWidth: selected === date || today === date ? 1 : hairline, borderColor: selected === date ? colors.accent : today === date ? colors.borderStrong : colors.border, backgroundColor: day && amount !== 0 ? amount > 0 ? colors.positiveWash : colors.negativeWash : colors.bgInset }}
                  >
                    <Text variant="caption" center color={today === date ? 'accent' : 'textMuted'}>{n}</Text>
                    <Text variant="caption" center numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} style={{ fontFamily: fonts.mono, color }}>
                      {day ? `${amount > 0 ? '+' : amount < 0 ? '−' : ''}${compact.format(Math.abs(amount))}` : '—'}
                    </Text>
                  </PressableScale>
                </View>
              );
            })}
          </View>
          {selected ? (
            <Card>
              <Row justify="space-between" align="baseline">
                <Stack gap={4}>
                  <Text variant="bodyStrong">{selected}</Text>
                  <Text variant="caption" color="textMuted">{selectedDay ? `${selectedDay.event_count} events · ${isCashFlow(selectedDay) ? 'cash flow' : 'realized'}` : 'No trading activity'}</Text>
                </Stack>
                {selectedDay ? <Delta value={dailyPnlAmount(selectedDay)} size="md" /> : null}
              </Row>
              {selectedDay?.avg_approx ? <Text variant="caption" color="warning">Approximate · incomplete cost basis</Text> : null}
            </Card>
          ) : null}
          <Text variant="caption" color="textFaint">
            {days.length ? 'Tap a day for exact P&L and activity. Trading dates use Eastern time.' : 'No trading activity this month.'}
            {approx ? ' Some cost bases are incomplete; those days are approximate.' : ''}
            {cashFlow ? ' Some days show net cash flow because realized P&L is unavailable.' : ''}
          </Text>
        </>
      )}
    </Stack>
  );
}
