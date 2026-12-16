// Files on this device. The web app keeps photos/videos as Blobs + object URLs; here they are real files under the app's
// private document directory (never visible in the gallery), referenced by `file://` URIs.
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import * as Legacy from 'expo-file-system/legacy';

const MEDIA_DIR = 'chat-media';

export function mediaDir(): Directory {
  const d = new Directory(Paths.document, MEDIA_DIR);
  try {
    if (!d.exists) d.create({ intermediates: true, idempotent: true });
  } catch {
    /* exists */
  }
  return d;
}

export const isFileUri = (u?: string | null): u is string => Boolean(u && u.startsWith('file://'));
export const isDataUrl = (u?: string | null): u is string => Boolean(u && u.startsWith('data:'));

/** True for files this app created under its media folder (only those are ever deleted). */
export function isOurMedia(uri?: string | null): boolean {
  if (!isFileUri(uri)) return false;
  try {
    return uri.startsWith(mediaDir().uri);
  } catch {
    return false;
  }
}

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_');

export function extFor(mime: string, fallback: string): string {
  const m = mime.toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('heic')) return 'heic';
  if (m.includes('heif')) return 'heif';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('webm')) return 'webm';
  if (m.includes('quicktime') || m.includes('mov')) return 'mov';
  if (m.includes('3gpp')) return '3gp';
  if (m.includes('mp4')) return 'mp4';
  return fallback;
}

export function mediaFile(id: string, ext: string, suffix = ''): File {
  return new File(mediaDir(), `${safeName(id)}${suffix}.${ext}`);
}

/** Parse a `data:<mime>;base64,<data>` URL. */
export function parseDataUrl(dataUrl: string): { mime: string; base64: string } | null {
  const m = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(dataUrl);
  if (!m) return null;
  return { mime: m[1] || 'image/jpeg', base64: m[2] };
}

export const base64Size = (b64: string) => Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

/** Write a data URL to a file in the media folder and return its `file://` URI. An identical file that is already there is kept. */
export async function dataUrlToFile(id: string, dataUrl: string): Promise<string | null> {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return null;
  const f = mediaFile(id, extFor(parsed.mime, 'jpg'));
  try {
    if (f.exists && f.size === base64Size(parsed.base64)) return f.uri;
    // Write next to it first, then swap, so a process kill never leaves a half-written file behind the saved row.
    const tmp = mediaFile(id, extFor(parsed.mime, 'jpg'), '.tmp');
    if (tmp.exists) tmp.delete();
    tmp.create();
    await tmp.write(parsed.base64, { encoding: 'base64' });
    if (f.exists) f.delete();
    await tmp.move(f);
    return f.uri;
  } catch (e) {
    console.warn('[files] write failed', e);
    return null;
  }
}

/** Read a file as a data URL (`data:<mime>;base64,...`). */
export async function fileToDataUrl(uri: string, mime: string): Promise<string | null> {
  try {
    const b64 = await new File(uri).base64();
    return `data:${mime};base64,${b64}`;
  } catch {
    return null;
  }
}

export function fileSize(uri: string): number {
  try {
    return new File(uri).size || 0;
  } catch {
    return 0;
  }
}

export function fileExists(uri: string): boolean {
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}

/** Delete a file we created (ignores anything else). */
export function deleteMedia(uri?: string | null) {
  if (!isOurMedia(uri)) return;
  try {
    const f = new File(uri as string);
    if (f.exists) f.delete();
  } catch {
    /* ignore */
  }
}

/** Copy a picked/captured file (content:// or file://) into the media folder. */
export async function importToMedia(id: string, sourceUri: string, mime: string, fallbackExt: string): Promise<string | null> {
  const dest = mediaFile(id, extFor(mime, fallbackExt));
  try {
    if (dest.exists) dest.delete();
    await Legacy.copyAsync({ from: sourceUri, to: dest.uri });
    return dest.uri;
  } catch (e) {
    console.warn('[files] import failed', e);
    return null;
  }
}

