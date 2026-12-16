// expo-application: only getAndroidId(). In the test every phone data dir is its own "device" (a fresh dir = a new phone) unless the scenario
// says the SAME device with E2E_ANDROID_ID (reinstall = a new data dir with the same Android ID); E2E_ANDROID_ID=none = no usable id.
import nodeCrypto from 'node:crypto';

export function getAndroidId() {
  const v = process.env.E2E_ANDROID_ID;
  if (v === 'none') return null;
  if (v) return v;
  return nodeCrypto.createHash('sha1').update(String(process.env.EB_DATA_DIR || 'default')).digest('hex').slice(0, 16);
}
