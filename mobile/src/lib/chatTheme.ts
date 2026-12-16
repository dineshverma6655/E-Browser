// Chat colour theme: 'light' (warm white, default) or 'dark' (true black). Persisted under the same key as the web app.
import { useEffect, useState } from 'react';
import { kv } from './kv';
import { chatColors, type ChatColors, type ChatTheme } from './theme';

const KEY = 'chat_theme';
const listeners = new Set<(t: ChatTheme) => void>();
let current: ChatTheme | null = null;

export function readChatTheme(): ChatTheme {
  if (current) return current;
  current = kv.get(KEY) === 'dark' ? 'dark' : 'light';
  return current;
}

export function setChatTheme(t: ChatTheme) {
  current = t;
  kv.set(KEY, t);
  listeners.forEach((fn) => fn(t));
}

/** [theme, setTheme] — every mounted instance stays in sync. */
export function useChatTheme(): [ChatTheme, (t: ChatTheme) => void] {
  const [theme, setTheme] = useState<ChatTheme>(readChatTheme);
  useEffect(() => {
    listeners.add(setTheme);
    return () => {
      listeners.delete(setTheme);
    };
  }, []);
  return [theme, setChatTheme];
}

/** Resolved colours for the current theme (or a forced one, e.g. the call screen is always dark). */
export function useChatColors(force?: ChatTheme): ChatColors {
  const [theme] = useChatTheme();
  return chatColors[force || theme];
}
