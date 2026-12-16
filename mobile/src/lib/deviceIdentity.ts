// One phone = one permanent identity (ID + secret), even after uninstalling and reinstalling the app.
//
// Without this the app invented a random ID + secret on first launch and kept them only in its own storage, which Android deletes
// together with the app: a reinstall meant a NEW identity, and the pairing was gone. Now a fresh install first derives both from the
// phone's ANDROID_ID: a value Android keeps for the combination "this device + this app's signing key" across uninstall / reinstall
// (it changes only on a factory reset or if the APK signing key changes). The same phone therefore always signs in as the same
// account and the server hands the pairing straight back. Other apps cannot read this value (it is different per signing key).
//
// An install that already has a stored identity keeps it (nothing changes on update). No ANDROID_ID (very old phone, iOS, web):
// `null`, and the caller makes a random identity like before.
import { Platform } from 'react-native';
import * as Application from 'expo-application';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';

// A value that is known to be shared by many cheap/broken devices (and "all zeros"): not an identity.
const BAD_ANDROID_IDS = new Set(['9774d56d682e549c', '0000000000000000']);

/** @param alphabet the ID alphabet (32 characters, so every hash byte maps evenly onto it) */
export async function deviceIdentity(alphabet: string): Promise<{ id: string; secret: string } | null> {
  if (Platform.OS !== 'android') return null;
  try {
    const aid = (Application.getAndroidId() || '').toLowerCase();
    if (aid.length < 12 || BAD_ANDROID_IDS.has(aid)) return null;
    const idHex = await digestStringAsync(CryptoDigestAlgorithm.SHA256, `e-browser/id/v1/${aid}`);
    const secretHex = await digestStringAsync(CryptoDigestAlgorithm.SHA256, `e-browser/secret/v1/${aid}`);
    let id = 'P2P-';
    for (let i = 0; i < 6; i++) id += alphabet[parseInt(idHex.slice(i * 2, i * 2 + 2), 16) % alphabet.length];
    return { id, secret: secretHex.slice(0, 40) }; // 40 characters from [0-9a-f], same shape as the old random secret
  } catch {
    return null;
  }
}
