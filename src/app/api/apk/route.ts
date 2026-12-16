import { NextResponse } from 'next/server';
import { getServices } from '../../../../server/services';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Download of the Android app (APK). Where the file lives is decided by the environment:
//   APK_URL      a direct link (any host that serves the file), or
//   R2 storage   the object `app/e-browser.apk` in the existing R2 bucket (upload it with `npm run apk:upload -- <file.apk>`;
//                APK_R2_KEY changes the object name). It is handed out with a short-lived signed link.
//   GitHub       the asset `E-Browser.apk` of the repo's latest GitHub Release. The workflow .github/workflows/build-apk.yml
//                builds the app and publishes it there, so nothing has to be set up by hand. APK_GITHUB_REPO ("owner/repo")
//                overrides the repo; on Vercel it is taken from the connected git repo.
// Order: APK_URL, then R2, then GitHub.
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

// GitHub: https://github.com/<owner>/<repo>/releases/latest/download/E-Browser.apk answers 302 (to the file) when the latest
// release has that asset and 404 when it does not. Only the 302 is looked at (redirect: 'manual'); the signed file link it
// points to is meant for GET and may refuse HEAD. As above, only a FOUND answer is remembered (60 s).
const GH_REPO = (
  process.env.APK_GITHUB_REPO ||
  (process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG ? `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}` : '') ||
  'dineshverma6655/E-Browser'
).trim();
const GH_URL = /^[\w.-]+\/[\w.-]+$/.test(GH_REPO) ? `https://github.com/${GH_REPO}/releases/latest/download/${FILENAME}` : '';
let ghFoundAt = 0;
async function githubHas(fresh: boolean) {
  if (!GH_URL) return false;
  if (!fresh && ghFoundAt && Date.now() - ghFoundAt < 60_000) return true;
  try {
    const r = await fetch(GH_URL, { method: 'HEAD', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const found = r.status >= 300 && r.status < 400 && Boolean(r.headers.get('location'));
    ghFoundAt = found ? Date.now() : 0;
    return found;
  } catch {
    ghFoundAt = 0;
    return false;
  }
}

export async function GET(req: Request) {
  const info = new URL(req.url).searchParams.has('info');
  const direct = (process.env.APK_URL || '').trim();
  const { media } = getServices();

  let source: 'url' | 'r2' | 'github' | null = /^https?:\/\//i.test(direct) ? 'url' : null;
  let size: number | null = null;
  if (!source && media.enabled) {
    size = await r2Size(media, !info);
    if (size) source = 'r2';
  }
  if (!source && (await githubHas(!info))) source = 'github';

  if (info) return NextResponse.json({ available: Boolean(source), size }, { headers: NO_STORE });
  if (!source) return NextResponse.json({ error: 'not-available' }, { status: 404, headers: NO_STORE });

  const target = source === 'url' ? direct : source === 'github' ? GH_URL : await media.downloadUrl(KEY, { filename: FILENAME, contentType: MIME });
  return NextResponse.redirect(target, { status: 302, headers: NO_STORE });
}
