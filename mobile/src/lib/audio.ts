// Call audio routing (speaker / earpiece, proximity sensor, audio focus) via react-native-incall-manager.
// The web app routed audio with setSinkId on an <audio> element; on Android this is deterministic.
import { NativeModules } from 'react-native';

type InCall = {
  start: (o: { media?: 'audio' | 'video'; auto?: boolean; ringback?: string }) => void;
  stop: (o?: { busytone?: string }) => void;
  setForceSpeakerphoneOn: (flag: boolean | null) => void;
  setSpeakerphoneOn: (flag: boolean) => void;
  setKeepScreenOn: (flag: boolean) => void;
  startRingtone: (ringtone?: string, vibrate?: number[], iosCategory?: string, seconds?: number) => void;
  stopRingtone: () => void;
};

let mod: InCall | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  mod = NativeModules.InCallManager ? (require('react-native-incall-manager').default as InCall) : null;
} catch {
  mod = null;
}

let started = false;
let wantSpeaker = true;

export const callAudio = {
  available: Boolean(mod),
  /** Audio session for a call: voice -> earpiece, video -> loudspeaker (same default as the web app). */
  start(video: boolean) {
    if (!mod) return;
    try {
      // incall-manager's own default is the web app's rule (voice -> earpiece, video -> loudspeaker) and it keeps following
      // a headset / Bluetooth device; the route is forced only when the person presses Speaker / Earpiece.
      mod.start({ media: video ? 'video' : 'audio' });
      started = true;
      wantSpeaker = video;
    } catch (e) {
      console.warn('[audio] start failed', e);
    }
  },
  stop() {
    if (!mod) return;
    try {
      if (started) mod.stop();
    } catch {
      /* ignore */
    }
    started = false;
  },
  /** Speaker (true) or earpiece (false). Remembered and applied when the call audio starts. */
  setSpeaker(on: boolean) {
    wantSpeaker = on;
    if (!mod || !started) return;
    try {
      mod.setForceSpeakerphoneOn(on);
    } catch (e) {
      console.warn('[audio] speaker switch failed', e);
    }
  },
  get speaker() {
    return wantSpeaker;
  },
  startRingtone() {
    if (!mod) return;
    try {
      // vibration is done by the call code (Vibration.vibrate pattern); only the ringtone plays here
      mod.startRingtone('_DEFAULT_', undefined, 'default', 45);
    } catch {
      /* ignore */
    }
  },
  stopRingtone() {
    if (!mod) return;
    try {
      mod.stopRingtone();
    } catch {
      /* ignore */
    }
  },
};
