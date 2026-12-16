// Start page of the fake browser (port of FakeBrowser.tsx:510-715): wallpaper, greeting row, quick links, tips card and
// the feed (Featured / News / Trending now / Tech) that starts below the first screen.
import React, { useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View, useWindowDimensions, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { ChevronUp, EyeOff, Globe, Plus, SlidersHorizontal, Star, UserPlus } from 'lucide-react-native';
import { tw } from '../../lib/theme';
import { BUILTIN_LINKS, TILE_COLORS, agoSec, greeting, type Feed, type HnStory, type LinkItem, type Settings, type SheetName, type Tab, type Tokens } from './model';
import { Favicon, Press, Pulse, shadow, shadowSm, textShadow } from './ui';

interface Props {
  T: Tokens;
  tab: Tab;
  settings: Settings;
  links: LinkItem[];
  feed: Feed | null;
  hn: HnStory[];
  initial: string;
  wallpaperOn: boolean;
  openSheet: (s: SheetName) => void;
  openExternal: (url: string) => void;
}

export function StartPage({ T, tab, settings, links, feed, hn, initial, wallpaperOn, openSheet, openExternal }: Props) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [viewportH, setViewportH] = useState(0);
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const feedY = useRef(0);

  const onDark = wallpaperOn || T.dark; // text white
  const textColor = onDark ? tw.white : tw.slate900;
  const contentW = width - 32; // px-4
  const tileW = Math.floor((contentW - 4 * 8) / 5); // grid-cols-5 gap-x-2
  const halfW = Math.floor((contentW - 12) / 2); // grid-cols-2 gap-3

  const card: ViewStyle = onDark ? { backgroundColor: '#2b2b2b' } : { backgroundColor: tw.white, borderWidth: 1, borderColor: tw.slate200, ...shadowSm };
  const feedSub = onDark ? tw.slate400 : tw.slate500;
  const feedBody = onDark ? tw.slate300 : tw.slate600;

  const tile = (key: string, square: React.ReactNode, label: string, onPress: () => void, squareStyle?: ViewStyle) => (
    <Press key={key} scale={0.95} onPress={onPress} style={[styles.tile, { width: tileW }]}>
      <View style={[styles.tileSquare, squareStyle]}>{square}</View>
      <Text numberOfLines={1} style={[styles.tileLabel, textShadow, { color: textColor }]}>
        {label}
      </Text>
    </Press>
  );

  return (
    <View style={styles.root} onLayout={(e) => setViewportH(e.nativeEvent.layout.height)}>
      {/* background */}
      {wallpaperOn && feed?.wallpaper ? (
        <>
          <Image source={{ uri: feed.wallpaper.url }} contentFit="cover" contentPosition="center" style={StyleSheet.absoluteFill} />
          <LinearGradient colors={['rgba(0,0,0,0.35)', 'rgba(0,0,0,0.05)', 'rgba(0,0,0,0.55)']} style={StyleSheet.absoluteFill} />
        </>
      ) : (
        <LinearGradient
          colors={tab.priv ? ['#241a45', '#1b1530'] : T.dark ? ['#16324a', '#1b2733', '#1f1f1f'] : [tw.sky100, tw.sky50, tw.white]}
          style={StyleSheet.absoluteFill}
        />
      )}

      <ScrollView
        ref={scrollRef}
        // hidden until the first layout, so the feed never flashes at the top before the first screen gets its height
        style={[StyleSheet.absoluteFill, { opacity: viewportH > 0 ? 1 : 0 }]}
        bounces={false}
        overScrollMode="never"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.first, { minHeight: viewportH || undefined, paddingTop: Math.max(14, insets.top) }]}>
          {/* greeting row */}
          <View style={styles.greetRow}>
            <View style={styles.greetLeft}>
              <Press scale={0.95} onPress={() => openSheet('signin')} accessibilityLabel="Profile" style={[styles.round40, { backgroundColor: 'rgba(0,0,0,0.45)' }]}>
                {initial ? <Text style={styles.initial}>{initial}</Text> : <UserPlus size={20} color={tw.white} />}
              </Press>
              <Text numberOfLines={1} style={[styles.greeting, textShadow, { color: textColor }]}>
                {tab.priv ? 'Private tab' : greeting()}
              </Text>
            </View>
            <Press scale={0.95} onPress={() => openSheet('customise')} accessibilityLabel="Customise" style={[styles.round40, { backgroundColor: 'rgba(0,0,0,0.3)' }]}>
              <SlidersHorizontal size={20} color={tw.white} />
            </Press>
          </View>

          <View style={styles.spacer} />

          {tab.priv ? (
            <View style={styles.privCard}>
              <View style={styles.privTitleRow}>
                <EyeOff size={20} color={tw.white} />
                <Text style={styles.privTitle}>You&apos;re in a private tab</Text>
              </View>
              <Text style={styles.privBody}>Searches in private tabs are not saved to history. Favourites you add stay on this device.</Text>
            </View>
          ) : (
            <>
              {settings.links && (
                <View style={styles.tiles}>
                  {tile('fav', <Star size={28} color={tw.sky400} fill={tw.sky400} />, 'Favourites', () => openSheet('favorites'), { backgroundColor: 'rgba(0,0,0,0.45)' })}
                  {BUILTIN_LINKS.map((l) =>
                    tile(l.name, <Text style={styles.tileLetter}>{l.letter}</Text>, l.name, () => openExternal(l.url), { backgroundColor: l.bg, ...shadow })
                  )}
                  {links.map((l, i) =>
                    tile(l.url + i, <Text style={styles.tileLetter}>{l.name[0]?.toUpperCase() ?? ''}</Text>, l.name, () => openExternal(l.url), {
                      backgroundColor: TILE_COLORS[i % TILE_COLORS.length],
                      ...shadow,
                    })
                  )}
                  {tile('add', <Plus size={28} color={tw.white} />, 'Add', () => openSheet('addlink'), { backgroundColor: 'rgba(0,0,0,0.45)' })}
                </View>
              )}

              {/* Tips card */}
              <Press scale={null} onPress={() => openSheet('customise')} style={styles.tipsCard} pressedStyle={{ backgroundColor: 'rgba(0,0,0,0.6)' }}>
                <Text style={styles.cardKicker}>Tips</Text>
                <Text style={styles.cardTitle}>Make this page yours</Text>
                <Text style={styles.cardBody}>Choose a wallpaper and what shows on your start page.</Text>
              </Press>

              {settings.news && (
                <Press scale={0.95} onPress={() => scrollRef.current?.scrollTo({ y: feedY.current, animated: true })} style={styles.newsMore}>
                  <ChevronUp size={20} color={tw.white} />
                  <Text style={[styles.newsMoreText, textShadow]}>News and more</Text>
                </Press>
              )}
            </>
          )}
        </View>

        {/* feed */}
        {!tab.priv && settings.news && (
          <View onLayout={(e) => (feedY.current = e.nativeEvent.layout.y)} style={[styles.feed, { backgroundColor: onDark ? 'rgba(31,31,31,0.92)' : tw.white }]}>
            {feed === null && (
              <View style={{ gap: 12 }}>
                {Array.from({ length: 4 }).map((_, i) => (
                  <Pulse key={i} style={styles.skel}>
                    <View style={[styles.skelBar, { height: 12, width: 96, marginBottom: 12 }]} />
                    <View style={[styles.skelBar, { height: 16, width: '100%', marginBottom: 8 }]} />
                    <View style={[styles.skelBar, { height: 16, width: '66.666%' }]} />
                  </Pulse>
                ))}
              </View>
            )}

            {feed?.featured && (
              <View>
                <Text style={[styles.h2, { color: textColor }]}>Featured</Text>
                <Press scale={null} onPress={() => openExternal(feed.featured!.url)} style={[styles.featured, card]}>
                  {feed.featured.thumb ? <Image source={{ uri: feed.featured.thumb }} contentFit="cover" style={styles.featuredImg} /> : null}
                  <View style={{ padding: 16 }}>
                    <Text style={[styles.featuredTitle, { color: textColor }]}>{feed.featured.title}</Text>
                    <Text numberOfLines={3} style={[styles.featuredExtract, { color: feedBody }]}>
                      {feed.featured.extract}
                    </Text>
                  </View>
                </Press>
              </View>
            )}

            {feed && feed.news.length > 0 && (
              <View>
                <Text style={[styles.h2, { color: textColor }]}>News</Text>
                <View style={{ gap: 12 }}>
                  {feed.news.map((n) => (
                    <Press key={n.id} scale={null} onPress={() => openExternal(n.url)} style={[styles.newsRow, card]}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={[styles.newsKicker, { color: feedSub }]}>In the news</Text>
                        <Text numberOfLines={5} style={[styles.newsText, { color: textColor }]}>
                          {n.text}
                        </Text>
                      </View>
                      {n.thumb ? <Image source={{ uri: n.thumb }} contentFit="cover" style={styles.newsThumb} /> : null}
                    </Press>
                  ))}
                </View>
              </View>
            )}

            {feed && feed.mostRead.length > 0 && (
              <View>
                <Text style={[styles.h2, { color: textColor }]}>Trending now</Text>
                <View style={styles.grid2}>
                  {feed.mostRead.slice(0, 6).map((a) => (
                    <Press key={a.id} scale={null} onPress={() => openExternal(a.url)} style={[styles.trendCard, card, { width: halfW }]}>
                      {a.thumb ? (
                        <Image source={{ uri: a.thumb }} contentFit="cover" style={styles.trendImg} />
                      ) : (
                        <LinearGradient colors={['rgba(14,165,233,0.3)', 'rgba(52,211,153,0.3)']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.trendImg, styles.center]}>
                          <Globe size={28} color={textColor} style={{ opacity: 0.5 }} />
                        </LinearGradient>
                      )}
                      <View style={{ padding: 10 }}>
                        <Text numberOfLines={2} style={[styles.trendTitle, { color: textColor }]}>
                          {a.title}
                        </Text>
                        {a.desc ? (
                          <Text numberOfLines={1} style={[styles.trendDesc, { color: feedSub }]}>
                            {a.desc}
                          </Text>
                        ) : null}
                      </View>
                    </Press>
                  ))}
                </View>
              </View>
            )}

            {hn.length > 0 && (
              <View>
                <Text style={[styles.h2, { color: textColor }]}>Tech</Text>
                <View style={{ gap: 12 }}>
                  {hn.slice(0, 8).map((s) => (
                    <Press key={s.id} scale={null} onPress={() => openExternal(s.url)} style={[styles.techCard, card]}>
                      <View style={styles.techMeta}>
                        <Favicon domain={s.domain} />
                        <Text numberOfLines={1} style={[styles.techMetaText, { color: feedSub, flexShrink: 1 }]}>
                          {s.domain}
                        </Text>
                        {s.time > 0 && <Text style={[styles.techMetaText, { color: feedSub }]}>· {agoSec(s.time)}</Text>}
                      </View>
                      <Text style={[styles.techTitle, { color: textColor }]}>{s.title}</Text>
                    </Press>
                  ))}
                </View>
              </View>
            )}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, position: 'relative' },
  center: { alignItems: 'center', justifyContent: 'center' },
  first: { flexDirection: 'column', paddingHorizontal: 16, paddingBottom: 12 },
  greetRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  greetLeft: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 },
  round40: { width: 40, height: 40, borderRadius: 9999, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  initial: { color: tw.white, fontSize: 14, lineHeight: 20, fontWeight: '600' },
  greeting: { fontSize: 15, lineHeight: 22, fontWeight: '500', flexShrink: 1 },
  spacer: { flex: 1, minHeight: 48 },
  privCard: { borderRadius: 16, backgroundColor: 'rgba(0,0,0,0.35)', padding: 20, marginBottom: 16 },
  privTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 },
  privTitle: { fontSize: 16, lineHeight: 24, fontWeight: '600', color: tw.white },
  privBody: { fontSize: 14, lineHeight: 22.75, color: 'rgba(255,255,255,0.75)' },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 8, rowGap: 16, marginBottom: 20 },
  tile: { alignItems: 'center', gap: 6 },
  tileSquare: { width: 56, height: 56, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  tileLetter: { color: tw.white, fontSize: 20, lineHeight: 28, fontWeight: '700' },
  tileLabel: { fontSize: 11, lineHeight: 14, maxWidth: '100%' },
  tipsCard: { borderRadius: 16, backgroundColor: 'rgba(0,0,0,0.5)', padding: 16, marginBottom: 12 },
  cardKicker: { fontSize: 12, lineHeight: 16, color: 'rgba(255,255,255,0.65)', paddingBottom: 8, marginBottom: 8, borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.15)' },
  cardTitle: { fontSize: 16, lineHeight: 24, fontWeight: '600', color: tw.white },
  cardBody: { fontSize: 13, lineHeight: 18, color: 'rgba(255,255,255,0.75)', marginTop: 2 },
  newsMore: { alignSelf: 'center', alignItems: 'center', gap: 2, paddingVertical: 4 },
  newsMoreText: { fontSize: 14, lineHeight: 20, fontWeight: '500', color: tw.white },
  feed: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 24, gap: 20 },
  skel: { borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.1)', padding: 16 },
  skelBar: { borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.2)' },
  h2: { fontSize: 14, lineHeight: 20, fontWeight: '600', marginBottom: 10 },
  featured: { borderRadius: 16, overflow: 'hidden' },
  featuredImg: { width: '100%', height: 176 },
  featuredTitle: { fontSize: 17, lineHeight: 23.4, fontWeight: '600' },
  featuredExtract: { marginTop: 4, fontSize: 13, lineHeight: 17.9 },
  newsRow: { flexDirection: 'row', gap: 12, borderRadius: 16, padding: 12 },
  newsKicker: { fontSize: 11, lineHeight: 14, marginBottom: 4 },
  newsText: { fontSize: 14.5, lineHeight: 20 },
  newsThumb: { width: 96, height: 96, borderRadius: 12, flexShrink: 0 },
  grid2: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  trendCard: { borderRadius: 16, overflow: 'hidden' },
  trendImg: { width: '100%', height: 112 },
  trendTitle: { fontSize: 13.5, lineHeight: 18.5, fontWeight: '500' },
  trendDesc: { marginTop: 2, fontSize: 11, lineHeight: 14 },
  techCard: { borderRadius: 16, padding: 14 },
  techMeta: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 },
  techMetaText: { fontSize: 11, lineHeight: 14 },
  techTitle: { fontSize: 14.5, lineHeight: 20, fontWeight: '500' },
});
