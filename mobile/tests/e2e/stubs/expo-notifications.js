// expo-notifications for the phone processes: no Firebase here, but everything the app does with it is recorded (E.rec, kinds "push.*")
// so the scenarios can check order and content. E.push lets a scenario change what the "phone" does (new token, no Firebase at all).
import E from './e2e-state';

const rand = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
const P = (E.push ||= {
  token: `e2e${rand()}:APA91b${rand()}${rand()}`, // what Firebase would hand to this phone
  fail: process.env.E2E_PUSH_FAIL === '1', // true = no Google Play services / no google-services.json: getDevicePushTokenAsync() throws
  listeners: new Set(),
  channels: {},
});

export const AndroidImportance = { UNKNOWN: 0, UNSPECIFIED: 1, NONE: 2, MIN: 3, LOW: 4, DEFAULT: 5, HIGH: 6, MAX: 7 };
export const AndroidNotificationVisibility = { UNKNOWN: 0, PUBLIC: 1, PRIVATE: 2, SECRET: 3 };

export function setNotificationHandler(h) {
  P.handler = h;
  // what the app answers when a push arrives while it is open
  Promise.resolve(h.handleNotification({ request: { content: {} } })).then((b) => E.log('push.handler', b));
}
export async function setNotificationChannelAsync(id, cfg) {
  P.channels[id] = cfg;
  E.log('push.channel', { id, ...cfg });
  return { id, ...cfg };
}
export async function deleteNotificationChannelAsync(id) {
  delete P.channels[id];
  E.log('push.channel.delete', id);
}
export async function getDevicePushTokenAsync() {
  E.log('push.token.request', { channels: Object.keys(P.channels) }); // channels that existed when the token was asked for
  if (P.fail) throw new Error('E_REGISTRATION_FAILED: Fetching the token failed: java.io.IOException: SERVICE_NOT_AVAILABLE');
  E.log('push.token', P.token);
  return { type: 'android', data: P.token };
}
export function addPushTokenListener(fn) {
  P.listeners.add(fn);
  E.log('push.listener.add');
  return {
    remove() {
      P.listeners.delete(fn);
      E.log('push.listener.remove');
    },
  };
}
export async function dismissAllNotificationsAsync() {
  E.log('push.dismiss');
}
