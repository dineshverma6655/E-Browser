// Results page of the fake browser (port of FakeBrowser.tsx:718-767). The web page used CSS `zoom`; here every font size
// and padding is multiplied by the same factor (100/125/150/75 %, 0.85 for "View desktop site").
import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Search } from 'lucide-react-native';
import { alpha, tw } from '../../lib/theme';
import { hostOf, type Tab, type Tokens } from './model';
import { Favicon, Press, Pulse, Spinner, shadowSm } from './ui';

export interface FindHit {
  index: number;
  nonce: number;
}

interface Props {
  T: Tokens;
  tab: Tab;
  query: string;
  /** zoom factor (settings.desktop ? 0.85 : settings.zoom / 100) */
  zoom: number;
  /** "Find on page" result to highlight and scroll to */
  find: FindHit | null;
  openExternal: (url: string) => void;
}

export function ResultsPage({ T, tab, query, zoom: z, find, openExternal }: Props) {
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const listY = useRef(0);
  const rowY = useRef<Record<number, number>>({});
  const zRef = useRef(z);
  useEffect(() => {
    zRef.current = z;
  });

  // onLayout only fires when a row's frame changes, so a cached y stays right for every row that still exists; only the
  // entries of rows that no longer exist (a shorter result list) are dropped.
  const rowCount = tab.results.length;
  useLayoutEffect(() => {
    for (const k of Object.keys(rowY.current)) if (Number(k) >= rowCount) delete rowY.current[Number(k)];
  }, [rowCount]);

  // Scroll to the "Find on page" hit — only when a new find happens, not when the zoom changes under an old one.
  useEffect(() => {
    if (!find) return;
    const y = rowY.current[find.index];
    if (y != null) scrollRef.current?.scrollTo({ y: Math.max(0, listY.current + y - 8 * zRef.current), animated: true });
  }, [find]);

  const f = (n: number) => n * z;
  const skelBg = T.dark ? 'rgba(255,255,255,0.1)' : tw.slate200;
  const body = T.dark ? tw.slate300 : tw.slate600;

  return (
    <View style={styles.root}>
      {tab.status === 'loading' && <Pulse style={{ height: 2, width: '100%', backgroundColor: tw.sky500, zIndex: 10 }} />}
      <ScrollView
        ref={scrollRef}
        style={styles.root}
        bounces={false}
        overScrollMode="never"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: f(16), paddingVertical: f(16) }}
      >
        {tab.status === 'loading' ? (
          <View style={{ paddingVertical: f(24), gap: f(20) }}>
            <View style={styles.center}>
              <Spinner size={f(28)} color={tw.sky500} />
            </View>
            {Array.from({ length: 4 }).map((_, i) => (
              <Pulse key={i} style={{ gap: f(8) }}>
                <View style={{ height: f(12), width: f(112), borderRadius: f(4), backgroundColor: skelBg }} />
                <View style={{ height: f(20), width: '75%', borderRadius: f(4), backgroundColor: skelBg }} />
                <View style={{ height: f(12), width: '100%', borderRadius: f(4), backgroundColor: skelBg }} />
                <View style={{ height: f(12), width: '83.333%', borderRadius: f(4), backgroundColor: skelBg }} />
              </Pulse>
            ))}
          </View>
        ) : tab.status === 'empty' ? (
          <View style={{ paddingVertical: f(64), alignItems: 'center' }}>
            <View style={{ opacity: 0.4, marginBottom: f(12) }}>
              <Search size={f(40)} color={T.sub} />
            </View>
            <Text style={{ textAlign: 'center', fontSize: f(15), lineHeight: f(22), color: T.sub }}>No results found for “{query}”.</Text>
          </View>
        ) : (
          <>
            {tab.instant && (
              <Press
                scale={null}
                onPress={() => openExternal(tab.instant!.url)}
                style={[styles.card, { backgroundColor: T.cardBg, borderColor: T.cardRing, borderRadius: f(16), padding: f(16), marginBottom: f(20) }, !T.dark && shadowSm]}
              >
                <Text style={{ fontSize: f(11), lineHeight: f(14), marginBottom: f(4), color: T.sub }}>{hostOf(tab.instant.url)}</Text>
                <Text style={{ fontSize: f(18), lineHeight: f(26), fontWeight: '600', marginBottom: f(4), color: T.text }}>{tab.instant.title}</Text>
                <Text style={{ fontSize: f(14), lineHeight: f(19.25), color: body }}>{tab.instant.text}</Text>
              </Press>
            )}
            <View style={{ gap: f(20) }} onLayout={(e) => (listY.current = e.nativeEvent.layout.y)}>
              {tab.results.map((r, i) => {
                const hit = find?.index === i;
                return (
                  <Press
                    key={r.url}
                    scale={null}
                    onPress={() => openExternal(r.url)}
                    onLayout={(e) => (rowY.current[i] = e.nativeEvent.layout.y)}
                    style={hit && { backgroundColor: alpha(tw.sky500, 0.15), borderRadius: f(12), padding: f(8), margin: -f(8) }}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: f(8), marginBottom: f(2) }}>
                      <Favicon domain="en.wikipedia.org" size={f(16)} />
                      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: f(11.5), lineHeight: f(15), color: T.sub }}>
                        en.wikipedia.org › {r.title}
                      </Text>
                    </View>
                    <Text style={{ fontSize: f(17.5), lineHeight: f(24), fontWeight: '500', color: T.link }}>{r.title}</Text>
                    <Text numberOfLines={3} style={{ marginTop: f(2), fontSize: f(13.5), lineHeight: f(18.5), color: body }}>
                      {r.snippet}…
                    </Text>
                  </Press>
                );
              })}
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  center: { alignItems: 'center', justifyContent: 'center' },
  card: { borderWidth: 1 },
});
