// Types, constants, helpers and persisted state of the fake browser (port of the top of src/components/FakeBrowser.tsx
// plus src/lib/browserStore.ts). Nothing here renders.
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { kv } from '../../lib/kv';
import { tw } from '../../lib/theme';

/* ───────────────────────────── types ───────────────────────────── */

export interface Result {
  title: string;
  url: string;
  snippet: string;
}
export interface Instant {
  title: string;
  text: string;
  url: string;
}
export interface NewsItem {
  id: string;
  text: string;
  url: string;
  thumb: string | null;
}
export interface ReadItem {
  id: string;
  title: string;
  desc: string;
  views: number;
  url: string;
  thumb: string | null;
}
export interface Feed {
  wallpaper: { url: string; title: string } | null;
  news: NewsItem[];
  mostRead: ReadItem[];
  featured: { title: string; extract: string; url: string; thumb: string | null } | null;
  updated: number;
}
export interface HnStory {
  id: number;
  title: string;
  url: string;
  domain: string;
  score: number;
  time: number;
  by: string;
}
export interface Tab {
  id: string;
  priv: boolean;
  stack: string[]; // '' = start page, otherwise a search query
  idx: number;
  status: 'idle' | 'loading' | 'done' | 'empty';
  results: Result[];
  instant: Instant | null;
}
export interface Settings {
  theme: 'system' | 'light' | 'dark';
  wallpaper: boolean;
  links: boolean;
  news: boolean;
  desktop: boolean;
  zoom: number;
}
export interface Fav {
  id: string;
  title: string;
  query?: string;
  url?: string;
}
export interface Hist {
  q: string;
  t: number;
}
export interface LinkItem {
  name: string;
  url: string;
}
export type SheetName =
  | 'menu'
  | 'favorites'
  | 'history'
  | 'downloads'
  | 'settings'
  | 'extensions'
  | 'signin'
  | 'customise'
  | 'addlink'
  | 'deletedata'
  | 'devices'
  | 'about'
  | null;

/* ───────────────────────────── constants ───────────────────────────── */

export const DEFAULT_SETTINGS: Settings = { theme: 'system', wallpaper: true, links: true, news: true, desktop: false, zoom: 100 };
export const ZOOMS = [100, 125, 150, 75];
export const EMPTY_FEED: Feed = { wallpaper: null, news: [], mostRead: [], featured: null, updated: 0 };

export const BUILTIN_LINKS = [
  { name: 'YouTube', url: 'https://www.youtube.com', bg: tw.red600, letter: '▶' },
  { name: 'Wikipedia', url: 'https://www.wikipedia.org', bg: tw.slate700, letter: 'W' },
  { name: 'Maps', url: 'https://www.openstreetmap.org', bg: tw.emerald600, letter: 'M' },
  { name: 'Translate', url: 'https://translate.google.com', bg: tw.blue600, letter: 'T' },
];
export const TILE_COLORS = [tw.indigo600, tw.orange500, tw.teal600, tw.pink600, tw.cyan600, tw.violet600];

/* ───────────────────────────── helpers ───────────────────────────── */

export const looksLikeUrl = (q: string) => !/\s/.test(q) && /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(q);
export const fullUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : 'https://' + u);
/** hostname without a leading `www.` (the web app used `new URL()`; Hermes' URL is partial, so a regex does the same job) */
export const hostOf = (u: string) => {
  const m = fullUrl(u).match(/^https?:\/\/(?:[^@/?#]+@)?([^:/?#]+)/i);
  return m ? m[1].toLowerCase().replace(/^www\./, '') : u;
};
export const favicon = (domain: string) => `https://icons.duckduckgo.com/ip3/${domain}.ico`;

export const agoSec = (unix: number) => {
  if (!unix) return '';
  const s = Math.max(1, Math.floor(Date.now() / 1000 - unix));
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};
export const agoMs = (ms: number) => agoSec(Math.floor(ms / 1000));

export const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
};

let seq = 1;
export const mkTab = (priv = false): Tab => ({ id: 't' + seq++, priv, stack: [''], idx: 0, status: 'idle', results: [], instant: null });
export const uid = () => Math.random().toString(36).slice(2, 9);

/* ───────────────────────────── storage (browserStore.ts) ───────────────────────────── */

// Every key is prefixed `br_`, so "Delete data" can never touch anything else that lives on this device.
const P = 'br_';

/** Same keys / JSON as the web app's localStorage. Loaded synchronously, so there is no flash of defaults. */
export function usePersisted<T>(key: string, init: T): [T, Dispatch<SetStateAction<T>>] {
  const [v, setV] = useState<T>(() => kv.getJSON<T>(P + key, init));
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    kv.setJSON(P + key, v);
  }, [key, v]);
  return [v, setV];
}

export function clearBrowserData(keys: string[]) {
  keys.forEach((k) => kv.remove(P + k));
}

/* ───────────────────────────── theme tokens ───────────────────────────── */

export interface Tokens {
  dark: boolean;
  priv: boolean;
  /** page background + its text colour */
  page: string;
  text: string;
  /** address / search pill */
  bar: string;
  /** borders */
  line: string;
  /** secondary text */
  sub: string;
  cardBg: string;
  cardRing: string;
  link: string;
  toolbar: string;
  icon: string;
  disabled: string;
}

export function makeTokens(dark: boolean, priv: boolean): Tokens {
  return {
    dark,
    priv,
    page: priv ? '#1b1530' : dark ? '#1f1f1f' : tw.white,
    text: dark ? tw.white : tw.slate900,
    bar: dark ? '#2d2d2d' : tw.slate100,
    line: dark ? 'rgba(255,255,255,0.1)' : tw.slate200,
    sub: dark ? tw.slate400 : tw.slate500,
    cardBg: dark ? '#2b2b2b' : tw.white,
    cardRing: dark ? 'rgba(255,255,255,0.1)' : tw.slate200,
    link: dark ? tw.sky400 : tw.sky700,
    toolbar: priv ? '#1b1530' : dark ? '#1f1f1f' : tw.white,
    icon: dark ? tw.white : tw.slate700,
    disabled: dark ? 'rgba(255,255,255,0.25)' : tw.slate300,
  };
}

/** Tailwind's default `::placeholder` colour (gray-400). */
export const PLACEHOLDER = '#9ca3af';
