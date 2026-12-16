// Android reports the app as "not active" while one of ITS OWN system dialogs is open (permission prompt, share sheet, gallery
// picker). That must not count as "the person left the app": no auto-lock after 8 s, no privacy shield over the dialog.
let depth = 0;

export const systemDialogOpen = () => depth > 0;

/** Run `task` (which opens a system dialog) and keep the "left the app" logic quiet until a moment after it closes. */
export async function withSystemDialog<T>(task: () => Promise<T>): Promise<T> {
  depth++;
  try {
    return await task();
  } finally {
    // AppState 'active' arrives a little after the dialog has gone; keep the guard up until then.
    setTimeout(() => {
      depth = Math.max(0, depth - 1);
    }, 600);
  }
}
