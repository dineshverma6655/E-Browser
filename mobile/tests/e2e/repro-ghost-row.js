// Reproduces (against the LOCAL throwaway backend only): a chat-message retry that arrives AFTER the receiver's messages-seen re-creates the
// server row ("ghost row"). Needs the environment up:  node dev-env.js  (then run: node repro-ghost-row.js ; stop dev-env afterwards).
// Expected on the current server: rows 1 -> 0 -> 1 (the last 1 is the ghost).
const BASE = 'http://127.0.0.1:3200/api/rt';
const { Client } = require('pg');
const call = async (u, event, payload = {}) =>
  (await fetch(BASE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: u.id, secret: u.secret, sessionId: u.id + '-s', event, payload }) })).json();
const mk = (n) => ({ id: 'P2P-' + n, secret: 'ghost-secret-' + n + '-0123456789abcdef' });
(async () => {
  const A = mk('GHSTAA'), B = mk('GHSTBB');
  const pg = new Client({ connectionString: 'postgresql://postgres:ebtest-local-only@127.0.0.1:54339/ebtest' });
  await pg.connect();
  const count = async () => (await pg.query('SELECT count(*)::int n FROM pending_messages WHERE to_id=$1', [B.id])).rows[0].n;
  await call(A, 'register-user'); await call(B, 'register-user');
  console.log('pair', JSON.stringify(await call(A, 'pair-with-partner', { targetPartnerId: B.id })).slice(0, 120));
  const msg = { id: 'msg-ghost-1', text: 'hello', timestamp: Date.now() };
  console.log('1 send           ->', JSON.stringify(await call(A, 'chat-message', { message: msg })).slice(0, 100), 'rows:', await count());
  console.log('2 B seen         ->', JSON.stringify(await call(B, 'messages-seen', { ids: [msg.id] })).slice(0, 100), 'rows:', await count());
  console.log('3 A retry (late) ->', JSON.stringify(await call(A, 'chat-message', { message: msg })).slice(0, 100), 'rows:', await count());
  await pg.query('DELETE FROM pending_messages WHERE to_id=$1 OR from_id=$1', [B.id]);
  await pg.end();
})().catch((e) => { console.error(e); process.exit(1); });
