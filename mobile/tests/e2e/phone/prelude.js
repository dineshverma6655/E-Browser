import E from '../stubs/e2e-state';
// Runs first in the phone process (before any app module): environment differences between Node and React Native that the
// app relies on.
//
// 1. Node's (undici) WebSocket fires 'error' but NEVER 'close' when the handshake fails (readyState stays CONNECTING). Browsers and
//    react-native (OkHttp onFailure) fire error THEN close, and rtc/signal.ts relies on that ("onclose follows").
const NativeWS = globalThis.WebSocket;
globalThis.WebSocket = class RNLikeWebSocket extends NativeWS {
  constructor(url, ...rest) {
    super(url, ...rest);
    let closed = false;
    this.addEventListener('close', () => {
      closed = true;
    });
    this.addEventListener('error', () => {
      setTimeout(() => {
        if (closed || this.readyState === 1 || this.readyState === 3) return;
        const ev = new Event('close');
        ev.code = 1006;
        ev.wasClean = false;
        this.dispatchEvent(ev);
      }, 10);
    });
  }
};

// 2. Console output of the app goes to a ring buffer (the orchestrator can ask for it) AND to this process's stdout log.
E.console = [];
E.errors = [];
const fmt = (a) =>
  a
    .map((x) => {
      if (x instanceof Error) return `${x.name}: ${x.message}`;
      if (typeof x === 'string') return x;
      try {
        return JSON.stringify(x);
      } catch {
        return String(x);
      }
    })
    .join(' ');
for (const level of ['log', 'info', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...a) => {
    const line = fmt(a);
    if (/react-test-renderer is deprecated/.test(line)) return;
    E.console.push({ t: Date.now(), level, line: line.length > 600 ? line.slice(0, 600) + '...' : line });
    if (E.console.length > 400) E.console.shift();
    orig(`[${new Date().toISOString().slice(11, 23)}] ${level}: ${line.slice(0, 1500)}`);
  };
}
process.on('uncaughtException', (e) => {
  E.errors.push({ t: Date.now(), kind: 'uncaughtException', msg: String((e && e.stack) || e).slice(0, 800) });
  console.error('UNCAUGHT', (e && e.stack) || e);
});
process.on('unhandledRejection', (e) => {
  E.errors.push({ t: Date.now(), kind: 'unhandledRejection', msg: String((e && e.stack) || e).slice(0, 800) });
  console.error('UNHANDLED REJECTION', (e && e.stack) || e);
});
// the orchestrator went away: do not leave an orphan phone behind
process.on('disconnect', () => process.exit(0));
