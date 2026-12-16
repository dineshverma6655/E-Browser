// Builds fixes/socket.patched.ts = a COPY of mobile/src/lib/socket.ts with the proposed fixes applied (the real file is never touched).
// Used to prove that the fixes proposed in the report really cure the failing scenarios:
//   node fixes/make-patched.js && RT_SOCKET_TS=fixes/socket.patched.ts node run.js --attach --only "..."
const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '..', '..', '..', 'src', 'lib', 'socket.ts');
const OUT = path.resolve(__dirname, 'socket.patched.ts');
let s = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');
const only = (process.argv[2] || 'all').split(',');
const on = (k) => only.includes('all') || only.includes(k);

function patch(label, from, to) {
  if (!s.includes(from)) throw new Error(`patch "${label}": anchor not found - socket.ts changed?`);
  s = s.replace(from, to);
}

// the copy lives in another folder: keep the import of ./backend working
patch('import', "import { backendUrl } from './backend';", `import { backendUrl } from ${JSON.stringify(path.resolve(__dirname, '..', '..', '..', 'src', 'lib', 'backend').replace(/\\/g, '/'))};`);

if (on('disconnect')) {
  // D1: disconnect() must be final. A long poll that is still in flight when disconnect() is called must not bring the socket back.
  patch(
    'disconnect',
    "    const res = await this.request('heartbeat', { wait: true, stamp: this.stamp, have });\n",
    "    const res = await this.request('heartbeat', { wait: true, stamp: this.stamp, have });\n    if (!this.wantOn) return; // FIX: disconnect() was called while this poll was in flight -> ignore its answer, never reconnect by itself\n"
  );
}

if (on('flush')) {
  // D4: when contact with the server is back (kick / any request that works) send what is waiting at once - do not wait for the long poll.
  patch(
    'kick-flush',
    "    if (!this.registered) return;\n    this.stopHeartbeat();\n    if (this.beating) {",
    "    if (!this.registered) return;\n    this.stopHeartbeat();\n    this.flushFailed(); // FIX: retry what could not be sent right away, in parallel with the new poll\n    if (this.beating) {"
  );
  patch(
    'run-flush',
    "    const ids: string[] = [];\n    for (const [name, data] of res.events || []) {",
    "    if (this.failed.length && !this.flushing) void this.flushFailed(); // FIX: any answer proves the server is reachable again\n    const ids: string[] = [];\n    for (const [name, data] of res.events || []) {"
  );
}

if (on('calls')) {
  // D2: the caller must be told "declined" / "did not answer" - rebuilt from the call entry that always reaches the caller's chat.
  patch(
    'call-entry',
    "    if (event === 'chat-message' && data && typeof data.id === 'string') {\n      this.delivered.add(data.id);\n      trim(this.delivered);\n    }",
    "    if (event === 'chat-message' && data && typeof data.id === 'string') {\n      this.delivered.add(data.id);\n      trim(this.delivered);\n      // FIX: no Pusher -> 'call-declined' / 'call-missed' never reach the caller. The call entry does: turn it into the event, once.\n      const m = data.call && data.call.outgoing === true ? /^call-(\\d+)-/.exec(data.id) : null;\n      if (m && this.lastCallId === m[1] && (data.call.status === 'declined' || data.call.status === 'missed')) {\n        this.dispatch(data.call.status === 'declined' ? 'call-declined' : 'call-missed', { id: m[1] });\n      }\n    }"
  );
}

if (on('order')) {
  // D3: after a failure, new messages must queue BEHIND the ones that did not get through (today they overtake them), and the retry
  // queue is drained in order, one by one, until empty.
  const startFlush = s.indexOf('  // Send again, in order, everything that did not get through earlier.');
  const endFlush = s.indexOf('  // Send one action, hand back the events');
  if (startFlush < 0 || endFlush < 0) throw new Error('patch "order": flushFailed anchors not found');
  s =
    s.slice(0, startFlush) +
    `  // Send again, in order, everything that did not get through earlier (FIX: loop until empty; new events queue behind).
  private async flushFailed() {
    if (this.flushing || !this.failed.length) return;
    this.flushing = true;
    try {
      while (this.failed.length) {
        const item = this.failed.shift()!;
        const res = await this.run(item[0], item[1], true);
        if (!res) {
          this.failed.unshift(item); // still no luck: keep it FIRST, wait for the next successful contact
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

` +
    s.slice(endFlush);
  patch('run-signature', 'private async run(event: string, payload: any): Promise<Reply> {', `private async run(event: string, payload: any, fromFlush = false): Promise<Reply> {
    if (!fromFlush && RETRY_EVENTS.has(event) && (this.failed.length || this.flushing)) {
      // FIX: something older is still waiting to be sent: stay behind it
      this.failed.push([event, payload]);
      void this.flushFailed();
      return null;
    }`);
  const r0 = s.indexOf('private async run(event: string');
  const r1 = s.indexOf('  private dispatch(event: string');
  s = s.slice(0, r0) + s.slice(r0, r1).split('RETRY_EVENTS.has(event)) this.failed.push').join('RETRY_EVENTS.has(event) && !fromFlush) this.failed.push').split('else if (RETRY_EVENTS.has(event)) {').join('else if (RETRY_EVENTS.has(event) && !fromFlush) {') + s.slice(r1);
}

fs.writeFileSync(OUT, s);
console.log('wrote', OUT, '(patches:', only.join(','), ')');
