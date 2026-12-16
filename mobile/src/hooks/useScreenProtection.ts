// Screenshot / screen-recording protection for the hidden app. The web app could only deter (blur the page when it
// lost focus, catch PrintScreen); a native app really blocks capture with FLAG_SECURE (expo-screen-capture).
//
//  - while `active`: preventScreenCaptureAsync('chat') (also blanks the app-switcher preview), and a screenshot
//    listener that calls `onAttempt` so the partner is told, exactly like the web's `flagAttempt`
//  - returns { shielded } = the app is not in front (or a screenshot was just attempted), so the caller can draw an
//    opaque cover over the chat (the web blurred the whole page on `visibilitychange` / `blur` and for 1.5 s after an attempt)
import { useEffect, useRef, useState } from 'react';
import { AppState, Platform, type AppStateStatus } from 'react-native';
import * as ScreenCapture from 'expo-screen-capture';
import { systemDialogOpen } from '../lib/systemDialog';

const CAPTURE_KEY = 'chat';
const ATTEMPT_SHIELD_MS = 1500; // the cover stays up this long after a screenshot attempt (web: 1500 ms)
let permissionAsked = false; // the screenshot-listener permission is only ever requested once per app run

// prevent / allow are asynchronous native calls: when `active` flips off and on again within one tick, an `allow` from the
// old effect could resolve AFTER the new `prevent` and leave the screen capturable. Run them strictly one after another.
let captureQueue: Promise<void> = Promise.resolve();
const runCaptureCall = (task: () => Promise<void>) => {
  captureQueue = captureQueue.then(task).catch(() => {
    /* some devices cannot attach a secure surface; nothing else to do */
  });
};

export function useScreenProtection(active: boolean, onAttempt?: () => void): { shielded: boolean } {
  const [appState, setAppState] = useState<AppStateStatus>(() => (AppState.currentState as AppStateStatus | null) || 'active');
  const [attempt, setAttempt] = useState(false);
  const onAttemptRef = useRef(onAttempt);
  useEffect(() => {
    onAttemptRef.current = onAttempt;
  }, [onAttempt]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      // Android reports 'background' while one of the app's OWN system dialogs (permission prompt, share sheet, gallery
      // picker) is open: that is not "the person left the app", so no cover is drawn behind the dialog.
      setAppState(state !== 'active' && systemDialogOpen() ? 'active' : state);
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let listener: { remove: () => void } | null = null;
    let attemptTimer: ReturnType<typeof setTimeout> | null = null;

    runCaptureCall(() => ScreenCapture.preventScreenCaptureAsync(CAPTURE_KEY));

    (async () => {
      try {
        // Android 14+ needs no permission for the listener; Android 13 and lower need the media/storage read permission.
        if (Platform.OS === 'android' && Number(Platform.Version) < 34 && !permissionAsked) {
          permissionAsked = true;
          const current = await ScreenCapture.getPermissionsAsync();
          if (!current.granted && current.canAskAgain) await ScreenCapture.requestPermissionsAsync();
        }
      } catch {
        /* the listener is simply not available then */
      }
      if (cancelled) return;
      try {
        listener = ScreenCapture.addScreenshotListener(() => {
          // cover the chat for a moment, like the web, and tell the partner
          setAttempt(true);
          if (attemptTimer) clearTimeout(attemptTimer);
          attemptTimer = setTimeout(() => setAttempt(false), ATTEMPT_SHIELD_MS);
          onAttemptRef.current?.();
        });
      } catch {
        listener = null;
      }
    })();

    return () => {
      cancelled = true;
      listener?.remove();
      if (attemptTimer) clearTimeout(attemptTimer);
      setAttempt(false);
      runCaptureCall(() => ScreenCapture.allowScreenCaptureAsync(CAPTURE_KEY));
    };
  }, [active]);

  return { shielded: active && (appState !== 'active' || attempt) };
}
