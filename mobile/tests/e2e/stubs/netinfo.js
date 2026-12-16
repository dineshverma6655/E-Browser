import E from './e2e-state';

const NetInfo = {
  addEventListener(fn) {
    E.netinfo.listeners.add(fn);
    return () => E.netinfo.listeners.delete(fn);
  },
  fetch: async () => ({ isConnected: true, isInternetReachable: true }),
  // test control
  __emit(state) {
    E.log('netinfo', state);
    for (const fn of Array.from(E.netinfo.listeners)) fn(state);
  },
};
export default NetInfo;
