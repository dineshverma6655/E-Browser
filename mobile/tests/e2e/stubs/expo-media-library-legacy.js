import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import E from './e2e-state';

export async function requestPermissionsAsync(writeOnly) {
  E.log('mediaLibrary.requestPermissions', writeOnly);
  return { granted: E.mediaLibrary.granted, status: E.mediaLibrary.granted ? 'granted' : 'denied', canAskAgain: true };
}
export async function saveToLibraryAsync(uri) {
  let size = -1;
  try {
    size = fs.statSync(fileURLToPath(uri)).size;
  } catch {
    /* missing */
  }
  E.log('mediaLibrary.save', { uri, size });
  if (size < 0) throw new Error('saveToLibraryAsync: file does not exist ' + uri);
}
