// Android foreground service for an ongoing call (microphone / camera type). Without it Android 14+ stops the microphone
// as soon as the app leaves the foreground. Implemented by the local Expo module in mobile/modules/call-service; if that
// module is not in the build, calls still work while the app is in front.
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

type Native = {
  start: (title: string, text: string, withCamera: boolean) => Promise<void> | void;
  stop: () => Promise<void> | void;
};

const native: Native | null = Platform.OS === 'android' ? requireOptionalNativeModule<Native>('CallService') : null;

let running = false;

export const callService = {
  available: Boolean(native),
  async start(withCamera: boolean) {
    if (!native) return;
    try {
      await native.start('E-Browser', 'Running in the background', withCamera);
      running = true;
    } catch (e) {
      console.warn('[callService] start failed', e);
    }
  },
  async stop() {
    if (!native || !running) return;
    running = false;
    try {
      await native.stop();
    } catch {
      /* ignore */
    }
  },
};
