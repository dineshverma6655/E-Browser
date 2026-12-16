// Constants and small pure helpers shared by the chat message list (port of the top of the web ChatSheet.tsx).
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { File } from 'expo-file-system';
import type { ChatMessage, ReplyRef } from '../../types';

export const MAX_IMAGES_PER_SEND = 20;
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
// 5 quick reactions + a "+" that opens the full picker
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢'];
export const ALL_EMOJIS = [
  '👍', '👎', '❤️', '🔥', '😂', '🤣', '😊', '😍', '🥰', '😘', '😎', '🤔',
  '😮', '😲', '😢', '😭', '😡', '🥺', '🙏', '👏', '🙌', '💪', '🤝', '👌',
  '✌️', '🤞', '🎉', '✨', '💯', '🙈', '😴', '🤗', '😅', '😉', '😇', '🤩',
  '😬', '😱', '🤯', '🥳', '😋', '😜', '🤪', '😐', '🙄', '😤', '💔', '💕',
];
export const LONG_PRESS_MS = 420;
export const SWIPE_REPLY_PX = 34; // a light slide to the right is enough
export const SWIPE_VISUAL_CAP_PX = 60;
export const SWIPE_SPRING_BACK_MS = 180;
export const FLASH_MS = 1300;
export const MENU_GRACE_MS = 600; // the finger-lift right after a long-press must not close the popup it just opened

export const replySnippet = (r: ReplyRef) => r.text || (r.kind === 'photo' ? '📷 Photo' : r.kind === 'video' ? '🎥 Video' : 'Message');
export const messageSnippet = (m: ChatMessage) =>
  m.text || (m.imageUrl || m.mediaKind === 'image' ? '📷 Photo' : m.videoUrl || m.mediaKind === 'video' ? '🎥 Video' : 'Message');

export const formatTime = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Same output as the web app's canvas pipeline: longest side at most 1280 px (never upscaled), JPEG quality 0.75,
 * returned as a `data:image/jpeg;base64,...` URL.
 *
 * `maxWidth`/`maxHeight` are load options: the picture is downsampled while it is decoded (aspect ratio kept, never
 * upscaled), so a full-resolution camera photo is never held in memory. `saveAsync` always writes a JPEG into the cache
 * folder; it is deleted again as soon as its base64 has been read, otherwise every sent photo would stay there.
 */
export async function compressImage(uri: string): Promise<string> {
  const maxDim = 1280;
  const rendered = await ImageManipulator.manipulate(uri, { maxWidth: maxDim, maxHeight: maxDim }).renderAsync();
  const out = await rendered.saveAsync({ compress: 0.75, format: SaveFormat.JPEG, base64: true });
  try {
    new File(out.uri).delete();
  } catch {
    /* already gone */
  }
  if (!out.base64) throw new Error('encode');
  return 'data:image/jpeg;base64,' + out.base64;
}