/** Sequential chunk writer for a file that arrives in pieces (P2P video). A failed write makes finish() fail. */
export class ChunkWriter {
  private file: File;
  private handle: ReturnType<File['open']> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private error: unknown = null;
  constructor(id: string, mime: string) {
    this.file = mediaFile(id, extFor(mime, 'mp4'));
  }
  get uri() {
    return this.file.uri;
  }
  start() {
    try {
      if (this.file.exists) this.file.delete();
      this.file.create();
      this.handle = this.file.open(FileMode.WriteOnly);
    } catch (e) {
      console.warn('[files] chunk writer open failed', e);
      this.handle = null;
      this.error = e;
    }
  }
  /** Queue a chunk; writes stay in order. */
  write(bytes: ArrayBuffer | Uint8Array): Promise<void> {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.chain = this.chain.then(async () => {
      if (this.error) return;
      try {
        if (!this.handle) throw new Error('writer closed');
        await this.handle.writeBytes(u8);
      } catch (e) {
        this.error = e;
      }
    });
    return this.chain;
  }
  get failed() {
    return this.error != null;
  }
  /** Resolves to the file URI, or null if any chunk could not be written (the partial file is deleted). */
  async finish(): Promise<string | null> {
    await this.chain;
    try {
      this.handle?.close();
    } catch {
      /* ignore */
    }
    this.handle = null;
    if (this.error) {
      try {
        if (this.file.exists) this.file.delete();
      } catch {
        /* ignore */
      }
      return null;
    }
    return this.file.uri;
  }
  abort() {
    this.error = this.error || new Error('aborted');
    this.chain = this.chain.then(() => {});
    try {
      this.handle?.close();
    } catch {
      /* ignore */
    }
    this.handle = null;
    try {
      if (this.file.exists) this.file.delete();
    } catch {
      /* ignore */
    }
  }
}

/** Read a file in fixed-size chunks (P2P video send). */
export async function* readChunks(uri: string, chunkSize: number): AsyncGenerator<Uint8Array> {
  const f = new File(uri);
  const h = f.open(FileMode.ReadOnly);
  try {
    h.offset = 0;
    const size = h.size || 0;
    while ((h.offset ?? size) < size) {
      const data = await h.readBytes(chunkSize);
      if (!data.length) break;
      yield data;
    }
  } finally {
    try {
      h.close();
    } catch {
      /* ignore */
    }
  }
}

/** Download a URL to the media folder with progress (0..1). Resolves to the `file://` URI. */
export async function downloadToMedia(id: string, url: string, mime: string, fallbackExt: string, onProgress: (p: number) => void, expectedSize?: number): Promise<string> {
  const dest = mediaFile(id, extFor(mime, fallbackExt));
  try {
    if (dest.exists) dest.delete();
  } catch {
    /* ignore */
  }
  const task = Legacy.createDownloadResumable(url, dest.uri, {}, (d) => {
    const total = d.totalBytesExpectedToWrite > 0 ? d.totalBytesExpectedToWrite : expectedSize || 1;
    onProgress(Math.min(1, d.totalBytesWritten / total));
  });
  const res = await task.downloadAsync();
  if (!res) throw new Error('download cancelled');
  if (res.status < 200 || res.status >= 300) {
    deleteMedia(dest.uri);
    throw new Error('http ' + res.status);
  }
  return dest.uri;
}

/** PUT a local file to a presigned URL (raw body, one Content-Type header) with upload progress (0..1). */
export async function uploadFile(url: string, uri: string, mime: string, onProgress: (p: number) => void): Promise<void> {
  const task = Legacy.createUploadTask(
    url,
    uri,
    { httpMethod: 'PUT', uploadType: Legacy.FileSystemUploadType.BINARY_CONTENT, headers: { 'Content-Type': mime } },
    (d) => {
      if (d.totalBytesExpectedToSend > 0) onProgress(Math.min(1, d.totalBytesSent / d.totalBytesExpectedToSend));
    }
  );
  const res = await task.uploadAsync();
  if (!res) throw new Error('network');
  if (res.status < 200 || res.status >= 300) throw new Error('upload ' + res.status);
}

/** Copy a media file to a shareable location in the cache (for "Save"). */
export async function tempCopy(uri: string, name: string): Promise<string> {
  const dest = new File(Paths.cache, name);
  try {
    if (dest.exists) dest.delete();
  } catch {
    /* ignore */
  }
  await new File(uri).copy(dest);
  return dest.uri;
}
