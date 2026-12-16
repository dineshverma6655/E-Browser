// Minimal Node stand-in for the parts of react-native that src/lib/socket.ts (and config) touch.
const appStateListeners = new Set();
export const AppState = {
  currentState: 'active',
  addEventListener(type, fn) {
    if (type === 'change') appStateListeners.add(fn);
    return { remove: () => appStateListeners.delete(fn) };
  },
  // test control
  __set(s) {
    AppState.currentState = s;
    for (const fn of Array.from(appStateListeners)) fn(s);
  },
  __listeners: () => appStateListeners.size,
};
export const Platform = { OS: 'android', Version: 34, select: (o) => (o && (o.android !== undefined ? o.android : o.default)) };
export const Dimensions = { get: () => ({ width: 360, height: 800, scale: 3, fontScale: 1 }), addEventListener: () => ({ remove() {} }) };
export const Vibration = { vibrate() {}, cancel() {} };
export const PermissionsAndroid = { PERMISSIONS: {}, RESULTS: { GRANTED: 'granted' }, request: async () => 'granted', check: async () => true };
export default { AppState, Platform, Dimensions, Vibration, PermissionsAndroid };
