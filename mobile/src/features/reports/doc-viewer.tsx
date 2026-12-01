/**
 * DocViewer — renders a report through the shared HTML document (see
 * report-document.ts) in a WebView, so markdown books and serv's HTML reports
 * are one publication with one stylesheet.
 *
 * Was: react-native-markdown-display for markdown and a regex tag-strip for
 * HTML. The strip only removed tags, so every flow_decomp report opened with
 * its own <style> block as body text.
 */
import { useMemo, useState } from 'react';
import { ActivityIndicator, Linking, View } from 'react-native';
import { useRouter } from 'expo-router';
import { WebView } from 'react-native-webview';

import { useWatchlists } from '@/api/queries';
import { symbolRoute } from '@/lib/symbol-route';
import { useColors, useThemeMode } from '@/theme';

import { buildReportDocument, TICKER_SCHEME, type DocMode } from './report-document';

export function DocViewer({
  content,
  mode,
  title,
  kicker,
  stamp,
}: {
  content: string;
  mode: DocMode;
  title?: string | null;
  kicker?: string | null;
  stamp?: string | null;
}) {
  const colors = useColors();
  const router = useRouter();
  // Rebuild the document on theme switch — the palette is baked into its CSS.
  const { resolved } = useThemeMode();
  const [ready, setReady] = useState(false);

  // The ticker whitelist: every symbol across the user's saved lists. Shape
  // alone can't identify a ticker in this prose (DMA/RSI/EPS/GTC all look like
  // one), so an unknown token stays plain text rather than becoming a bad link.
  const watchlists = useWatchlists();
  const symbols = useMemo(() => {
    const all = new Set<string>();
    for (const list of watchlists.data?.lists ?? []) {
      for (const s of list.symbols) all.add(s.toUpperCase());
    }
    return [...all];
  }, [watchlists.data]);

  const html = useMemo(
    () => buildReportDocument({ content, mode, colors, title, kicker, stamp, symbols }),
    [content, mode, colors, title, kicker, stamp, symbols],
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface }}>
      <WebView
        key={resolved}
        source={{ html }}
        originWhitelist={['*']}
        style={{ flex: 1, backgroundColor: colors.surface }}
        // The document paints its own background; letting the WebView show
        // through first flashes white on the dark theme.
        opaque={false}
        onLoadEnd={() => setReady(true)}
        // Reports are our own content, so the only navigation that should ever
        // happen is a tap: a ticker routes natively into the app, anything else
        // is an external link and belongs in Safari.
        onShouldStartLoadWithRequest={(req) => {
          if (req.url.startsWith(TICKER_SCHEME)) {
            const sym = decodeURIComponent(req.url.slice(TICKER_SCHEME.length));
            if (sym) router.push(symbolRoute(sym));
            return false;
          }
          if (req.url === 'about:blank' || req.url.startsWith('data:')) return true;
          void Linking.openURL(req.url);
          return false;
        }}
        setSupportMultipleWindows={false}
        // Long books scroll far; keep the whole document resident.
        androidLayerType="hardware"
      />
      {ready ? null : (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface }}>
          <ActivityIndicator color={colors.accent} />
        </View>
      )}
    </View>
  );
}
