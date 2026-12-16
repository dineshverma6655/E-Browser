// Phone alerts (FCM) for a closed / backgrounded app.
//
// The server sends a Firebase push that looks like any browser's news / tips alert ("Weather: Clear skies expected this evening") when
// this phone is out of sight: never a name, never message text, and the same look for a call (no ringtone anywhere: the phone must
// never reveal this is a chat). This file only (1) creates the two notification channels, (2) hides notifications while the app is
// open (the chat shows everything itself), (3) hands the Firebase token to the hook, which registers it with the server.
//
// Everything is wrapped: a build without google-services.json, no Play services or a refused permission must never crash the chat.
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { AndroidImportance, AndroidNotificationVisibility } from 'expo-notifications';

// Channel ids are chosen by the server (server/push.js KINDS) - keep both lists in step.
export const CHANNEL_NEWS = 'news'; // messages
export const CHANNEL_BRIEFING = 'briefing'; // incoming call: same look, a short vibration on top of the normal notification sound
// Channels of the first test build. Android cannot change a channel's sound/importance after it exists, so they were replaced by new ids.
const OLD_CHANNELS = ['updates', 'alerts'];

let ready: Promise<void> | null = null;

// Channels have to exist BEFORE the token is requested and before the first push can arrive.
function setup(): Promise<void> {
  if (Platform.OS !== 'android') return Promise.resolve();
  if (!ready) {
    ready = (async () => {
      // While the app is on screen it already shows messages and the call screen: no banner, sound or badge on top of that.
      Notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: false,
          shouldShowList: false,
          shouldPlaySound: false,
          shouldSetBadge: false,
        }),
      });
      for (const id of OLD_CHANNELS) await Notifications.deleteNotificationChannelAsync(id).catch(() => {});
      // Names are what the person sees in Android settings: they must read like a news app. Shown openly on the lock screen: the text is
      // an innocent headline, whereas "content hidden" would draw attention.
      await Notifications.setNotificationChannelAsync(CHANNEL_NEWS, {
        name: 'Top stories',
        importance: AndroidImportance.HIGH,
        lockscreenVisibility: AndroidNotificationVisibility.PUBLIC,
        showBadge: false,
      });
      await Notifications.setNotificationChannelAsync(CHANNEL_BRIEFING, {
        name: 'Daily briefing',
        importance: AndroidImportance.HIGH,
        lockscreenVisibility: AndroidNotificationVisibility.PUBLIC,
        vibrationPattern: [0, 250],
        showBadge: false,
      });
    })().catch(() => {
      ready = null; // try again next time
    });
  }
  return ready;
}

// Firebase token of this phone, or null when it cannot be had (iOS/web, no Play services, no google-services.json, offline).
export async function getAlertToken(): Promise<string | null> {
  if (Platform.OS !== 'android') return null;
  try {
    await setup();
    const t = await Notifications.getDevicePushTokenAsync();
    return typeof t?.data === 'string' && t.data.length >= 20 ? t.data : null;
  } catch {
    return null;
  }
}

// Firebase rotates tokens now and then: tell the hook so it can register the new one.
export function onAlertTokenChange(cb: (token: string) => void): () => void {
  if (Platform.OS !== 'android') return () => {};
  try {
    const sub = Notifications.addPushTokenListener((t) => {
      if (typeof t?.data === 'string' && t.data.length >= 20) cb(t.data);
    });
    return () => sub.remove();
  } catch {
    return () => {};
  }
}

// The user is looking at the app: whatever is still in the notification shade is stale.
export function clearAlerts(): void {
  if (Platform.OS !== 'android') return;
  try {
    Notifications.dismissAllNotificationsAsync().catch(() => {});
  } catch {
    /* ignore */
  }
}
