import nodeCrypto from 'node:crypto';

export function getRandomValues(arr) {
  nodeCrypto.getRandomValues(arr);
  return arr;
}
export const randomUUID = () => nodeCrypto.randomUUID();
export async function digestStringAsync() {
  throw new Error('expo-crypto stub: digestStringAsync not implemented');
}
