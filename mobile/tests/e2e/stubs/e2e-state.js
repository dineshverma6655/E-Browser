// Shared harness state of ONE phone process (stubs, the rn-webrtc wrapper and the client entry all use globalThis.__e2e).
const E = (globalThis.__e2e ||= {
  rec: [], // recorder: { t, k, a } (incall-manager, vibration, permissions, keep-awake, media library, call service ...)
  perms: { 'android.permission.CAMERA': true, 'android.permission.RECORD_AUDIO': true },
  grantOnRequest: true, // what a permission prompt answers
  mediaLibrary: { granted: true },
  gum: { delayMs: 0, denyCamera: false, denyMic: false, calls: [] }, // getUserMedia failure injection (see rnwebrtc.js)
  fsFail: { afterBytes: -1, written: 0 }, // writeBytes fails once this many bytes were written (disk full); -1 = never
  netinfo: { listeners: new Set() },
  appState: { current: 'active', listeners: new Set() },
  tracks: [], // every local track getUserMedia created
  pcs: new Set(), // every RTCPeerConnection
  channels: new Set(), // every RTCDataChannel
  iceAsked: [], // the iceServers the app asked for (before the harness removed the ones that point to the Internet)
  timeline: [], // { t, k, v }
});
E.log = (k, ...a) => {
  E.rec.push({ t: Date.now(), k, a: a.length === 1 ? a[0] : a });
};
module.exports = E;
