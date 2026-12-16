// react-native-incall-manager recorder: every call is logged ('incall.<method>').
import E from './e2e-state';

const m = {};
for (const name of ['start', 'stop', 'setForceSpeakerphoneOn', 'setSpeakerphoneOn', 'setKeepScreenOn', 'startRingtone', 'stopRingtone', 'startRingback', 'stopRingback', 'setMicrophoneMute', 'turnScreenOn', 'turnScreenOff']) {
  m[name] = (...a) => {
    E.log('incall.' + name, a.length <= 1 ? a[0] : a);
  };
}
export default m;
