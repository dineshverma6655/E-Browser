// The chat history lives on THIS device (SQLite), so it is still there after the app is closed, locked or restarted.
// It is removed only when someone presses "Clear chat" (on either phone) or the pairing is removed.
//
// Photos / videos are files in the app's private media folder; a photo that is still a base64 data URL (one this device
// sent) is written to a file when it is saved, and comes back as a `file://` URI.
//
// Every operation runs through ONE queue, in the order it was asked for (IndexedDB did this for the web app): a "clear" that
// is pressed while a save is still writing files must come after that save, and a save must never overtake it.
import * as SQLite from 'expo-sqlite';
import type { ChatMessage } from '../types';
import { dataUrlToFile, deleteMedia, fileExists, isDataUrl, isFileUri } from './files';

const DB_NAME = 'eb-chat.db';

type Row = { owner: string; id: string; ts: number; json: string; image: string | null; video: string | null };

let dbPromise: Promise<SQLite.SQLiteDatabase | null> | null = null;

async function open(): Promise<SQLite.SQLiteDatabase | null> {
  try {
    const db = await SQLite.openDatabaseAsync(DB_NAME);
    await db.execAsync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS messages (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        json TEXT NOT NULL,
        image TEXT,
        video TEXT,
        PRIMARY KEY (owner, id)
      );
      CREATE INDEX IF NOT EXISTS messages_owner ON messages(owner);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT);
    `);
    return db;
  } catch (e) {
    console.warn('[chatStore] open failed', e);
    return null;
  }
}

const db = () => (dbPromise ||= open());

let queue: Promise<unknown> = Promise.resolve();
function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

// Turn a message into a row (a base64 photo becomes a file). null = not worth / possible to keep right now.
async function toRow(owner: string, m: ChatMessage): Promise<Row | null> {
  if (m.transfer) return null; // a file still on its way is stored once it has fully arrived / been sent
  const rest: ChatMessage = { ...m };
  let image: string | null = null;
  let video: string | null = null;
  try {
    if (isDataUrl(m.imageUrl)) {
      image = await dataUrlToFile(m.id, m.imageUrl);
      if (!image) return null;
      delete rest.imageUrl;
    } else if (isFileUri(m.imageUrl)) {
      if (!fileExists(m.imageUrl)) return null; // the file is already gone
      image = m.imageUrl;
      delete rest.imageUrl;
    }
    if (isFileUri(m.videoUrl)) {
      if (!fileExists(m.videoUrl)) return null;
      video = m.videoUrl;
      delete rest.videoUrl;
    }
  } catch {
    return null;
  }
  delete rest.progress;
  return { owner, id: m.id, ts: m.timestamp || 0, json: JSON.stringify(rest), image, video };
}

function fromRow(row: Row): ChatMessage | null {
  try {
    const msg = JSON.parse(row.json) as ChatMessage;
    if (row.image) {
      if (fileExists(row.image)) msg.imageUrl = row.image;
      else if (!msg.deleted) return null; // the file vanished: nothing to show for this message any more
    }
    if (row.video) {
      if (fileExists(row.video)) msg.videoUrl = row.video;
      else if (!msg.deleted) return null;
    }
    return msg;
  } catch {
    return null;
  }
}

export const chatStore = {
  /** Everything saved for this pairing, in display order. */
  load(owner: string): Promise<ChatMessage[]> {
    return serial(async () => {
      const d = await db();
      if (!d) return [];
      try {
        const rows = await d.getAllAsync<Row>('SELECT owner, id, ts, json, image, video FROM messages WHERE owner = ?', [owner]);
        const meta = await d.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', [`order:${owner}`]);
        let order: string[] = [];
        try {
          order = meta && meta.value ? (JSON.parse(meta.value) as string[]) : [];
        } catch {
          order = [];
        }
        const pos = new Map(order.map((id, i) => [id, i]));
        rows.sort((a, b) => (pos.has(a.id) ? (pos.get(a.id) as number) : 1e9) - (pos.has(b.id) ? (pos.get(b.id) as number) : 1e9) || a.ts - b.ts);
        return rows.map(fromRow).filter(Boolean) as ChatMessage[];
      } catch (e) {
        console.warn('[chatStore] load failed', e);
        return [];
      }
    });
  },

  /** Save these messages (added / changed), forget the removed ids, and remember the display order. */
  sync(owner: string, changed: ChatMessage[], removedIds: string[], order: string[]): Promise<boolean> {
    return serial(async () => {
      const d = await db();
      if (!d) return false;
      const rows = (await Promise.all(changed.map((m) => toRow(owner, m)))).filter(Boolean) as Row[];
      const toDelete: string[] = [];
      try {
        await d.withTransactionAsync(async () => {
          for (const r of rows) {
            // A message that lost its media (deleted for everyone) must not leave the old file behind.
            const old = await d.getFirstAsync<{ image: string | null; video: string | null }>('SELECT image, video FROM messages WHERE owner = ? AND id = ?', [owner, r.id]);
            await d.runAsync('INSERT OR REPLACE INTO messages (owner, id, ts, json, image, video) VALUES (?, ?, ?, ?, ?, ?)', [r.owner, r.id, r.ts, r.json, r.image, r.video]);
            if (old) {
              if (old.image && old.image !== r.image) toDelete.push(old.image);
              if (old.video && old.video !== r.video) toDelete.push(old.video);
            }
          }
          for (const id of removedIds) {
            const old = await d.getFirstAsync<{ image: string | null; video: string | null }>('SELECT image, video FROM messages WHERE owner = ? AND id = ?', [owner, id]);
            await d.runAsync('DELETE FROM messages WHERE owner = ? AND id = ?', [owner, id]);
            if (old) {
              if (old.image) toDelete.push(old.image);
              if (old.video) toDelete.push(old.video);
            }
          }
          await d.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [`order:${owner}`, JSON.stringify(order)]);
        });
      } catch (e) {
        /* storage full / blocked: the chat still works, it just is not kept */
        console.warn('[chatStore] sync failed', e);
        return false;
      }
      // Files go only after the rows that pointed at them are really gone.
      toDelete.forEach(deleteMedia);
      return true;
    });
  },

  /** "Clear chat" / unpair: forget everything stored for this pairing (and delete its files). */
  clear(owner: string): Promise<void> {
    return serial(async () => {
      const d = await db();
      if (!d) return;
      try {
        const rows = await d.getAllAsync<{ image: string | null; video: string | null }>('SELECT image, video FROM messages WHERE owner = ?', [owner]);
        await d.withTransactionAsync(async () => {
          await d.runAsync('DELETE FROM messages WHERE owner = ?', [owner]);
          await d.runAsync('DELETE FROM meta WHERE key = ?', [`order:${owner}`]);
        });
        rows.forEach((r) => {
          deleteMedia(r.image);
          deleteMedia(r.video);
        });
      } catch (e) {
        console.warn('[chatStore] clear failed', e);
      }
    });
  },
};
