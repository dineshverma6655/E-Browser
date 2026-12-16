// Full-screen in-app camera (photo + video) with a review step before sending. Port of the web app's
// src/components/CameraCapture.tsx: the camera light is off while reviewing, the microphone is only asked for when a
// recording starts (and the video is silent if it is refused), recordings stop by themselves at 5 minutes, and Send hands
// the file to the parent, which closes the camera. Recording problems never leave a dead end: a failed start shows a short
// notice over the live preview and the camera stays usable.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { CameraView, useCameraPermissions, useMicrophonePermissions, type CameraType } from 'expo-camera';
import { Image } from 'expo-image';
import { VideoView, useVideoPlayer } from 'expo-video';
import { LinearGradient } from 'expo-linear-gradient';
import { File } from 'expo-file-system';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { X, SwitchCamera, Send } from 'lucide-react-native';
import type { CameraCaptureProps } from './contracts';
import type { LocalFile } from '../types';
import { fileSize } from '../lib/files';
import { useChatColors } from '../lib/chatTheme';
import { alpha, mono, radius, tw } from '../lib/theme';
import { withSystemDialog } from '../lib/systemDialog';

const MAX_RECORD_SECONDS = 5 * 60;

const CAMERA_ERROR = "Camera access was denied or is not available. Allow it for E-Browser in your phone's Settings.";
const RECORD_ERROR = 'Video recording is not supported on this device.'; // only for a genuine "unsupported" failure
const RECORD_FAILED = "Couldn't record the video. Please try again.";

const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

interface Captured {
  file: LocalFile;
  kind: 'photo' | 'video';
}

/** Remove a capture that was thrown away (the web app revoked its object URL). Only ever called on files the camera wrote to the cache. */
function removeCapture(uri: string) {
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {
    /* ignore */
  }
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e ?? ''));
/** expo-camera's Android `record` rejects with MissingPermissions(RECORD_AUDIO) when `mute` is false and the microphone is not allowed. */
const isAudioPermissionError = (e: unknown) => /RECORD_AUDIO|permission/i.test(errorMessage(e));
const isUnsupportedError = (e: unknown) => /not supported|unsupported/i.test(errorMessage(e));

/** Tailwind `animate-pulse`: opacity 1 → 0.5 → 1 over 2 s, cubic-bezier(0.4, 0, 0.6, 1). */
function PulseDot() {
  const opacity = useSharedValue(1);
  useEffect(() => {
    opacity.set(withRepeat(withTiming(0.5, { duration: 1000, easing: Easing.bezier(0.4, 0, 0.6, 1) }), -1, true));
  }, [opacity]);
  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.View style={[styles.recDot, style]} />;
}

/** The recorded clip in the review step: native controls, autoplay, loop (web: <video controls autoPlay loop>). */
function ReviewVideo({ uri }: { uri: string }) {
  const player = useVideoPlayer({ uri }, (p) => {
    p.loop = true;
    p.play();
  });
  return <VideoView player={player} style={styles.media} contentFit="contain" nativeControls allowsPictureInPicture={false} fullscreenOptions={{ enable: false }} />;
}

