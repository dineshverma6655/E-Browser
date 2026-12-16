// Colour tokens. The web app styles the chat with Tailwind "slate" classes that a generated stylesheet (chat-theme.css)
// re-maps per theme; React Native has no cascade, so every colour is resolved here instead.

export type ChatTheme = 'light' | 'dark';

export const CHAT_THEME_COLORS: Record<ChatTheme, string> = { light: '#FAF7F2', dark: '#000000' };

/** `rgba()` with the given alpha for a `#rrggbb` or `rgb(r g b)` / `rgb(r,g,b)` colour. */
export function alpha(color: string, a: number): string {
  let r = 0;
  let g = 0;
  let b = 0;
  const hex = color.match(/^#([0-9a-f]{6})$/i);
  const rgb = color.match(/^rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    r = (n >> 16) & 255;
    g = (n >> 8) & 255;
    b = n & 255;
  } else if (rgb) {
    r = Number(rgb[1]);
    g = Number(rgb[2]);
    b = Number(rgb[3]);
  } else return color;
  return `rgba(${r},${g},${b},${a})`;
}

// Tailwind defaults (dark theme uses them unchanged)
export const tw = {
  white: '#ffffff',
  black: '#000000',
  slate50: '#f8fafc',
  slate100: '#f1f5f9',
  slate200: '#e2e8f0',
  slate300: '#cbd5e1',
  slate400: '#94a3b8',
  slate500: '#64748b',
  slate600: '#475569',
  slate700: '#334155',
  slate800: '#1e293b',
  slate900: '#0f172a',
  slate950: '#020617',
  sky50: '#f0f9ff',
  sky100: '#e0f2fe',
  sky400: '#38bdf8',
  sky500: '#0ea5e9',
  sky600: '#0284c7',
  sky700: '#0369a1',
  emerald300: '#6ee7b7',
  emerald400: '#34d399',
  emerald500: '#10b981',
  emerald600: '#059669',
  indigo200: '#c7d2fe',
  indigo300: '#a5b4fc',
  indigo400: '#818cf8',
  indigo500: '#6366f1',
  indigo600: '#4f46e5',
  indigo900: '#312e81',
  indigo950: '#1e1b4b',
  rose200: '#fecdd3',
  rose300: '#fda4af',
  rose400: '#fb7185',
  rose500: '#f43f5e',
  rose600: '#e11d48',
  amber300: '#fcd34d',
  amber400: '#fbbf24',
  amber500: '#f59e0b',
  red600: '#dc2626',
  blue600: '#2563eb',
  orange500: '#f97316',
  teal600: '#0d9488',
  pink600: '#db2777',
  cyan600: '#0891b2',
  violet600: '#7c3aed',
} as const;

/** Resolved chat colours for one theme (names follow the Tailwind classes used by the web app). */
export interface ChatColors {
  theme: ChatTheme;
  /** page background (replaces the slate/indigo gradients) */
  page: string;
  bg950: string;
  bg900: string;
  bg800: string;
  bg700: string;
  bg600: string;
  bg500: string;
  border950: string;
  border800: string;
  border700: string;
  border600: string;
  text100: string;
  text200: string;
  text300: string;
  text400: string;
  text500: string;
  placeholder: string;
  /** `text-white` on an ordinary surface */
  textWhite: string;
  /** text-slate-100..400 on a black overlay */
  onBlack: string;
  indigo200: string;
  indigo300: string;
  indigo400: string;
  emerald300: string;
  emerald400: string;
  emerald500: string;
  rose200: string;
  rose300: string;
  rose400: string;
  amber300: string;
  amber400: string;
  sky200: string;
  /** accent text inside an own (indigo-600) bubble */
  bubble: { indigo200: string; indigo300: string; sky200: string; emerald300: string; emerald400: string; rose200: string; rose300: string; rose400: string; amber300: string; slate400: string; slate500: string };
  /** solid accents, same in both themes */
  indigo500: string;
  indigo600: string;
  emerald600: string;
  rose500: string;
  rose600: string;
  amber500: string;
}

const dark: ChatColors = {
  theme: 'dark',
  page: '#000000',
  bg950: 'rgb(0,0,0)',
  bg900: 'rgb(12,12,14)',
  bg800: 'rgb(24,24,27)',
  bg700: 'rgb(38,38,43)',
  bg600: 'rgb(53,53,59)',
  bg500: 'rgb(82,82,91)',
  border950: 'rgb(0,0,0)',
  border800: 'rgb(35,35,39)',
  border700: 'rgb(48,48,54)',
  border600: 'rgb(63,63,70)',
  text100: 'rgb(244,244,245)',
  text200: 'rgb(228,228,231)',
  text300: 'rgb(212,212,216)',
  text400: 'rgb(161,161,170)',
  text500: 'rgb(139,139,148)',
  placeholder: '#6B6B73',
  textWhite: '#ffffff',
  onBlack: '#ffffff',
  indigo200: tw.indigo200,
  indigo300: tw.indigo300,
  indigo400: tw.indigo400,
  emerald300: tw.emerald300,
  emerald400: tw.emerald400,
  emerald500: tw.emerald500,
  rose200: tw.rose200,
  rose300: tw.rose300,
  rose400: tw.rose400,
  amber300: tw.amber300,
  amber400: tw.amber400,
  sky200: '#bae6fd',
  bubble: { indigo200: tw.indigo200, indigo300: tw.indigo300, sky200: '#bae6fd', emerald300: tw.emerald300, emerald400: tw.emerald400, rose200: tw.rose200, rose300: tw.rose300, rose400: tw.rose400, amber300: tw.amber300, slate400: tw.slate400, slate500: tw.slate500 },
  indigo500: tw.indigo500,
  indigo600: tw.indigo600,
  emerald600: tw.emerald600,
  rose500: tw.rose500,
  rose600: tw.rose600,
  amber500: tw.amber500,
};

const light: ChatColors = {
  theme: 'light',
  page: '#FAF7F2',
  bg950: 'rgb(250,247,242)',
  bg900: 'rgb(255,255,255)',
  bg800: 'rgb(240,234,223)',
  bg700: 'rgb(230,222,208)',
  bg600: 'rgb(216,206,189)',
  bg500: 'rgb(165,157,143)',
  border950: 'rgb(250,247,242)',
  border800: 'rgb(232,225,214)',
  border700: 'rgb(219,210,195)',
  border600: 'rgb(203,191,171)',
  text100: 'rgb(28,25,23)',
  text200: 'rgb(41,37,36)',
  text300: 'rgb(68,64,60)',
  text400: 'rgb(107,100,90)',
  text500: 'rgb(122,114,102)',
  placeholder: '#9A9184',
  textWhite: '#1C1917',
  onBlack: '#E7E5E4',
  indigo200: '#3730A3',
  indigo300: '#4338CA',
  indigo400: '#4F46E5',
  emerald300: '#047857',
  emerald400: '#047857',
  emerald500: '#047857',
  rose200: '#9F1239',
  rose300: '#BE123C',
  rose400: '#BE123C',
  amber300: '#92400E',
  amber400: '#B45309',
  sky200: '#075985',
  bubble: { indigo200: '#C7D2FE', indigo300: '#C7D2FE', sky200: '#BAE6FD', emerald300: '#6EE7B7', emerald400: '#6EE7B7', rose200: '#FECDD3', rose300: '#FDA4AF', rose400: '#FDA4AF', amber300: '#FDE68A', slate400: '#E0E7FF', slate500: '#E0E7FF' },
  indigo500: tw.indigo500,
  indigo600: tw.indigo600,
  emerald600: tw.emerald600,
  rose500: tw.rose500,
  rose600: tw.rose600,
  amber500: tw.amber500,
};

export const chatColors: Record<ChatTheme, ChatColors> = { light, dark };

/** Spacing / radii used by the web app (Tailwind scale, in px). */
export const radius = { md: 6, xl: 12, '2xl': 16, '3xl': 24, full: 9999 } as const;

export const mono = { fontFamily: 'monospace' } as const;
