// The disguise screen: to anyone looking this is an ordinary mobile web browser ("E-Browser"). Typing the secret code
// into the start-page search bar or the address bar (then Search/Go) opens the hidden app. Port of
// src/components/FakeBrowser.tsx; the PWA "Install" card and menu item are gone because a native app is always installed.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, Keyboard, Linking, Platform, Pressable, Share, StyleSheet, Text, TextInput, View, useColorScheme } from 'react-native';
import { KeyboardAvoidingView, useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import * as Clipboard from 'expo-clipboard';
import { ChevronLeft, ChevronRight, Lock, Menu as MenuIcon, Mic, Plus, RotateCw, Search, TextSearch, X } from 'lucide-react-native';
import { backendUrl } from '../lib/backend';
import { tw } from '../lib/theme';
import {
  DEFAULT_SETTINGS,
  EMPTY_FEED,
  PLACEHOLDER,
  ZOOMS,
  fullUrl,
  looksLikeUrl,
  makeTokens,
  mkTab,
  uid,
  usePersisted,
  type Fav,
  type Feed,
  type Hist,
  type HnStory,
  type LinkItem,
  type Settings,
  type SheetName,
  type Tab,
} from './fakeBrowser/model';
import { Press, shadowXl } from './fakeBrowser/ui';
import { StartPage } from './fakeBrowser/StartPage';
import { ResultsPage, type FindHit } from './fakeBrowser/ResultsPage';
import { BrowserSheets } from './fakeBrowser/sheets';
import { TabSwitcher } from './fakeBrowser/TabSwitcher';

interface FakeBrowserProps {
  /** typing this in the address/search bar (then Enter) opens the hidden app */
  secretCode: string;
  onSecret: () => void;
}

export function FakeBrowser({ secretCode, onSecret }: FakeBrowserProps) {
  const insets = useSafeAreaInsets();
  // The keyboard's height already covers the navigation-bar area (edge-to-edge): no extra bottom safe-area padding while it is open.
  const keyboardVisible = useKeyboardState((s) => s.isVisible);
  const scheme = useColorScheme();

  const [tabs, setTabs] = useState<Tab[]>(() => [mkTab()]);
  const [activeId, setActiveId] = useState<string>(() => tabs[0].id);
  const [sheet, setSheet] = useState<SheetName>(null);
  const [menuPage, setMenuPage] = useState(0);
  const [showTabs, setShowTabs] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [findHit, setFindHit] = useState<FindHit | null>(null);
  const [addr, setAddr] = useState('');
  const [addrFocused, setAddrFocused] = useState(false);
  const [ntpQ, setNtpQ] = useState('');
  const [feed, setFeed] = useState<Feed | null>(null);
  const [hn, setHn] = useState<HnStory[]>([]);

  const [settings, setSettings] = usePersisted<Settings>('settings', DEFAULT_SETTINGS);
  const [favs, setFavs] = usePersisted<Fav[]>('favorites', []);
  const [hist, setHist] = usePersisted<Hist[]>('history', []);
  const [links, setLinks] = usePersisted<LinkItem[]>('links', []);
  const [profile, setProfile] = usePersisted<string>('profile', '');

  const tabsRef = useRef<Tab[]>(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);
  const retryRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // tab id -> query whose search retry is paused while the app is in the background (resumed when it is active again)
  const pausedRef = useRef<Record<string, string>>({});
  const alive = useRef(true);
  const backRef = useRef<() => boolean>(() => false);
  const addrRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const tab = tabs.find((t) => t.id === activeId) || tabs[0];
  const query = tab.stack[tab.idx];
  const onStart = query === '';
  const sysDark = scheme === 'dark';
  const dark = tab.priv || settings.theme === 'dark' || (settings.theme === 'system' && sysDark);
  const T = makeTokens(dark, tab.priv);

  const say = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2200);
  }, []);

  const patchTab = useCallback((id: string, patch: Partial<Tab>) => setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t))), []);

  // start-page feed (wallpaper, news, trending, tech) — refreshed in the background
  const loadFeed = useCallback(() => {
    fetch(backendUrl('/api/feed'))
      .then((r) => r.json())
      .then((d: Feed) => setFeed(d))
      .catch(() => setFeed((p) => p ?? EMPTY_FEED));
    fetch(backendUrl('/api/news'))
      .then((r) => r.json())
      .then((d) => Array.isArray(d) && setHn(d as HnStory[]))
      .catch(() => {});
  }, []);
  useEffect(() => {
    loadFeed();
    const t = setInterval(loadFeed, 10 * 60 * 1000);
    const sub = AppState.addEventListener('change', (s) => s === 'active' && loadFeed());
    return () => {
      clearInterval(t);
      sub.remove();
    };
  }, [loadFeed]);

  useEffect(() => {
    alive.current = true;
    const retries = retryRef.current; // never reassigned, only mutated
    return () => {
      alive.current = false;
      Object.values(retries).forEach(clearTimeout);
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  // When the page changes, or the address bar loses focus: the address bar text follows the page unless the user is
  // typing, and a "Find on page" highlight belongs to one page only. Done while rendering (not in onBlur) so it always
  // sees the current page. The address bar is not mounted on the start page and cannot report its blur there.
  const pageKey = tab.id + '\n' + query;
  const [prevPageKey, setPrevPageKey] = useState(pageKey);
  const [prevFocused, setPrevFocused] = useState(addrFocused);
  if (onStart && addrFocused) {
    setAddrFocused(false);
  } else if (pageKey !== prevPageKey || addrFocused !== prevFocused) {
    setPrevPageKey(pageKey);
    setPrevFocused(addrFocused);
    if (!addrFocused) setAddr(query);
    if (pageKey !== prevPageKey) setFindHit(null);
  }

  /* ── search ── */
  const stillOn = useCallback((id: string, q: string) => {
    if (!alive.current) return false;
    const t = tabsRef.current.find((x) => x.id === id);
    return Boolean(t && t.stack[t.idx] === q);
  }, []);

  const cancelRetry = useCallback((id: string) => {
    clearTimeout(retryRef.current[id]);
    delete pausedRef.current[id];
  }, []);

  // One search attempt. While the backend has no data yet the loading screen stays and it keeps trying in the
  // background — but only while this screen exists and the app is in the foreground.
  const attempt = useCallback(
    async function attempt(id: string, q: string): Promise<void> {
      if (!alive.current) return;
      try {
        const r = await fetch(backendUrl('/api/search?q=' + encodeURIComponent(q))).then((x) => x.json());
        if (r.error) throw new Error('api');
        if (!alive.current) return;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === id && t.stack[t.idx] === q
              ? { ...t, status: (r.results && r.results.length) || r.instant ? 'done' : 'empty', results: r.results || [], instant: r.instant || null }
              : t
          )
        );
      } catch {
        if (!alive.current) return;
        if (AppState.currentState !== 'active') {
          pausedRef.current[id] = q;
          return;
        }
        retryRef.current[id] = setTimeout(() => {
          if (!stillOn(id, q)) return;
          if (AppState.currentState !== 'active') pausedRef.current[id] = q;
          else void attempt(id, q);
        }, 4000);
      }
    },
    [stillOn]
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') return;
      const paused = pausedRef.current;
      pausedRef.current = {};
      Object.entries(paused).forEach(([id, q]) => {
        if (stillOn(id, q)) void attempt(id, q);
      });
    });
    return () => sub.remove();
  }, [attempt, stillOn]);

  const fetchResults = useCallback(
    (id: string, q: string) => {
      cancelRetry(id);
      patchTab(id, { status: 'loading', results: [], instant: null });
      void attempt(id, q);
    },
    [attempt, cancelRetry, patchTab]
  );

  // Pressables do not take focus in RN: leaving the address bar (toolbar, results, menus) must blur it explicitly, or the
  // keyboard and the typed text stay behind while the page underneath changes.
  const leaveAddr = () => {
    addrRef.current?.blur();
    Keyboard.dismiss();
  };

  // URLs are never rendered inside the app: they open the real browser.
  const openExternal = (url: string) => {
    leaveAddr();
    Linking.openURL(fullUrl(url)).catch(() => {});
  };

  const navigate = (id: string, q: string) => {
    const t = tabsRef.current.find((x) => x.id === id);
    if (!t) return;
    cancelRetry(id);
    setTabs((prev) =>
      prev.map((x) => (x.id === id ? { ...x, stack: [...x.stack.slice(0, x.idx + 1), q], idx: x.idx + 1, status: q ? 'loading' : 'idle', results: [], instant: null } : x))
    );
    if (q) {
      if (!t.priv) setHist((p) => [{ q, t: Date.now() }, ...p.filter((h) => h.q !== q)].slice(0, 100));
      fetchResults(id, q);
    }
  };

  const submit = (raw: string) => {
    const q = raw.trim();
    if (!q) return;
    // Hidden door: this exact code opens the chat. It is never searched, never stored in history.
    if (secretCode && q === secretCode) {
      setAddr('');
      setNtpQ('');
      setAddrFocused(false);
      addrRef.current?.blur();
      Keyboard.dismiss();
      onSecret();
      return;
    }
    addrRef.current?.blur();
    Keyboard.dismiss();
    setAddrFocused(false);
    setNtpQ('');
    if (looksLikeUrl(q)) {
      if (!tab.priv) setHist((p) => [{ q, t: Date.now() }, ...p.filter((h) => h.q !== q)].slice(0, 100));
      openExternal(q);
      return;
    }
    navigate(tab.id, q);
  };

  const go = (delta: number) => {
    const t = tab;
    const ni = t.idx + delta;
    if (ni < 0 || ni >= t.stack.length) return;
    leaveAddr();
    cancelRetry(t.id);
    const q = t.stack[ni];
    patchTab(t.id, { idx: ni, status: q ? 'loading' : 'idle', results: [], instant: null });
    if (q) fetchResults(t.id, q);
  };

  const reload = () => {
    leaveAddr();
    if (query) fetchResults(tab.id, query);
    else loadFeed();
  };

  const addTab = (priv = false) => {
    leaveAddr();
    const t = mkTab(priv);
    setTabs((p) => [...p, t]);
    setActiveId(t.id);
    setShowTabs(false);
    setSheet(null);
  };
  const closeTab = (id: string) => {
    cancelRetry(id);
    const next = tabs.filter((t) => t.id !== id);
    if (!next.length) {
      const t = mkTab();
      setTabs([t]);
      setActiveId(t.id);
      return;
    }
    setTabs(next);
    if (id === activeId) setActiveId(next[next.length - 1].id);
  };

  /* ── menu actions ── */
  const openSheet = (s: SheetName) => setSheet(s);
  const shareUrl = () => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(query)}`;
  const doShare = async () => {
    setSheet(null);
    try {
      // Android sends `message`, iOS sends `url` (giving both makes iOS share the link twice).
      await Share.share(Platform.OS === 'ios' ? { title: query, url: shareUrl() } : { title: query, message: shareUrl() });
    } catch {
      try {
        await Clipboard.setStringAsync(shareUrl());
        say('Link copied');
      } catch {
        /* cancelled */
      }
    }
  };
  const addFavorite = () => {
    setSheet(null);
    if (favs.some((f) => f.query === query)) return say('Already in favourites');
    setFavs((p) => [{ id: uid(), title: query, query }, ...p]);
    say('Added to favourites');
  };
  const toggleDesktop = () => {
    setSheet(null);
    setSettings((s) => ({ ...s, desktop: !s.desktop }));
    say(settings.desktop ? 'Mobile site' : 'Desktop site');
  };
  const cycleZoom = () => {
    const next = ZOOMS[(ZOOMS.indexOf(settings.zoom) + 1) % ZOOMS.length];
    setSettings((s) => ({ ...s, zoom: next }));
    say(`Zoom ${next}%`);
  };
  // There is no window.find(): the first result whose title or snippet contains the text is highlighted and scrolled to.
  const runFind = (text: string) => {
    if (!text) return;
    const t = text.toLowerCase();
    const i = tab.results.findIndex((r) => (r.title ?? '').toLowerCase().includes(t) || (r.snippet ?? '').toLowerCase().includes(t));
    if (i < 0) say('No matches');
    else setFindHit({ index: i, nonce: Date.now() });
  };
  const startVoice = () => say('Voice search is not supported on this device');
  const doPrint = () => {
    setSheet(null);
    setTimeout(() => say('Printing is not available on this device'), 150);
  };

  const wallpaperOn = Boolean(onStart && !tab.priv && settings.wallpaper && feed?.wallpaper);

  // Android Back: close whatever is open (sheet, tab switcher, find bar), then step back in the tab's history. Only when
  // there is nothing left does it fall through (return false) so the system leaves the app. Registered once; the latest
  // closure lives in backRef.
  useEffect(() => {
    backRef.current = () => {
      if (sheet) {
        setSheet(null);
        return true;
      }
      if (showTabs) {
        setShowTabs(false);
        return true;
      }
      if (findOpen) {
        setFindOpen(false);
        setFindHit(null);
        return true;
      }
      if (tab.idx > 0) {
        go(-1);
        return true;
      }
      return false;
    };
  });
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => backRef.current());
    return () => sub.remove();
  }, []);
  const initial = profile ? (profile.trim()[0]?.toUpperCase() ?? '') : '';
  const zoom = settings.desktop ? 0.85 : settings.zoom / 100;

  /* ───────────── render ───────────── */
  return (
    <KeyboardAvoidingView behavior="padding" style={styles.flex}>
      {/* the status-bar icons follow what is drawn under them (this instance is mounted after the app's own) */}
      <StatusBar style={dark || wallpaperOn ? 'light' : 'dark'} />
      <View style={[styles.root, { backgroundColor: T.page }]}>
        {/* address bar (search pages only — the start page has its search bar at the bottom) */}
        {!onStart && (
          <View style={[styles.addrWrap, { paddingTop: Math.max(10, insets.top), borderBottomColor: T.line, backgroundColor: T.page }]}>
            <View style={[styles.addrPill, { backgroundColor: T.bar, borderColor: addrFocused ? tw.sky400 : 'transparent' }]}>
              {addrFocused ? <Search size={16} color={T.sub} /> : <Lock size={16} color={tw.emerald500} />}
              <TextInput
                ref={addrRef}
                value={addr}
                onChangeText={setAddr}
                placeholder="Search or enter web address"
                placeholderTextColor={PLACEHOLDER}
                keyboardType="url"
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                autoComplete="off"
                returnKeyType="go"
                selectTextOnFocus
                submitBehavior="blurAndSubmit"
                onFocus={() => setAddrFocused(true)}
                onBlur={() => setAddrFocused(false)}
                onSubmitEditing={() => submit(addr)}
                style={[styles.input, { color: T.text }]}
              />
              {addr && addrFocused ? (
                <Pressable onPress={() => setAddr('')} accessibilityLabel="Clear" hitSlop={8}>
                  <X size={16} color={T.sub} />
                </Pressable>
              ) : (
                <Press scale={0.9} onPress={reload} accessibilityLabel="Refresh" hitSlop={8}>
                  <RotateCw size={16} color={T.sub} />
                </Press>
              )}
            </View>
            {findOpen && (
              <View style={[styles.findPill, { backgroundColor: T.bar }]}>
                <TextSearch size={16} color={T.sub} />
                <TextInput
                  autoFocus
                  value={findText}
                  onChangeText={setFindText}
                  onSubmitEditing={() => runFind(findText)}
                  placeholder="Find on page"
                  placeholderTextColor={PLACEHOLDER}
                  returnKeyType="search"
                  submitBehavior="submit"
                  style={[styles.input, { color: T.text }]}
                />
                <Pressable onPress={() => runFind(findText)} hitSlop={6}>
                  <Text style={styles.findBtn}>Find</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    setFindOpen(false);
                    setFindHit(null);
                  }}
                  accessibilityLabel="Close find"
                  hitSlop={8}
                >
                  <X size={16} color={T.sub} />
                </Pressable>
              </View>
            )}
          </View>
        )}

        {onStart ? (
          <StartPage
            T={T}
            tab={tab}
            settings={settings}
            links={links}
            feed={feed}
            hn={hn}
            initial={initial}
            wallpaperOn={wallpaperOn}
            openSheet={openSheet}
            openExternal={openExternal}
          />
        ) : (
          <ResultsPage T={T} tab={tab} query={query} zoom={zoom} find={findHit} openExternal={openExternal} />
        )}

        {/* bottom search bar on the start page */}
        {onStart && (
          <View style={[styles.ntpWrap, { backgroundColor: T.toolbar }]}>
            <View style={[styles.ntpPill, { backgroundColor: dark ? '#2d2d2d' : tw.slate100 }]}>
              <LinearGradient colors={[tw.sky500, tw.emerald400]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.ntpLogo}>
                <Search size={16} color={tw.white} />
              </LinearGradient>
              <TextInput
                value={ntpQ}
                onChangeText={setNtpQ}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                autoComplete="off"
                returnKeyType="search"
                placeholder="Search or type web address"
                placeholderTextColor="rgba(156,163,175,0.7)"
                onSubmitEditing={() => submit(ntpQ)}
                style={[styles.input, { color: T.text }]}
              />
              <Press scale={0.9} onPress={startVoice} accessibilityLabel="Voice search" style={styles.micBtn}>
                <Mic size={20} color={T.icon} />
              </Press>
            </View>
          </View>
        )}

        {/* toolbar */}
        <View style={[styles.toolbar, { borderTopColor: T.line, backgroundColor: T.toolbar, paddingBottom: keyboardVisible ? 8 : Math.max(8, insets.bottom) }]}>
          <Press scale={0.9} onPress={() => go(-1)} disabled={tab.idx === 0} accessibilityLabel="Back" style={styles.toolBtn}>
            <ChevronLeft size={24} color={tab.idx === 0 ? T.disabled : T.icon} />
          </Press>
          <Press scale={0.9} onPress={() => go(1)} disabled={tab.idx >= tab.stack.length - 1} accessibilityLabel="Forward" style={styles.toolBtn}>
            <ChevronRight size={24} color={tab.idx >= tab.stack.length - 1 ? T.disabled : T.icon} />
          </Press>
          <Press scale={0.9} onPress={() => addTab(tab.priv)} accessibilityLabel="New tab" style={styles.toolBtn}>
            <Plus size={24} color={T.icon} />
          </Press>
          <Press
            scale={0.9}
            onPress={() => {
              leaveAddr();
              setShowTabs(true);
            }}
            accessibilityLabel="Tabs"
            style={styles.toolBtn}
          >
            <View style={[styles.tabsBox, { borderColor: dark ? tw.white : tw.slate700 }]}>
              <Text style={[styles.tabsCount, { color: dark ? tw.white : tw.slate700 }]}>{tabs.length}</Text>
            </View>
          </Press>
          <Press
            scale={0.9}
            onPress={() => {
              leaveAddr();
              setMenuPage(0);
              setSheet('menu');
            }}
            accessibilityLabel="Menu"
            style={styles.toolBtn}
          >
            <MenuIcon size={24} color={T.icon} />
          </Press>
        </View>

        {/* toast */}
        {toast && (
          <View pointerEvents="none" style={[styles.toastWrap, { bottom: insets.bottom + 120 }]}>
            <View style={[styles.toast, shadowXl]}>
              <Text style={styles.toastText}>{toast}</Text>
            </View>
          </View>
        )}

        {/* sheets */}
        <BrowserSheets
          sheet={sheet}
          setSheet={setSheet}
          onStart={onStart}
          settings={settings}
          setSettings={setSettings}
          favs={favs}
          setFavs={setFavs}
          hist={hist}
          setHist={setHist}
          links={links}
          setLinks={setLinks}
          profile={profile}
          setProfile={setProfile}
          feed={feed}
          initial={initial}
          menuPage={menuPage}
          setMenuPage={setMenuPage}
          navigate={(q) => navigate(tab.id, q)}
          openExternal={openExternal}
          addTab={addTab}
          addFavorite={addFavorite}
          toggleDesktop={toggleDesktop}
          cycleZoom={cycleZoom}
          doShare={() => void doShare()}
          openFind={() => {
            setFindHit(null);
            setFindOpen(true);
          }}
          doPrint={doPrint}
          say={say}
        />

        {/* tab switcher */}
        {showTabs && (
          <TabSwitcher
            dark={dark}
            tabs={tabs}
            activeId={activeId}
            onSelect={(id) => {
              setActiveId(id);
              setShowTabs(false);
            }}
            onCloseTab={closeTab}
            onDone={() => setShowTabs(false)}
            onAdd={addTab}
          />
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  root: { flex: 1, flexDirection: 'column', overflow: 'hidden', position: 'relative' },
  addrWrap: { paddingHorizontal: 12, paddingBottom: 8, borderBottomWidth: 1 },
  addrPill: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 44, borderRadius: 9999, paddingHorizontal: 14, borderWidth: 1 },
  findPill: { marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8, height: 40, borderRadius: 9999, paddingHorizontal: 14 },
  findBtn: { fontSize: 14, lineHeight: 20, fontWeight: '500', color: tw.sky500 },
  input: { flex: 1, minWidth: 0, fontSize: 16, paddingVertical: 0, paddingHorizontal: 0, backgroundColor: 'transparent' },
  ntpWrap: { paddingHorizontal: 12, paddingBottom: 8, paddingTop: 4 },
  ntpPill: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 48, borderRadius: 9999, paddingHorizontal: 10 },
  ntpLogo: { width: 32, height: 32, borderRadius: 9999, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  micBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around', borderTopWidth: 1, paddingTop: 4 },
  toolBtn: { width: 48, height: 44, alignItems: 'center', justifyContent: 'center' },
  tabsBox: { minWidth: 24, height: 24, paddingHorizontal: 4, borderRadius: 6, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  tabsCount: { fontSize: 12, lineHeight: 16, fontWeight: '700' },
  toastWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 50 },
  toast: { maxWidth: '85%', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 9999, backgroundColor: 'rgba(0,0,0,0.85)' },
  toastText: { color: tw.white, fontSize: 13, lineHeight: 18 },
});
