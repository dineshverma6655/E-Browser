import nodeCrypto from 'node:crypto';

export function getRandomValues(arr) {
  nodeCrypto.getRandomValues(arr);
  return arr;
}
export const randomUUID = () => nodeCrypto.randomUUID();
export const CryptoDigestAlgorithm = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA384: 'SHA-384', SHA512: 'SHA-512', MD5: 'MD5' };
export async function digestStringAsync(algorithm, data) {
  const name = String(algorithm).replace('-', '').toLowerCase(); // 'SHA-256' -> 'sha256'
  return nodeCrypto.createHash(name).update(String(data)).digest('hex'); // hex, like the real module's default
}
