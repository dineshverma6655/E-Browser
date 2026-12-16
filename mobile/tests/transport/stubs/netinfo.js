const listeners = new Set();
const NetInfo = {
  addEventListener(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  fetch: async () => ({ isConnected: true, isInternetReachable: true }),
  // test control
  __emit(state) {
    for (const fn of Array.from(listeners)) fn(state);
  },
};
export default NetInfo;
