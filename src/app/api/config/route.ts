import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type IceServer = { urls: string | string[]; username?: string; credential?: string };

// Public relay servers PeerJS itself ships with. They are a best-effort fallback so calls between two different mobile
// networks have *something* to relay through even before a private TURN server is configured.
const FALLBACK_TURN: IceServer = {
  urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'],
  username: 'peerjs',
  credential: 'peerjsp',
};

// Short-lived credentials from a managed TURN service (free tiers are plenty for a 2-person app).
//   Cloudflare Calls TURN: CF_TURN_KEY_ID + CF_TURN_API_TOKEN
//   Metered:               METERED_APP (e.g. "myapp" for myapp.metered.live) + METERED_API_KEY
async function managedTurn(): Promise<IceServer[]> {
  const out: IceServer[] = [];
  try {
    const keyId = process.env.CF_TURN_KEY_ID;
    const token = process.env.CF_TURN_API_TOKEN;
    if (keyId && token) {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(4000),
      });
      if (r.ok) {
        const j = await r.json();
        if (j && j.iceServers) out.push(...(Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers]));
      } else console.warn('> Cloudflare TURN refused:', r.status);
    }
  } catch (e: any) {
    console.warn('> Cloudflare TURN failed:', e && e.message);
  }
  try {
    const app = process.env.METERED_APP;
    const key = process.env.METERED_API_KEY;
    if (app && key) {
      const r = await fetch(`https://${app}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const j = await r.json();
        if (Array.isArray(j)) out.push(...j);
      } else console.warn('> Metered TURN refused:', r.status);
    }
  } catch (e: any) {
    console.warn('> Metered TURN failed:', e && e.message);
  }
  return out;
}

// Public config for the browser (STUN/TURN servers).
export async function GET() {
  const stun: IceServer[] = (process.env.NEXT_PUBLIC_STUN_SERVERS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((urls) => ({ urls }));

  const iceServers: IceServer[] = [...stun];

  const turnUrl = process.env.TURN_URL || process.env.NEXT_PUBLIC_TURN_URL;
  if (turnUrl) {
    iceServers.push({
      urls: turnUrl.split(',').map((s) => s.trim()),
      username: process.env.TURN_USERNAME || process.env.NEXT_PUBLIC_TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL || process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
    });
  }
  const managed = await managedTurn();
  iceServers.push(...managed);

  // Own/managed TURN configured -> use only that. Otherwise fall back to the public PeerJS relays.
  const hasOwnTurn = Boolean(turnUrl) || managed.length > 0;
  if (!hasOwnTurn) iceServers.push(FALLBACK_TURN);

  return NextResponse.json(
    { iceServers, turn: hasOwnTurn ? 'own' : 'public-fallback' },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
