// The chat history lives on THIS device (IndexedDB), so it is still there after the app is closed, locked or reloaded.
// It is removed only when someone presses "Clear chat" (on either phone) or the pairing is removed.
//
// Photos / videos that exist as `blob:` URLs are stored as real Blobs and get a fresh URL when loaded again.
import type { ChatMessage } from '@/types';

const DB_NAME = 'eb-chat';
const STORE = 'messages';
const META = 'meta';

type Row = ChatMessage & { owner: string; imageBlob?: Blob; videoBlob?: Blob };

function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: ['owner', 'id'] }).createIndex('owner', 'owner');
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
const db = () => (dbPromise ||= open());

const done = (tx: IDBTransaction) =>
  new Promise<boolean>((resolve) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });

const isBlobUrl = (u?: string) => Boolean(u && u.startsWith('blob:'));

// Turn a message into something IndexedDB can keep (blob: URLs become Blobs). null = not worth / possible to keep right now.
async function toRow(owner: string, m: ChatMessage): Promise<Row | null> {
  if (m.transfer) return null; // a file still on its way is stored once it has fully arrived / been sent
  const row: Row = { ...m, owner };
  try {
    if (isBlobUrl(m.imageUrl)) {
      row.imageBlob = await (await fetch(m.imageUrl as string)).blob();
      delete row.imageUrl;
    }
    if (isBlobUrl(m.videoUrl)) {
      row.videoBlob = await (await fetch(m.videoUrl as string)).blob();
      delete row.videoUrl;
    }
  } catch {
    return null; // the object URL is already gone
  }
  return row;
}

function fromRow(row: Row): ChatMessage {
  const { owner: _owner, imageBlob, videoBlob, ...m } = row;
  void _owner;
  const msg: ChatMessage = m;
  if (imageBlob) msg.imageUrl = URL.createObjectURL(imageBlob);
  if (videoBlob) msg.videoUrl = URL.createObjectURL(videoBlob);
  return msg;
}

export const chatStore = {
  /** Everything saved for this pairing, in display order. */
  async load(owner: string): Promise<ChatMessage[]> {
    const d = await db();
    if (!d) return [];
    try {
      const tx = d.transaction([STORE, META], 'readonly');
      const rows: Row[] = await new Promise((resolve) => {
        const r = tx.objectStore(STORE).index('owner').getAll(owner);
        r.onsuccess = () => resolve((r.result || []) as Row[]);
        r.onerror = () => resolve([]);
      });
      const order: string[] = await new Promise((resolve) => {
        const r = tx.objectStore(META).get(`order:${owner}`);
        r.onsuccess = () => resolve(Array.isArray(r.result) ? r.result : []);
        r.onerror = () => resolve([]);
      });
      const pos = new Map(order.map((id, i) => [id, i]));
      rows.sort((a, b) => (pos.has(a.id) ? (pos.get(a.id) as number) : 1e9) - (pos.has(b.id) ? (pos.get(b.id) as number) : 1e9) || a.timestamp - b.timestamp);
      return rows.map(fromRow);
    } catch {
      return [];
    }
  },

  /** Save these messages (added / changed), forget the removed ids, and remember the display order. */
  async sync(owner: string, changed: ChatMessage[], removedIds: string[], order: string[]) {
    const d = await db();
    if (!d) return;
    const rows = (await Promise.all(changed.map((m) => toRow(owner, m)))).filter(Boolean) as Row[];
    try {
      const tx = d.transaction([STORE, META], 'readwrite');
      const s = tx.objectStore(STORE);
      rows.forEach((r) => s.put(r));
      removedIds.forEach((id) => s.delete([owner, id]));
      tx.objectStore(META).put(order, `order:${owner}`);
      await done(tx);
    } catch {
      /* storage full / blocked: the chat still works, it just is not kept */
    }
  },

  /** "Clear chat" / unpair: forget everything stored for this pairing. */
  async clear(owner: string) {
    const d = await db();
    if (!d) return;
    try {
      const tx = d.transaction([STORE, META], 'readwrite');
      const idx = tx.objectStore(STORE).index('owner');
      const cur = idx.openKeyCursor(IDBKeyRange.only(owner));
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) {
          tx.objectStore(STORE).delete(c.primaryKey);
          c.continue();
        }
      };
      tx.objectStore(META).delete(`order:${owner}`);
      await done(tx);
    } catch {
      /* ignore */
    }
  },
};
