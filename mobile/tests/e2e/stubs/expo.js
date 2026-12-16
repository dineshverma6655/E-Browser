// `expo`: only requireOptionalNativeModule is used (lib/callService.ts). Default: a recorder named CallService
// (E2E_CALL_SERVICE=none makes it "module not in the build" = null, so callService is a no-op).
import E from './e2e-state';

export function requireOptionalNativeModule(name) {
  if (name !== 'CallService' || process.env.E2E_CALL_SERVICE === 'none') return null;
  return {
    start: async (title, text, withCamera) => {
      E.log('callService.start', { title, text, withCamera });
    },
    stop: async () => {
      E.log('callService.stop');
    },
  };
}
