import E from './e2e-state';

const active = new Set();
E.keepAwake = active;
export async function activateKeepAwakeAsync(tag = 'ExpoKeepAwakeDefaultTag') {
  active.add(tag);
  E.log('keepAwake.on', tag);
}
export async function deactivateKeepAwake(tag = 'ExpoKeepAwakeDefaultTag') {
  active.delete(tag);
  E.log('keepAwake.off', tag);
}
