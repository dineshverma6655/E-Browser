import { NextResponse } from 'next/server';
import { getServices } from '../../../../server/services';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Download of the Android app (APK). Where the file lives is decided by the environment:
//   APK_URL      a direct link (any host that serves the file), or
//   R2 storage   the object `app/e-browser.apk` in the existing R2 bucket (upload it with `npm run apk:upload -- <file.apk>`;
//                APK_R2_KEY changes the object name). It is handed out with a short-lived signed link.
// GET /api/apk?info=1 -> { available, size } (the start page asks this to decide whether to show the Download button)
// GET /api/apk        -> redirect to the file
const KEY = process.env.APK_R2_KEY || 'app/e-browser.apk';
const FILENAME = 'E-Browser.apk';
const MIME = 'application/vnd.android.package-archive';
const NO_STORE = { 'Cache-Control': 'no-store' };

// Only a FOUND file is remembered (60 s, to save R2 calls from the start page's availability check). "Not found" is never
// remembered: otherwise an APK uploaded a moment ago, or a one-off R2 error, would keep answering "not available".
// The real download (fresh = true) always asks R2 again.
let cached: { at: number; size: number } | null = null;
async function r2Size(media: { head: (key: string) => Promise<number | null> }, fresh: boolean) {
  if (!fresh && cached && Date.now() - cached.at < 60_000) return cached.size;
  const size = await media.head(KEY);
  cached = size ? { at: Date.now(), size } : null;
  return size;
}

export async function GET(req: Request) {
  const info = new URL(req.url).searchParams.has('info');
  const direct = (process.env.APK_URL || '').trim();
  const { media } = getServices();

  let source: 'url' | 'r2' | null = /^https?:\/\//i.test(direct) ? 'url' : null;
  let size: number | null = null;
  if (!source && media.enabled) {
    size = await r2Size(media, !info);
    if (size) source = 'r2';
  }

  if (info) return NextResponse.json({ available: Boolean(source), size }, { headers: NO_STORE });
  if (!source) return NextResponse.json({ error: 'not-available' }, { status: 404, headers: NO_STORE });

  const target = source === 'url' ? direct : await media.downloadUrl(KEY, { filename: FILENAME, contentType: MIME });
  return NextResponse.redirect(target, { status: 302, headers: NO_STORE });
}
