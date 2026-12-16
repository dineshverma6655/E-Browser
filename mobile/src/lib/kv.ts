// Small synchronous key/value storage (replaces the web app's localStorage). Backed by expo-sqlite's kv-store, so the
// identity can be read before the first render, exactly like the web app does with localStorage.
import Storage from 'expo-sqlite/kv-store';

export const kv = {
  get(key: string): string | null {
    try {
      return Storage.getItemSync(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      Storage.setItemSync(key, value);
    } catch {
      /* storage unavailable */
    }
  },
  remove(key: string) {
    try {
      Storage.removeItemSync(key);
    } catch {
      /* ignore */
    }
  },
  getJSON<T>(key: string, fallback: T): T {
    const raw = kv.get(key);
    if (raw == null) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  },
  setJSON(key: string, value: unknown) {
    kv.set(key, JSON.stringify(value));
  },
};
