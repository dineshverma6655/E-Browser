// Node stand-in for the parts of react-native that the app's hook + libs use.
import E from './e2e-state';

export const AppState = {
  get currentState() {
    return E.appState.current;
  },
  addEventListener(type, fn) {
    if (type === 'change') E.appState.listeners.add(fn);
    return { remove: () => E.appState.listeners.delete(fn) };
  },
  __set(s) {
    E.appState.current = s;
    E.log('appState', s);
    for (const fn of Array.from(E.appState.listeners)) fn(s);
  },
  __listeners: () => E.appState.listeners.size,
};
export const Platform = {
  OS: 'android',
  get Version() {
    return E.androidApi || 34; // adjustable per phone: the permissions to ask depend on it
  },
  select: (o) => (o && (o.android !== undefined ? o.android : o.default)),
};
export const Dimensions = { get: () => ({ width: 360, height: 800, scale: 3, fontScale: 1 }), addEventListener: () => ({ remove() {} }) };
export const Vibration = {
  vibrate(p) {
    E.log('vibrate', p);
  },
  cancel() {
    E.log('vibrate.cancel');
  },
};
const CAM = 'android.permission.CAMERA';
const MIC = 'android.permission.RECORD_AUDIO';
export const PermissionsAndroid = {
  PERMISSIONS: { CAMERA: CAM, RECORD_AUDIO: MIC, BLUETOOTH_CONNECT: 'android.permission.BLUETOOTH_CONNECT', POST_NOTIFICATIONS: 'android.permission.POST_NOTIFICATIONS' },
  RESULTS: { GRANTED: 'granted', DENIED: 'denied', NEVER_ASK_AGAIN: 'never_ask_again' },
  async check(p) {
    E.log('perm.check', p);
    return Boolean(E.perms[p]);
  },
  async request(p) {
    E.log('perm.request', p);
    if (E.grantOnRequest) E.perms[p] = true;
    return E.perms[p] ? 'granted' : 'denied';
  },
  async requestMultiple(list) {
    E.log('perm.requestMultiple', list);
    const out = {};
    for (const p of list) {
      if (E.grantOnRequest) E.perms[p] = true;
      out[p] = E.perms[p] ? 'granted' : 'denied';
    }
    return out;
  },
};
export const NativeModules = { InCallManager: {} };
export default { AppState, Platform, Dimensions, Vibration, PermissionsAndroid, NativeModules };
