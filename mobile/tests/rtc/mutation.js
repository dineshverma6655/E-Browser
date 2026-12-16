'use strict';
// Harness sensitivity check + verification of proposed fixes. Copies mobile/src/rtc to mutants/<name>/rtc, applies a text patch,
// bundles it with the same shim and runs the relevant scenarios against it. The app sources are never modified.
//   node mutation.js            run all mutants (each must make its scenario FAIL) and all fixes (each must make it PASS)
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { build } = require('./build');

const SRC = path.resolve(__dirname, '..', '..', 'src', 'rtc');

const MUTANTS = [
  {
    name: 'M1-answer-no-sendrecv',
    why: 'answer(): an audio-only answer no longer flips the video line to sendrecv -> camera-on must stop working',
    file: 'peer.ts',
    from: "if (t) t.direction = 'sendrecv';",
    to: "if (t) { /* mutated */ }",
    only: 'd1,d2,o-',
    expect: 'FAIL',
  },
  {
    name: 'M2-answer-no-flush',
    why: 'answer(): early ICE candidates are never flushed -> delayed answer must fail to connect',
    file: 'peer.ts',
    from: "        await this.flushCandidates();\n        const answer = await pc.createAnswer();\n        await pc.setLocalDescription(answer);\n        this.owner._send({\n          type: 'ANSWER',\n          dst: this.peer,\n          payload: { sdp: { type: answer.type, sdp: answer.sdp }, type: 'media'",
    to: "        const answer = await pc.createAnswer();\n        await pc.setLocalDescription(answer);\n        this.owner._send({\n          type: 'ANSWER',\n          dst: this.peer,\n          payload: { sdp: { type: answer.type, sdp: answer.sdp }, type: 'media'",
    only: 'e-',
    expect: 'FAIL',
  },
  {
    name: 'M3-size-guard-off-by-one',
    why: 'send(): guard uses >= instead of > -> the exactly-256-KiB boundary frame must be refused',
    file: 'peer.ts',
    from: 'if (size > MAX_MESSAGE_BYTES) throw',
    to: 'if (size >= MAX_MESSAGE_BYTES) throw',
    only: 'b3-',
    expect: 'FAIL',
  },
  {
    name: 'M4-size-guard-removed',
    why: 'send(): no size guard -> oversize frames are sent and kill the channel',
    file: 'peer.ts',
    from: "if (size > MAX_MESSAGE_BYTES) throw new RangeError('Message is too large for the data channel');",
    to: '',
    only: 'b3-',
    expect: 'FAIL',
  },
  {
    name: 'M5-no-synthetic-open',
    why: 'signal.ts: the quiet-socket synthetic OPEN is removed -> same-token re-attach never reports open',
    file: 'signal.ts',
    from: "this.emit('message', { type: 'OPEN' });",
    to: 'void 0;',
    only: 'h2',
    expect: 'FAIL',
  },
  {
    name: 'M6-ice-failed-no-close',
    why: 'peer.ts: ICE failed no longer closes the connection -> remote hang-up is never noticed',
    file: 'peer.ts',
    from: "if (st === 'failed' || st === 'closed') this.close();",
    to: '',
    only: 'f1',
    expect: 'FAIL',
  },
  {
    name: 'M7-binary-header-be',
    why: 'frame.ts: header length written big-endian -> binary frames cannot round-trip',
    file: 'frame.ts',
    from: 'new DataView(out.buffer).setUint32(0, h.length, true);',
    to: 'new DataView(out.buffer).setUint32(0, h.length, false);',
    only: 'b0,b2',
    expect: 'FAIL',
  },
  {
    name: 'M8-listen-tracks-late',
    why: "peer.ts: 'stream' never emitted for the caller (ontrack not wired in _initiate)",
    file: 'peer.ts',
    from: "    this.localStream = stream;\n    const pc = this.makePc();\n    this.listenTracks(pc);",
    to: "    this.localStream = stream;\n    const pc = this.makePc();",
    only: 'c-',
    expect: 'FAIL',
  },
  {
    name: 'M9-reconnect-new-token',
    why: 'peer.ts: reconnect() registers with a NEW token -> a half-open registration on the server answers ID-TAKEN',
    file: 'peer.ts',
    from: '    this.disconnected = false;\n    this.socket.start(this.id, this.token);',
    to: '    this.disconnected = false;\n    this.socket.start(this.id, randomToken());',
    only: 'h2',
    expect: 'FAIL',
  },
  {
    name: 'M10-dc-close-no-pc-close',
    why: 'peer.ts: closing a connection does not close its RTCPeerConnection -> remote never sees the data channel close',
    file: 'peer.ts',
    from: '        pc.close();\n      } catch {',
    to: '      } catch {',
    only: 'f1',
    expect: 'FAIL',
  },
];