export function CameraCapture({ onCapture, onClose }: CameraCaptureProps) {
  const insets = useSafeAreaInsets();
  const colors = useChatColors();
  const cameraRef = useRef<CameraView | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const secondsRef = useRef(0);
  const cancelledRef = useRef(false);
  const recordingRef = useRef(false);
  const busyRef = useRef(false);
  const sentRef = useRef(false);
  const capturedRef = useRef<Captured | null>(null);
  const askedCameraRef = useRef(false);
  const modeRef = useRef<'photo' | 'video'>('photo');

  const [cameraPerm, requestCameraPerm] = useCameraPermissions();
  const [micPerm, requestMicPerm] = useMicrophonePermissions();

  const [mode, setMode] = useState<'photo' | 'video'>('photo');
  const [facing, setFacing] = useState<CameraType>('back'); // 'back' = the web's 'environment'
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [mountError, setMountError] = useState<string | null>(null);
  const [permDenied, setPermDenied] = useState(false);
  const [captured, setCaptured] = useState<Captured | null>(null); // review step before sending
  const [cameraReady, setCameraReady] = useState(false);
  const [micDenied, setMicDenied] = useState(false);
  const [starting, setStarting] = useState(false); // between the shutter tap and the recording really running
  const [recordError, setRecordError] = useState<string | null>(null); // transient: shown over the live preview, never blocks the camera
  const [shown, setShown] = useState(false); // the Modal opens only after the status bar icons are light

  // The web's `error` state for the camera itself: refused / not available. Flip, mode switch and retake retry it.
  const error = mountError ?? (permDenied && !cameraPerm?.granted ? CAMERA_ERROR : null);

  // Android copies the status bar icon colour from the activity window to a Modal's window once, when the Modal opens, so
  // the light icons are set first and the Modal is shown a couple of frames later. The previous (dark) style is restored on close.
  useEffect(() => {
    StatusBar.setStyle('light');
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setShown(true));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
      StatusBar.setStyle('dark');
    };
  }, []);

  useEffect(() => {
    capturedRef.current = captured;
  }, [captured]);

  // Camera permission: ask once on open; a refusal shows the error text (the web's getUserMedia failure). When the
  // system can no longer ask, the request resolves at once with the stored refusal.
  useEffect(() => {
    if (!cameraPerm || cameraPerm.granted || askedCameraRef.current) return;
    askedCameraRef.current = true;
    withSystemDialog(() => requestCameraPerm())
      .then((r) => {
        if (!cancelledRef.current && !r.granted) setPermDenied(true);
      })
      .catch(() => {
        if (!cancelledRef.current) setPermDenied(true);
      });
  }, [cameraPerm, requestCameraPerm]);

  // Unmount: stop the timer and any recording; a capture that was never sent is removed (the parent owns a sent one).
  useEffect(
    () => () => {
      cancelledRef.current = true;
      if (timerRef.current) clearInterval(timerRef.current);
      if (recordingRef.current) {
        try {
          cameraRef.current?.stopRecording();
        } catch {
          /* ignore */
        }
      }
      if (capturedRef.current && !sentRef.current) removeCapture(capturedRef.current.file.uri);
    },
    []
  );

  const showReview = (file: LocalFile, kind: 'photo' | 'video') => {
    // The CameraView is unmounted while `captured` is set, so the camera light is off while reviewing.
    setCameraReady(false);
    setCaptured({ file, kind });
  };

  // X in the review: throw the capture away and go back to the live camera
  const discard = () => {
    if (captured) removeCapture(captured.file.uri);
    setCaptured(null);
    setMountError(null); // the live camera is mounted again: a retake retries a failed start
    setRecordError(null);
    secondsRef.current = 0;
    setSeconds(0);
  };

  const send = () => {
    if (!captured || sentRef.current) return; // a double tap must not send twice
    sentRef.current = true;
    onCapture(captured.file); // parent compresses/uploads it and closes the camera
  };

  const takePhoto = async () => {
    const cam = cameraRef.current;
    if (!cam || !cameraReady || busyRef.current) return;
    busyRef.current = true;
    try {
      // mirror={false} on the CameraView keeps the saved selfie un-mirrored even though the preview is mirrored.
      const pic = await cam.takePictureAsync({ quality: 0.92, shutterSound: false });
      if (!pic?.uri) return;
      if (cancelledRef.current) {
        removeCapture(pic.uri);
        return;
      }
      showReview({ uri: pic.uri, name: `photo-${Date.now()}.jpg`, type: 'image/jpeg', size: fileSize(pic.uri) }, 'photo');
    } catch {
      /* ignore: nothing to review */
    } finally {
      busyRef.current = false;
    }
  };

  const stopRecording = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    setRecording(false);
    recordingRef.current = false;
    try {
      cameraRef.current?.stopRecording();
    } catch {
      /* ignore */
    }
  }, []);

  const startRecording = async () => {
    // Not ready yet (the camera is still starting or remounting after a retake): ignore the tap, like takePhoto does.
    if (!cameraRef.current || !cameraReady || busyRef.current) return;
    busyRef.current = true;
    setRecordError(null);
    setStarting(true);
    try {
      // Ask for the microphone only now; record without audio if it is refused.
      let granted = Boolean(micPerm?.granted);
      if (!granted) {
        try {
          const r = await withSystemDialog(() => requestMicPerm());
          granted = r.granted;
        } catch {
          granted = false;
        }
      }
      if (cancelledRef.current) return;
      setMicDenied(!granted);
      // Let the `mute` prop reach the native view before the recording starts.
      await nextFrame();
      await nextFrame();
      if (cancelledRef.current || !cameraRef.current || modeRef.current !== 'video') return;

      setRecording(true);
      setStarting(false);
      recordingRef.current = true;
      secondsRef.current = 0;
      setSeconds(0);
      timerRef.current = setInterval(() => {
        const next = secondsRef.current + 1;
        secondsRef.current = next;
        setSeconds(next);
        if (next >= MAX_RECORD_SECONDS) stopRecording();
      }, 1000);

      const record = async () => {
        const view = cameraRef.current;
        if (!view) throw new Error('The camera is not available.');
        return view.recordAsync({ maxDuration: MAX_RECORD_SECONDS });
      };

      let result: { uri: string } | undefined;
      try {
        try {
          result = await record();
        } catch (e) {
          if (cancelledRef.current || !recordingRef.current || !isAudioPermissionError(e)) throw e;
          // The native view still had mute off when it checked the microphone: mute it and try once more.
          setMicDenied(true);
          await nextFrame();
          await nextFrame();
          if (cancelledRef.current || !recordingRef.current) return;
          result = await record();
        }
      } catch (e) {
        if (!cancelledRef.current) {
          // Back to the live camera with a short notice; Flip, the mode buttons and the shutter all still work.
          stopRecording();
          setRecordError(isUnsupportedError(e) ? RECORD_ERROR : RECORD_FAILED);
        }
        return;
      }

      if (recordingRef.current) {
        // The recording ended on its own (the 5:00 limit reached natively, or the camera stopped): the review shows 05:00 for the cap.
        const atLimit = secondsRef.current >= MAX_RECORD_SECONDS - 5;
        stopRecording();
        if (atLimit) {
          secondsRef.current = MAX_RECORD_SECONDS;
          setSeconds(MAX_RECORD_SECONDS);
        }
      }
      const uri = result?.uri;
      if (!uri) return;
      if (cancelledRef.current) {
        removeCapture(uri);
        return;
      }
      // Android also resolves with a uri when the camera was unbound mid-recording: a 0-byte file is not a video.
      const size = fileSize(uri);
      if (!size) {
        removeCapture(uri);
        return;
      }
      showReview({ uri, name: `video-${Date.now()}.mp4`, type: 'video/mp4', size }, 'video');
    } finally {
      busyRef.current = false;
      if (!cancelledRef.current) setStarting(false);
    }
  };

  const changeMode = (m: 'photo' | 'video') => {
    if (recording || starting) return;
    modeRef.current = m;
    setMode(m);
    setMountError(null); // switching mode rebinds the camera: retry a failed start
    setRecordError(null);
  };

  const flipCamera = () => {
    if (recording || starting) return;
    setFacing((f) => (f === 'back' ? 'front' : 'back'));
    setMountError(null); // like the web: restarting the stream clears the error
    setRecordError(null);
  };

  const handleShutter = () => {
    if (mode === 'photo') void takePhoto();
    else if (recording) stopRecording();
    else void startRecording();
  };

  const safeTop = Math.max(12, insets.top);
  const safeBottom = Math.max(16, insets.bottom);
  // text-slate-300 on a black surface: the light theme remaps it to #E7E5E4, the dark theme keeps slate-300.
  const errorColor = colors.theme === 'light' ? colors.onBlack : colors.text300;

  // ---------- Review step: X (top-left) = discard & retake, Send (bottom-right) ----------
  const review = captured ? (
    <View style={styles.root}>
      <View style={styles.mediaArea}>
        {captured.kind === 'photo' ? <Image source={{ uri: captured.file.uri }} style={styles.media} contentFit="contain" /> : <ReviewVideo uri={captured.file.uri} />}
      </View>

      <Pressable
        onPress={discard}
        accessibilityRole="button"
        accessibilityLabel="Discard and retake"
        style={({ pressed }) => [styles.discardBtn, { top: safeTop }, pressed && styles.scale90]}
      >
        <X size={24} color={tw.white} />
      </Pressable>

      <LinearGradient colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.8)']} style={[styles.reviewBar, { paddingBottom: Math.max(20, insets.bottom) }]}>
        <Text style={styles.reviewLabel}>{captured.kind === 'photo' ? 'Photo' : `Video · ${fmt(seconds)}`}</Text>
        <Pressable onPress={send} accessibilityRole="button" accessibilityLabel="Send" style={({ pressed }) => [styles.sendBtn, pressed && styles.scale90]}>
          <Send size={24} color={tw.white} style={styles.sendIcon} />
        </Pressable>
      </LinearGradient>
    </View>
  ) : null;

  // ---------- Live camera ----------
  const live = !captured ? (
    <View style={styles.root}>
      <View style={styles.preview}>
        {error ? (
          <View style={styles.errorWrap}>
            <Text style={[styles.errorText, { color: errorColor }]}>{error}</Text>
          </View>
        ) : cameraPerm?.granted ? (
          <CameraView
            ref={cameraRef}
            style={styles.media}
            facing={facing}
            mode={mode === 'photo' ? 'picture' : 'video'}
            mirror={false}
            mute={micDenied}
            videoQuality="720p"
            videoBitrate={2_500_000}
            animateShutter={false}
            onCameraReady={() => setCameraReady(true)}
            onMountError={() => {
              setCameraReady(false);
              setMountError(CAMERA_ERROR);
            }}
          />
        ) : null}
        {!error && recordError ? (
          <View style={styles.errorWrap} pointerEvents="none">
            <Text style={styles.noticeText}>{recordError}</Text>
          </View>
        ) : null}
      </View>

      <LinearGradient colors={['rgba(0,0,0,0.7)', 'rgba(0,0,0,0)']} style={[styles.topBar, { paddingTop: safeTop }]}>
        <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close camera" style={styles.roundBtn}>
          <X size={20} color={tw.white} />
        </Pressable>
        {recording && (
          <View style={styles.recPill}>
            <PulseDot />
            <Text style={styles.recText}>{fmt(seconds)}</Text>
          </View>
        )}
        <Pressable
          onPress={flipCamera}
          disabled={recording || starting}
          accessibilityRole="button"
          accessibilityLabel="Flip camera"
          style={[styles.roundBtn, (recording || starting) && styles.opacity40]}
        >
          <SwitchCamera size={20} color={tw.white} />
        </Pressable>
      </LinearGradient>

      <LinearGradient colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.8)']} style={[styles.bottomBar, { paddingBottom: safeBottom }]}>
        <View style={styles.modeRow}>
          {(['photo', 'video'] as const).map((m) => (
            <Pressable key={m} disabled={recording || starting} onPress={() => changeMode(m)} accessibilityRole="button" style={(recording || starting) && styles.opacity60}>
              <Text style={[styles.modeText, { color: mode === m ? tw.white : 'rgba(255,255,255,0.5)' }]}>{m}</Text>
            </Pressable>
          ))}
        </View>
        <Pressable
          onPress={handleShutter}
          disabled={Boolean(error)}
          accessibilityRole="button"
          accessibilityLabel={mode === 'photo' ? 'Take photo' : recording ? 'Stop recording' : 'Start recording'}
          style={({ pressed }) => [styles.shutter, pressed && styles.scale95, error ? styles.opacity40 : null]}
        >
          {mode === 'photo' ? <View style={styles.shutterPhoto} /> : recording ? <View style={styles.shutterStop} /> : <View style={styles.shutterVideo} />}
        </Pressable>
      </LinearGradient>
    </View>
  ) : null;

  return (
    <Modal visible={shown} animationType="none" transparent={false} statusBarTranslucent navigationBarTranslucent presentationStyle="fullScreen" onRequestClose={captured ? discard : onClose}>
      <StatusBar style="light" />
      {review ?? live}
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: tw.black },
  // live preview area (the bars float above it)
  preview: { flex: 1, overflow: 'hidden', backgroundColor: tw.black },
  media: { width: '100%', height: '100%' },
  errorWrap: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', padding: 32 },
  errorText: { fontSize: 14, lineHeight: 20, textAlign: 'center' },
  noticeText: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    color: tw.white,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: radius.xl,
    overflow: 'hidden',
    backgroundColor: alpha(tw.black, 0.6),
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  roundBtn: { width: 40, height: 40, borderRadius: radius.full, backgroundColor: alpha(tw.black, 0.4), alignItems: 'center', justifyContent: 'center' },
  recPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: radius.full,
    backgroundColor: alpha(tw.black, 0.5),
  },
  recDot: { width: 8, height: 8, borderRadius: radius.full, backgroundColor: tw.rose500 },
  recText: { color: tw.white, fontSize: 12, lineHeight: 16, ...mono },
  bottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    paddingTop: 24,
    alignItems: 'center',
    gap: 20,
  },
  modeRow: { flexDirection: 'row', alignItems: 'center', gap: 24 },
  modeText: { fontSize: 14, lineHeight: 20, fontWeight: '600', letterSpacing: 0.35, textTransform: 'uppercase' },
  shutter: { width: 72, height: 72, borderRadius: radius.full, borderWidth: 4, borderColor: tw.white, alignItems: 'center', justifyContent: 'center' },
  shutterPhoto: { width: 56, height: 56, borderRadius: radius.full, backgroundColor: tw.white },
  shutterVideo: { width: 56, height: 56, borderRadius: radius.full, backgroundColor: tw.rose500 },
  shutterStop: { width: 28, height: 28, borderRadius: radius.md, backgroundColor: tw.rose500 },
  // review step
  mediaArea: { flex: 1, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: tw.black },
  discardBtn: {
    position: 'absolute',
    left: 16,
    width: 44,
    height: 44,
    borderRadius: radius.full,
    backgroundColor: alpha(tw.black, 0.55),
    alignItems: 'center',
    justifyContent: 'center',
  },
  reviewBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 20,
    paddingTop: 40,
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
  },
  reviewLabel: { fontSize: 12, lineHeight: 16, color: 'rgba(255,255,255,0.7)', paddingBottom: 12 },
  sendBtn: {
    width: 56,
    height: 56,
    borderRadius: radius.full,
    backgroundColor: tw.indigo600,
    alignItems: 'center',
    justifyContent: 'center',
    // shadow-xl shadow-indigo-900/50
    boxShadow: '0 20px 25px -5px rgba(49,46,129,0.5), 0 8px 10px -6px rgba(49,46,129,0.5)',
  },
  sendIcon: { marginLeft: 2 },
  scale90: { transform: [{ scale: 0.9 }] },
  scale95: { transform: [{ scale: 0.95 }] },
  opacity40: { opacity: 0.4 },
  opacity60: { opacity: 0.6 },
});
