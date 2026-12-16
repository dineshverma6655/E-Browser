// Permissions the app needs, asked ONCE, right when it is opened for the first time, so that no permission prompt ever interrupts a call
// or a chat later. (Photos and videos need none: the system picker / "save" dialog handle their own access.)
//
//   camera + microphone   calls, taking photos / videos
//   Bluetooth (Android 12+)   sending the call audio to a Bluetooth headset (the speaker / earpiece switch needs nothing)
//   notifications (Android 13+)   the small "running in the background" notice that keeps a call alive when the app is left
import { PermissionsAndroid, Platform } from 'react-native';
import { kv } from './kv';
import { withSystemDialog } from './systemDialog';

/** Set once the first-launch prompts have been shown (answers are the person's choice; they are not asked for again on every start). */
export const STARTUP_ASKED_KEY = 'perms_startup_asked_v1';

export function neededPermissions(): string[] {
  const P = PermissionsAndroid.PERMISSIONS;
  const api = Number(Platform.Version) || 0;
  const list: string[] = [P.CAMERA, P.RECORD_AUDIO];
  if (api >= 31) list.push(P.BLUETOOTH_CONNECT);
  if (api >= 33) list.push(P.POST_NOTIFICATIONS);
  return list;
}

export const startupPermissionsAsked = () => kv.get(STARTUP_ASKED_KEY) != null;

/**
 * 'skipped'  not Android, or the prompts were already shown on an earlier start
 * 'granted'  everything was already allowed (nothing shown)
 * 'asked'    the system prompts were shown
 */
export async function askStartupPermissions(): Promise<'skipped' | 'granted' | 'asked'> {
  if (Platform.OS !== 'android' || startupPermissionsAsked()) return 'skipped';
  try {
    const wanted = neededPermissions() as Parameters<typeof PermissionsAndroid.check>[0][];
    const have = await Promise.all(wanted.map((p) => PermissionsAndroid.check(p)));
    const missing = wanted.filter((_, i) => !have[i]);
    if (missing.length) await withSystemDialog(() => PermissionsAndroid.requestMultiple(missing));
    kv.set(STARTUP_ASKED_KEY, String(Date.now()));
    return missing.length ? 'asked' : 'granted';
  } catch {
    // not marked as asked: the next start tries again; a call asks for what it needs by itself
    return 'skipped';
  }
}