const FIXES = [
  {
    name: 'FIX-D1-utf8-length',
    why: 'exact UTF-8 length for string frames instead of length*3',
    file: 'peer.ts',
    from: "const size = typeof payload === 'string' ? payload.length * 3 : payload.byteLength;",
    to: "const size = typeof payload === 'string' ? (payload.length * 3 <= MAX_MESSAGE_BYTES ? payload.length * 3 : utf8Length(payload)) : payload.byteLength;",
    extra: (src) =>
      src.replace(
        "const randomToken =",
        "function utf8Length(s: string): number {\n  let n = 0;\n  for (let i = 0; i < s.length; i++) {\n    const c = s.charCodeAt(i);\n    if (c < 0x80) n += 1;\n    else if (c < 0x800) n += 2;\n    else if (c >= 0xd800 && c < 0xdc00) {\n      n += 4;\n      i++;\n    } else n += 3;\n  }\n  return n;\n}\n\nconst randomToken ="
      ),
    only: 'b3-',
    expect: 'PASS',
  },
  {
    name: 'FIX-D3-lost-not-for-closed',
    why: 'remember closed connection ids briefly and drop their late signalling instead of queueing it',
    file: 'peer.ts',
    from: "        const c = this.connections.get(connectionId);\n        if (c) c.handleMessage(m);\n        else {",
    to: "        const c = this.connections.get(connectionId);\n        if (c) c.handleMessage(m);\n        else if (this.closedIds.has(connectionId)) {\n          /* late ANSWER/CANDIDATE of a connection this side already closed */\n        } else {",
    extra: (src) =>
      src
        .replace("  private lost = new Map<string, SignalMessage[]>();", "  private closedIds = new Set<string>();\n  private lost = new Map<string, SignalMessage[]>();")
        .replace("    this.lost.delete(c.connectionId);\n  }", "    this.lost.delete(c.connectionId);\n    this.closedIds.add(c.connectionId);\n    if (this.closedIds.size > 200) this.closedIds.delete(this.closedIds.values().next().value as string);\n  }"),
    only: 'p-',
    expect: 'PASS',
  },
  {
    name: 'FIX-D4-no-error-after-close',
    why: 'do not report offer/answer failures of a connection the app already closed',
    file: 'peer.ts',
    from: "        console.warn('[rtc] media offer failed', e);\n        this.emit('error', e);\n        this.close();",
    to: "        if (this.closed) return;\n        console.warn('[rtc] media offer failed', e);\n        this.emit('error', e);\n        this.close();",
    only: 'p2',
    expect: 'PASS',
  },
];

function runOne(m) {
  const dir = path.join(__dirname, 'mutants', m.name, 'rtc');
  fs.rmSync(path.join(__dirname, 'mutants', m.name), { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['peer.ts', 'signal.ts', 'frame.ts']) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
  let src = fs.readFileSync(path.join(dir, m.file), 'utf8').replace(/\r\n/g, '\n');
  if (!src.includes(m.from)) return { name: m.name, error: 'patch anchor not found' };
  src = src.replace(m.from, m.to);
  if (m.extra) src = m.extra(src);
  fs.writeFileSync(path.join(dir, m.file), src);
  const out = path.join(__dirname, 'dist', m.name + '.cjs');
  return build({ rtcDir: dir, outfile: out }).then(() => {
    const r = spawnSync(process.execPath, ['suite.js', '--only', m.only, '--bundle', out], { cwd: __dirname, encoding: 'utf8', timeout: 240000 });
    const lines = r.stdout.split('\n').filter((l) => /^(PASS|FAIL|ERROR)/.test(l));
    return { name: m.name, lines, status: lines.map((l) => l.split(/\s+/)[0]) };
  });
}

(async () => {
  const only = process.argv[2];
  let bad = 0;
  for (const m of [...MUTANTS, ...FIXES].filter((x) => !only || x.name.startsWith(only))) {
    let r;
    try {
      r = await runOne(m);
    } catch (e) {
      r = { error: 'build/run failed: ' + String(e.message).split('\n')[0] };
    }
    if (r.error) {
      console.log(`!! ${m.name}: ${r.error}`);
      bad++;
      continue;
    }
    const anyFail = r.status.some((s) => s !== 'PASS');
    let ok;
    if (m.expect === 'FAIL') ok = anyFail;
    else if (m.expect === 'PASS') ok = !anyFail;
    else ok = true;
    if (!ok) bad++;
    console.log(`${ok ? 'OK ' : 'BAD'} ${m.name}  [expected ${m.expect}]  ${m.why}`);
    r.lines.forEach((l) => console.log('      ' + l.trim()));
  }
  console.log(bad ? `${bad} mutation/fix expectations NOT met` : 'all mutation/fix expectations met');
  process.exit(bad ? 1 : 0);
})();
