/**
 * Latest-session five-minute closes: 78 bars for equities, 276 for Globex.
 * Daily fallback history uses the full width, without a pretend intraday clock.
 */
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import Animated, { useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';

import { pnlColor } from '@/theme';

import { miniDayChartXs } from './mini-day-chart-layout';

export function MiniDayChart({
  data,
  intraday = false,
  futures = false,
  change,
  width,
  height = 44,
}: {
  data: number[];
  /** Real five-minute closes from the latest equity or Globex session. */
  intraday?: boolean;
  futures?: boolean;
  change: number;
  width: number;
  height?: number;
}) {
  const pulse = useSharedValue(1);
  useEffect(() => {
    pulse.value = withRepeat(withTiming(0.2, { duration: 850 }), -1, true);
  }, [pulse]);

  const stroke = pnlColor(change);
  const { path, dotX, dotY } = useMemo(() => {
    if (!data || data.length < 2) {
      const lineW = intraday ? 0 : width;
      const y = height / 2;
      return { path: `M0,${y} L${lineW},${y}`, dotX: lineW, dotY: y };
    }
    const min = Math.min(...data);
    const max = Math.max(...data);
    const span = max - min || 1;
    const yOf = (v: number) => height - 3 - ((v - min) / span) * (height - 6);

    const xs = miniDayChartXs(data.length, width, intraday, futures);

    const pts = data.map((v, i) => [xs[i], yOf(v)] as const);
    const d = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const last = pts[pts.length - 1];
    return { path: d, dotX: last[0], dotY: last[1] };
  }, [data, intraday, futures, width, height]);

  const dotStyle = useAnimatedStyle(() => ({ opacity: pulse.value }));

  return (
    <View style={{ width, height }}>
      <Svg width={width} height={height}>
        <Path d={path} stroke={stroke} strokeWidth={1.6} fill="none" strokeLinejoin="round" strokeLinecap="round" />
      </Svg>
      {/* pulsing live dot at the leading edge */}
      <Animated.View
        style={[
          { position: 'absolute', left: dotX - 3.5, top: dotY - 3.5, width: 7, height: 7, borderRadius: 4, backgroundColor: stroke },
          dotStyle,
        ]}
      />
    </View>
  );
}
