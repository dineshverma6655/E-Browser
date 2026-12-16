// The hidden app: pairing, the chat screen, the call screen and the incoming-call screen. Port of the web
// src/components/SecretChat.tsx (same views, strings, colours and timings). It is always mounted (hidden while
// locked) so calls, messages and presence keep working behind the fake browser.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { StatusBar } from 'expo-status-bar';
import { LinearGradient } from 'expo-linear-gradient';
import * as Clipboard from 'expo-clipboard';
import {
  Copy,
  Check,
  Share2,
  Video,
  PhoneCall,
  PhoneOff,
  PhoneIncoming,
  Lock,
  Trash2,
  ShieldCheck,
  Smartphone,
  MessageSquare,
  Flame,
  PhoneMissed,
  PhoneOutgoing,
  Phone,
  Volume2,
  Ear,
  Settings,
  type LucideIcon,
} from 'lucide-react-native';
import { usePermanentP2P } from '../hooks/usePermanentP2P';
import { useScreenProtection } from '../hooks/useScreenProtection';
import { VideoPlayer } from '../components/VideoPlayer';
import { CallControls } from '../components/CallControls';
import { ChatSheet } from '../components/ChatSheet';
import { Bounce, Ping, Pulse } from '../components/ui/motion';
import { backendUrl } from '../lib/backend';
import { systemDialogOpen, withSystemDialog } from '../lib/systemDialog';
import { WEB_ORIGIN } from '../lib/config';
import { useChatColors, useChatTheme } from '../lib/chatTheme';
import { alpha, chatColors, mono, radius, tw, type ChatColors } from '../lib/theme';

// "just now" / "5 min ago" / "2 h ago" / "yesterday 9:40 PM" / "12 Nov, 9:40 PM"
function formatLastSeen(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 6) return `${hours} h ago`;
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const today = new Date(now);
  const yesterday = new Date(now - 86400000);
  if (d.toDateString() === today.toDateString()) return `today ${time}`;
  if (d.toDateString() === yesterday.toDateString()) return `yesterday ${time}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

const formatTimer = (seconds: number) => {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
};

function formatCallDate(iso: string): string {
  const d = new Date(iso);
  try {
    return d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return d.toLocaleString();
  }
}

type StatusInfo = { database: boolean; cloud: { configured: boolean; ok: boolean; error: string | null } };
type RowState = 'ok' | 'bad' | 'off' | 'wait';

/** One line of the "Connection status" card. */
function StatusRow({ label, state, detail, c }: { label: string; state: RowState; detail?: string; c: ChatColors }) {
  const text = state === 'ok' ? c.emerald400 : state === 'bad' ? c.rose400 : state === 'wait' ? c.text500 : c.amber400;
  const dotColor = state === 'ok' ? tw.emerald500 : state === 'bad' ? tw.rose500 : state === 'wait' ? c.bg600 : tw.amber500;
  const dot = <View style={[styles.statusDot, { backgroundColor: dotColor }]} />;
  return (
    <View style={styles.statusRow}>
      <Text style={[styles.text12, { color: c.text300 }]}>{label}</Text>
      <View style={styles.statusRight}>
        {state === 'wait' ? <Pulse>{dot}</Pulse> : dot}
        <Text style={[styles.text12, { color: text }]}>{detail}</Text>
      </View>
    </View>
  );
}

/** Round icon button of the chat header (44 px, 36 px on very narrow phones), shrinks to 90 % while pressed. */
function HeaderButton({
  onPress,
  label,
  disabled,
  size,
  style,
  children,
}: {
  onPress: () => void;
  label: string;
  disabled?: boolean;
  size: number;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      style={({ pressed }) => [
        styles.headerBtn,
        { width: size, height: size },
        style,
        disabled && { opacity: 0.35 },
        pressed && { transform: [{ scale: 0.9 }] },
      ]}
    >
      {children}
    </Pressable>
  );
}

export function SecretChat({ active, onLock }: { active: boolean; onLock: () => void }) {
  const {
    isReady,
    myId,
    partnerId,
    isPartnerOnline,
    partnerLastSeen,
    callState,
    isVideoCall,
    callDuration,
    localStream,
    remoteStream,
    isAudioMuted,
    isVideoMuted,
    isFrontCamera,
    partnerMediaStatus,
    messages,
    socketConnected,
    notice,
    dismissNotice,
    showNotice,
    replyTarget,
    startReply,
    cancelReply,
    reactToMessage,
    deleteForMe,
    deleteForEveryone,
    callHistory,
    primeMediaPermissions,
    setChatActive,
    unseenCount,
    pairWithPartner,
    unpair,
    startCall,
    acceptCall,
    declineCall,
    endCall,
    switchCamera,
    toggleAudio,
    toggleVideo,
    setSpeaker,
    sendMessage,
    sendPhoto,
    sendVideo,
    saveMedia,
    reportScreenshot,
    clearChatForBoth,
  } = usePermanentP2P();

  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const narrow = width < 360; // Tailwind max-[359px]
  const hideAvatar = width < 420; // max-[419px]:hidden
  const wide = width >= 640; // sm:

  const [inputCode, setInputCode] = useState('');
  const [codeFocused, setCodeFocused] = useState(false);
  const [copied, setCopied] = useState(false);
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [isPipSmall, setIsPipSmall] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  // Voice call starts at the ear (earpiece); video call starts on the loudspeaker. The button switches it any time.
  const [speakerOn, setSpeakerOn] = useState(true);
  // (state adjusted during render: whenever callState becomes 'calling' / 'incoming' — or the call kind changes while ringing)
  const ringKey = callState === 'calling' || callState === 'incoming' ? `${callState}:${isVideoCall}` : null;
  const [seenRingKey, setSeenRingKey] = useState<string | null>(null);
  if (ringKey !== seenRingKey) {
    setSeenRingKey(ringKey);
    if (ringKey) setSpeakerOn(isVideoCall);
  }
  // The route is forced only after the person has pressed Speaker / Earpiece in this call; until then incall-manager's own
  // default (voice -> earpiece, video -> loudspeaker) stays in charge and keeps following a wired / Bluetooth headset.
  const routeChosen = useRef(false);
  useEffect(() => {
    if (callState === 'idle') {
      routeChosen.current = false;
      return;
    }
    if (routeChosen.current) setSpeaker(speakerOn); // also re-applied when the call connects (the audio session starts)
  }, [speakerOn, callState, setSpeaker]);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [chatTheme, setChatTheme] = useChatTheme(); // 'light' (warm white) or 'dark' (black)
  const themed = useChatColors();
  // Re-render every 30 s so "Last seen 5 min ago" stays current
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  const [status, setStatus] = useState<StatusInfo | null>(null);
  // Opening the panel clears the last result, so the rows show "Checking…" until the fresh answer arrives.
  const toggleSettings = useCallback((open: boolean) => {
    setShowSettings(open);
    if (open) setStatus(null);
  }, []);

  useEffect(() => {
    if (!showSettings) return;
    let alive = true;
    fetch(backendUrl('/api/status'))
      .then((r) => r.json())
      .then((s: StatusInfo) => {
        if (alive) setStatus(s);
      })
      .catch(() => {
        if (alive) setStatus(null);
      });
    return () => {
      alive = false;
    };
  }, [showSettings]);

  // Tell the hook when the chat is really open: "seen" only counts then, and the server re-sends anything still unseen.
  // While a call is on, the messages are only "on screen" when the chat sheet is open over the video.
  const inCallView = callState === 'connected' || callState === 'calling';
  const messagesOnScreen = active && (callState === 'idle' ? true : inCallView ? isChatOpen : false);
  useEffect(() => {
    setChatActive(active, messagesOnScreen);
  }, [active, messagesOnScreen, setChatActive]);

  // Camera + microphone are asked together on the first tap once the chat is open (the web could only prompt after a tap;
  // here the single combined prompt simply appears on the first finished touch).
  // Only a finished TAP counts (like the web's `click`), not the end of a scroll / drag; one-shot per activation.
  const primeArmed = useRef(false);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    primeArmed.current = active;
  }, [active]);
  const onAnyTouchStart = useCallback((e: GestureResponderEvent) => {
    touchStart.current = { x: e.nativeEvent.pageX, y: e.nativeEvent.pageY };
  }, []);
  const onAnyTouchEnd = useCallback(
    (e: GestureResponderEvent) => {
      const start = touchStart.current;
      touchStart.current = null;
      if (!primeArmed.current || !start) return;
      if (Math.hypot(e.nativeEvent.pageX - start.x, e.nativeEvent.pageY - start.y) >= 10) return; // a drag, not a tap
      primeArmed.current = false;
      primeMediaPermissions();
    },
    [primeMediaPermissions]
  );

  // Block screenshots + report when someone tries one while chat or a call is on screen; cover the chat while the app is not in front
  const { shielded } = useScreenProtection(active && (Boolean(partnerId) || callState !== 'idle'), reportScreenshot);

  // Auto-lock shortly after the app goes to the background (never during a call).
  const callStateForLock = useRef(callState);
  useEffect(() => {
    callStateForLock.current = callState;
  }, [callState]);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sub = AppState.addEventListener('change', (state) => {
      if (timer) clearTimeout(timer);
      timer = null;
      // iOS 'inactive' is only Control Center / a banner / the app switcher opening (the web locked on `hidden`, not on blur);
      // Android has no 'inactive' but reports 'background' for its own system dialogs (permission prompt, share sheet, gallery).
      const hidden = Platform.OS === 'ios' ? state === 'background' : state !== 'active';
      if (hidden && !systemDialogOpen()) {
        timer = setTimeout(() => {
          if (callStateForLock.current === 'idle') {
            onLock(); // the chat is hidden behind the code again, but nothing is deleted
          }
        }, 8000);
      }
    });
    return () => {
      if (timer) clearTimeout(timer);
      sub.remove();
    };
  }, [active, onLock]);

  // The settings panel starts exactly below the header (header height varies with notches)
  const [headerH, setHeaderH] = useState(64);
  const onHeaderLayout = useCallback((e: LayoutChangeEvent) => setHeaderH(e.nativeEvent.layout.height), []);

  // Self picture-in-picture size (112×160 / 176×256; a little bigger on ≥ 640 px wide screens), animated over 300 ms like the web
  const pipTarget = isPipSmall ? (wide ? { w: 128, h: 192 } : { w: 112, h: 160 }) : wide ? { w: 208, h: 288 } : { w: 176, h: 256 };
  const pipW = useSharedValue(pipTarget.w);
  const pipH = useSharedValue(pipTarget.h);
  useEffect(() => {
    pipW.value = withTiming(pipTarget.w, { duration: 300 });
    pipH.value = withTiming(pipTarget.h, { duration: 300 });
  }, [pipTarget.w, pipTarget.h, pipW, pipH]);
  const pipStyle = useAnimatedStyle(() => ({ width: pipW.value, height: pipH.value }));

  const handleCopyMyCode = async () => {
    try {
      await Clipboard.setStringAsync(myId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error(e);
    }
  };

  const handleShareMyCode = async () => {
    const text = `My pairing code is ${myId}. Enter it in the app to connect with me.`;
    try {
      // Android ignores `url`, so there the link rides along in the text; iOS shows `message` and `url` both, so it gets the link once
      const content =
        Platform.OS === 'ios'
          ? { title: 'My pairing code', message: text, ...(WEB_ORIGIN ? { url: WEB_ORIGIN } : {}) }
          : { title: 'My pairing code', message: WEB_ORIGIN ? `${text} ${WEB_ORIGIN}` : text };
      // The share sheet is a system dialog of this app: it must not trigger the 8 s auto-lock or the privacy cover.
      await withSystemDialog(async () => {
        await Share.share(content, { dialogTitle: 'My pairing code' });
        // On Android Share.share resolves as soon as the chooser is started; keep the guard up until the app has been paused
        if (Platform.OS === 'android') await new Promise<void>((resolve) => setTimeout(resolve, 1200));
      });
    } catch {
      /* dismissed */
    }
  };

  const handlePairSubmit = () => {
    if (inputCode.trim() && socketConnected) {
      pairWithPartner(inputCode);
      setInputCode('');
    }
  };

  // Colours: the call view is always dark, every other view follows the chosen theme
  const c = inCallView ? chatColors.dark : themed;

  // Clear-chat confirmation: the same dialog for every "clear" button (also while a call is on).
  const clearDialog = confirmClear ? (
    <Pressable style={styles.dialogBackdrop} onPress={() => setConfirmClear(false)} accessibilityRole="none">
      <Pressable
        style={[styles.dialogCard, { backgroundColor: c.bg900, borderColor: c.border700 }]}
        onPress={() => {}} // taps inside the card must not close it
        accessibilityRole="none"
      >
        <Text style={[styles.dialogTitle, { color: c.textWhite }]}>Clear chat?</Text>
        <Text style={[styles.dialogBody, { color: c.text400 }]}>
          This removes all messages, photos and videos from both phones. You stay connected.
        </Text>
        <View style={styles.dialogButtons}>
          <Pressable
            onPress={() => setConfirmClear(false)}
            style={({ pressed }) => [styles.dialogBtn, { backgroundColor: pressed ? c.bg700 : c.bg800 }]}
          >
            <Text style={[styles.text14, { fontWeight: '500', color: c.text200 }]}>Cancel</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              clearChatForBoth();
              setConfirmClear(false);
            }}
            style={({ pressed }) => [styles.dialogBtn, { backgroundColor: pressed ? tw.rose500 : tw.rose600 }]}
          >
            <Text style={[styles.text14, { fontWeight: '600', color: tw.white }]}>Clear</Text>
          </Pressable>
        </View>
      </Pressable>
    </Pressable>
  ) : null;

  const toast = notice ? (
    <View style={[styles.toastWrap, { top: Math.max(12, insets.top) }]} pointerEvents="box-none">
      <Pressable
        onPress={dismissNotice}
        style={[styles.toast, { backgroundColor: alpha(c.bg800, 0.95), borderColor: c.border600 }]}
      >
        <Text style={[styles.text12, { color: c.text100 }]}>{notice}</Text>
      </Pressable>
    </View>
  ) : null;

  let content: React.ReactNode;

  if (!isReady) {
    content = (
      <View style={[styles.loading, { backgroundColor: c.bg950 }]}>
        <ActivityIndicator size={Platform.OS === 'android' ? 32 : 'large'} color={tw.indigo500} style={{ marginBottom: 12 }} />
        <Text style={[styles.text12, { color: c.text400 }]}>Loading…</Text>
      </View>
    );
  } else if (callState === 'connected' || callState === 'calling') {
    // ==========================================
    // VIEW 1: ACTIVE VIDEO CALL (Connected or Calling)
    // ==========================================
    const speakerOptions: { on: boolean; label: string; Icon: LucideIcon }[] = [
      { on: true, label: 'Speaker', Icon: Volume2 },
      { on: false, label: 'Earpiece', Icon: Ear },
    ];
    content = (
      <View style={[styles.flex, { backgroundColor: c.bg950, overflow: 'hidden' }]}>
        {/* Video canvas */}
        <View style={[styles.flex, styles.center, { backgroundColor: c.bg950, overflow: 'hidden' }]}>
          {remoteStream && callState === 'connected' ? (
            <VideoPlayer
              fit="contain"
              stream={remoteStream}
              userName="Partner"
              isMuted={!partnerMediaStatus.audio}
              isVideoDisabled={!partnerMediaStatus.video}
              style={styles.fill}
            />
          ) : (
            <View style={[styles.center, { padding: 24 }]}>
              <View style={styles.callPlaceholderRing}>
                <Ping style={styles.callPlaceholderPing} />
                <PhoneCall size={40} color={tw.indigo400} />
              </View>
              <Text style={[styles.text16, { fontWeight: '700', color: tw.white }]}>
                {callState === 'connected' ? 'Connecting…' : `Calling ${partnerId}…`}
              </Text>
              <Text style={[styles.text12, { color: c.text400, marginTop: 4 }]}>
                {callState === 'connected' ? 'Setting up a secure peer-to-peer link' : 'Waiting for your partner to answer'}
              </Text>
            </View>
          )}

          {/* Sound output: loudspeaker (hands-free) or earpiece (hold the phone to your ear) */}
          <View style={styles.soundWrap} pointerEvents="box-none">
            <View style={styles.soundGroup} accessibilityRole="radiogroup" accessibilityLabel="Sound output">
              {speakerOptions.map(({ on, label, Icon }) => {
                const selected = speakerOn === on;
                return (
                  <Pressable
                    key={label}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    onPress={() => {
                      routeChosen.current = true;
                      setSpeakerOn(on);
                      setSpeaker(on); // pressing the already-selected side must still force that route
                    }}
                    style={({ pressed }) => [
                      styles.soundBtn,
                      selected && styles.soundBtnSelected,
                      pressed && { transform: [{ scale: 0.95 }] },
                    ]}
                  >
                    <Icon size={16} color={selected ? tw.white : c.text300} />
                    <Text style={[styles.text12, { fontWeight: '600', color: selected ? tw.white : c.text300 }]}>{label}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Self camera picture-in-picture (tap to resize) */}
          <Pressable onPress={() => setIsPipSmall((prev) => !prev)} style={styles.pipWrap}>
            <Animated.View style={[styles.pip, { backgroundColor: c.bg900 }, pipStyle]}>
              <VideoPlayer
                stream={localStream}
                isSelf
                isMirrored={isFrontCamera}
                isVideoDisabled={isVideoMuted}
                isMuted={isAudioMuted}
                userName={myId}
                compact
                style={styles.fill}
              />
            </Animated.View>
          </Pressable>
        </View>

        {/* Call dock controls */}
        <CallControls
          isAudioMuted={isAudioMuted}
          isVideoMuted={isVideoMuted}
          onToggleAudio={toggleAudio}
          onToggleVideo={toggleVideo}
          onSwitchCamera={switchCamera}
          onEndCall={endCall}
          onToggleChat={() => setIsChatOpen((p) => !p)}
          isChatOpen={isChatOpen}
          unreadCount={unseenCount}
        />

        {/* Top status header (drawn over the video) */}
        <View style={[styles.callHeader, { paddingTop: Math.max(12, insets.top) }]} pointerEvents="box-none">
          <LinearGradient
            colors={['rgba(0,0,0,0.8)', 'rgba(0,0,0,0.4)', 'transparent']}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
          <View style={styles.rowCenter8}>
            <View style={styles.partnerPill}>
              <Text style={[styles.text12, mono, { fontWeight: '700', color: c.text300 }]}>{partnerId}</Text>
            </View>
          </View>

          <View style={styles.timerPill}>
            {callState === 'connected' ? (
              <>
                <Pulse style={[styles.dot10, { backgroundColor: tw.emerald500 }]} />
                <Text style={[styles.text12, mono, { fontWeight: '500', color: c.emerald400 }]}>{formatTimer(callDuration)}</Text>
                <Text style={[styles.text10, mono, { color: c.text400 }]}>| P2P</Text>
              </>
            ) : (
              <>
                <Ping style={[styles.dot10, { backgroundColor: tw.amber500 }]} />
                <Text style={[styles.text12, { fontWeight: '500', color: c.amber300 }]}>Ringing…</Text>
              </>
            )}
          </View>

          <Pressable
            onPress={() => setIsChatOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={unseenCount > 0 ? `${unseenCount} new messages` : 'Chat'}
            style={styles.callChatBtn}
          >
            <MessageSquare size={16} color={tw.white} />
            {unseenCount > 0 && !isChatOpen && (
              <Pulse style={[styles.callChatBadge, { borderColor: c.border950 }]}>
                <Text style={[styles.text10, { fontWeight: '700', color: tw.white }]}>{unseenCount > 9 ? '9+' : unseenCount}</Text>
              </Pulse>
            )}
          </Pressable>
        </View>

        {/* Sliding P2P chat (Snapchat style) */}
        <ChatSheet
          isOpen={isChatOpen}
          keepOnClose
          onClose={() => setIsChatOpen(false)}
          messages={messages}
          onSendMessage={sendMessage}
          onSendPhoto={sendPhoto}
          onSendVideo={sendVideo}
          onSaveMedia={saveMedia}
          onNotice={showNotice}
          partnerOnline={isPartnerOnline}
          connected={socketConnected}
          replyTarget={replyTarget}
          onReply={startReply}
          onCancelReply={cancelReply}
          onReact={reactToMessage}
          onDeleteForMe={deleteForMe}
          onDeleteForEveryone={deleteForEveryone}
          onClearChat={() => setConfirmClear(true)}
          partnerName={partnerId || 'Partner'}
          variant="sheet"
        />
        {toast}
        {clearDialog}
      </View>
    );
  } else if (callState === 'incoming') {
    // ==========================================
    // VIEW 2: INCOMING CALL MODAL
    // ==========================================
    content = (
      <View
        style={[
          styles.incoming,
          { backgroundColor: c.page, paddingTop: Math.max(12, insets.top), paddingBottom: Math.max(16, insets.bottom) },
        ]}
      >
        <View style={[styles.center, { paddingTop: 32 }]}>
          <View style={styles.incomingPill}>
            <Bounce height={14}>
              <PhoneIncoming size={14} color={c.emerald400} />
            </Bounce>
            <Text style={[styles.text12, { fontWeight: '600', color: c.emerald400 }]}>
              {isVideoCall ? 'Incoming Video Call' : 'Incoming Voice Call'}
            </Text>
          </View>
          <Text style={[styles.incomingName, { color: c.textWhite }]}>{partnerId}</Text>
          <Text style={[styles.text12, { color: c.text400, marginTop: 4 }]}>Your partner is calling</Text>
        </View>

        {/* Animated radar pulse */}
        <View style={styles.radar}>
          <Ping style={styles.radarPing} />
          <Pulse style={styles.radarPulse} />
          <View style={styles.radarCore}>
            {isVideoCall ? <Video size={40} color={tw.white} /> : <Phone size={40} color={tw.white} />}
          </View>
        </View>

        {/* Accept / Decline action buttons */}
        <View style={styles.incomingActions}>
          <Pressable onPress={declineCall} accessibilityRole="button" accessibilityLabel="Decline">
            {({ pressed }) => (
              <View style={styles.incomingAction}>
                <View style={[styles.declineCircle, pressed && { transform: [{ scale: 0.95 }] }]}>
                  <PhoneOff size={28} color={tw.white} />
                </View>
                <Text style={[styles.text12, { fontWeight: '500', color: c.rose300 }]}>Decline</Text>
              </View>
            )}
          </Pressable>

          <Pressable onPress={acceptCall} accessibilityRole="button" accessibilityLabel="Accept Call">
            {({ pressed }) => (
              <View style={styles.incomingAction}>
                <Bounce height={64}>
                  <View style={[styles.acceptCircle, pressed && { transform: [{ scale: 0.95 }] }]}>
                    <PhoneCall size={28} color={tw.white} />
                  </View>
                </Bounce>
                <Text style={[styles.text12, { fontWeight: '500', color: c.emerald300 }]}>Accept Call</Text>
              </View>
            )}
          </Pressable>
        </View>
        {toast}
      </View>
    );
  } else if (!partnerId) {
    // ==========================================
    // VIEW 3: NOT PAIRED YET (one-time setup)
    // ==========================================
    const canPair = Boolean(inputCode.trim()) && socketConnected;
    content = (
      <View style={[styles.flex, { backgroundColor: c.page }]}>
        {/* Android is edge-to-edge: the window no longer shrinks for the keyboard and a plain ScrollView does not scroll to the
            focused input, so "Partner's code" and the Pair button stayed under the keyboard. KeyboardAwareScrollView adds the
            keyboard's height as space at the end and scrolls the focused input into view (bottomOffset = gap above the keyboard). */}
        <KeyboardAwareScrollView
          style={styles.flex}
          bottomOffset={96}
          contentContainerStyle={[
            styles.pairingContent,
            { paddingTop: Math.max(12, insets.top), paddingBottom: Math.max(16, insets.bottom) },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          overScrollMode="never"
          bounces={false}
        >
          <View style={styles.pairingHeader}>
            <View style={styles.rowCenter12}>
              <View style={styles.lockBox}>
                <Lock size={20} color={tw.white} />
              </View>
              <View>
                <Text style={[styles.text18, { fontWeight: '600', color: c.textWhite, lineHeight: 22 }]}>Connect a partner</Text>
                <Text style={[styles.text12, { color: c.text400 }]}>One-time pairing</Text>
              </View>
            </View>
            <View
              style={[
                styles.onlinePill,
                socketConnected
                  ? { backgroundColor: alpha(tw.emerald500, 0.1), borderColor: alpha(tw.emerald500, 0.3) }
                  : { backgroundColor: alpha(tw.amber500, 0.1), borderColor: alpha(tw.amber500, 0.3) },
              ]}
            >
              {socketConnected ? (
                <View style={[styles.dot6, { backgroundColor: tw.emerald500 }]} />
              ) : (
                <Pulse style={[styles.dot6, { backgroundColor: tw.amber500 }]} />
              )}
              <Text style={[styles.text11, { fontWeight: '500', color: socketConnected ? c.emerald400 : c.amber400 }]}>
                {socketConnected ? 'Online' : 'Connecting…'}
              </Text>
            </View>
          </View>

          {/* Your code */}
          <View style={[styles.pairingCard, { backgroundColor: alpha(c.bg900, 0.8), borderColor: c.border800, marginBottom: 20 }]}>
            <Text style={[styles.cardLabel, { color: c.text400 }]}>Your code</Text>
            <View style={[styles.codeRow, { backgroundColor: c.bg950, borderColor: c.border800 }]}>
              <Text style={[styles.myCode, { color: c.textWhite }]}>{myId}</Text>
              <Pressable
                onPress={handleCopyMyCode}
                style={({ pressed }) => [styles.copyBtn, { backgroundColor: pressed ? c.bg700 : c.bg800 }]}
              >
                {copied ? <Check size={16} color={c.emerald400} /> : <Copy size={16} color={c.text200} />}
                <Text style={[styles.text12, { fontWeight: '500', color: c.text200 }]}>{copied ? 'Copied' : 'Copy'}</Text>
              </Pressable>
            </View>
            <Pressable
              onPress={handleShareMyCode}
              style={({ pressed }) => [
                styles.primaryBtn,
                { backgroundColor: pressed ? tw.indigo500 : tw.indigo600, paddingVertical: 12 },
                pressed && { transform: [{ scale: 0.99 }] },
              ]}
            >
              <Share2 size={16} color={tw.white} />
              <Text style={[styles.text14, { fontWeight: '500', color: tw.white }]}>Share my code</Text>
            </Pressable>
          </View>

          <View style={styles.orRow}>
            <View style={[styles.orLine, { backgroundColor: c.bg800 }]} />
            <Text style={[styles.text11, { color: c.text500, textTransform: 'uppercase', letterSpacing: 0.55 }]}>or</Text>
            <View style={[styles.orLine, { backgroundColor: c.bg800 }]} />
          </View>

          {/* Partner's code */}
          <View style={[styles.pairingCard, { backgroundColor: alpha(c.bg900, 0.8), borderColor: c.border800 }]}>
            <Text style={[styles.cardLabel, { color: c.text400 }]}>Partner&apos;s code</Text>
            <TextInput
              value={inputCode}
              onChangeText={(t) => setInputCode(t.toUpperCase())}
              placeholder="P2P-XXXXXX"
              placeholderTextColor={c.theme === 'dark' ? '#52525B' : '#A8A093'} // web `placeholder-slate-600`
              autoComplete="off"
              autoCorrect={false}
              autoCapitalize="characters"
              returnKeyType="go"
              onSubmitEditing={handlePairSubmit}
              onFocus={() => setCodeFocused(true)}
              onBlur={() => setCodeFocused(false)}
              style={[
                styles.codeInput,
                { backgroundColor: c.bg950, borderColor: codeFocused ? tw.indigo500 : c.border800, color: c.textWhite },
              ]}
            />
            <Pressable
              onPress={handlePairSubmit}
              disabled={!canPair}
              accessibilityState={{ disabled: !canPair }}
              style={({ pressed }) => [
                styles.primaryBtn,
                { backgroundColor: pressed ? tw.emerald500 : tw.emerald600, paddingVertical: 14 },
                !canPair && { opacity: 0.4 },
                pressed && { transform: [{ scale: 0.99 }] },
              ]}
            >
              <Lock size={16} color={tw.white} />
              <Text style={[styles.text14, { fontWeight: '600', color: tw.white }]}>Pair permanently</Text>
            </Pressable>
          </View>

          <View style={styles.pairingFooter}>
            <ShieldCheck size={16} color={alpha(tw.emerald500, 0.7)} style={{ marginTop: 2 }} />
            <Text style={[styles.text12, styles.flex, { color: c.text500, lineHeight: 20 }]}>
              Pair once and stay connected. Messages, photos and videos stay until you clear the chat.
            </Text>
          </View>
        </KeyboardAwareScrollView>
        {toast}
      </View>
    );
  } else {
    // ==========================================
    // VIEW 4: PERMANENTLY PAIRED — WhatsApp/Snapchat-style single screen
    //   header: name + online/offline · middle: chat · bottom: message box
    // ==========================================
    const btn = narrow ? 36 : 44;
    const statusText = !socketConnected
      ? 'Connecting…'
      : isPartnerOnline
        ? 'Online'
        : partnerLastSeen
          ? `Last seen ${formatLastSeen(partnerLastSeen, nowTick)}`
          : 'Offline';
    content = (
      <View style={[styles.flex, { backgroundColor: c.page, overflow: 'hidden' }]}>
        {/* Header */}
        <View
          onLayout={onHeaderLayout}
          style={[
            styles.chatHeader,
            { paddingTop: Math.max(12, insets.top), borderBottomColor: alpha(c.border800, 0.8), backgroundColor: alpha(c.bg950, 0.8) },
          ]}
        >
          <View style={[styles.rowCenter12, { flexShrink: 1, minWidth: 0 }]}>
            {!hideAvatar && (
              <View style={[styles.avatar, { width: btn, height: btn, backgroundColor: c.bg800, borderColor: c.border700 }]}>
                <Smartphone size={20} color={c.indigo400} />
                <View
                  style={[styles.presenceDot, { borderColor: c.border950, backgroundColor: isPartnerOnline ? tw.emerald500 : c.bg500 }]}
                />
              </View>
            )}
            <View style={[styles.flex, { minWidth: 0 }]}>
              <Text numberOfLines={1} style={[styles.text14, mono, { fontWeight: '700', letterSpacing: 0.35, color: c.text100 }]}>
                {partnerId}
              </Text>
              <Text style={[styles.text11, { color: isPartnerOnline ? c.emerald400 : c.text500 }]}>{statusText}</Text>
            </View>
          </View>

          <HeaderButton onPress={() => setConfirmClear(true)} label="Clear chat" size={btn}>
            <Trash2 size={20} color={c.text400} />
          </HeaderButton>

          <View style={styles.rowCenter6}>
            <HeaderButton onPress={() => startCall(false)} disabled={!isPartnerOnline} label="Voice call" size={btn}>
              <Phone size={20} color={c.text200} />
            </HeaderButton>
            <HeaderButton onPress={() => startCall(true)} disabled={!isPartnerOnline} label="Video call" size={btn}>
              <Video size={20} color={c.emerald400} />
            </HeaderButton>
            <HeaderButton
              onPress={() => toggleSettings(!showSettings)}
              label="Settings"
              size={btn}
              style={showSettings ? { backgroundColor: c.bg800 } : undefined}
            >
              <Settings size={20} color={showSettings ? c.textWhite : c.text300} />
            </HeaderButton>
          </View>
        </View>

        {/* Chat fills the middle, message box sits at the bottom */}
        <ChatSheet
          variant="inline"
          isOpen
          onClose={() => {}}
          messages={messages}
          onSendMessage={sendMessage}
          onSendPhoto={sendPhoto}
          onSendVideo={sendVideo}
          onSaveMedia={saveMedia}
          onNotice={showNotice}
          partnerOnline={isPartnerOnline}
          connected={socketConnected}
          replyTarget={replyTarget}
          onReply={startReply}
          onCancelReply={cancelReply}
          onReact={reactToMessage}
          onDeleteForMe={deleteForMe}
          onDeleteForEveryone={deleteForEveryone}
          onClearChat={() => setConfirmClear(true)}
          partnerName={partnerId || 'Partner'}
        />

        {/* Settings drop-down (covers the chat area only) */}
        {showSettings && (
          <ScrollView
            style={[styles.settingsPanel, { top: headerH, backgroundColor: alpha(c.bg950, 0.98) }]}
            contentContainerStyle={styles.settingsContent}
            showsVerticalScrollIndicator={false}
            overScrollMode="never"
            bounces={false}
            keyboardShouldPersistTaps="handled"
          >
            <View style={[styles.settingsCard, { backgroundColor: alpha(c.bg900, 0.8), borderColor: c.border800 }]}>
              <Text style={[styles.text11, { color: c.text400, marginBottom: 4 }]}>Your permanent code</Text>
              <View style={styles.rowBetween}>
                <Text style={[mono, { fontSize: 16, fontWeight: '700', letterSpacing: 1.6, color: c.text100 }]}>{myId}</Text>
                <Pressable onPress={handleCopyMyCode} style={styles.rowCenter4}>
                  {copied ? <Check size={14} color={c.indigo300} /> : <Copy size={14} color={c.indigo300} />}
                  <Text style={[styles.text12, { color: c.indigo300 }]}>{copied ? 'Copied' : 'Copy'}</Text>
                </Pressable>
              </View>
            </View>

            {/* Connection status */}
            <View style={[styles.settingsCard, { backgroundColor: alpha(c.bg900, 0.8), borderColor: c.border800 }]}>
              <Text style={[styles.text12, { fontWeight: '600', color: c.text300, marginBottom: 12 }]}>Connection status</Text>
              <StatusRow c={c} label="Server" state={socketConnected ? 'ok' : 'bad'} detail={socketConnected ? 'Connected' : 'Disconnected'} />
              <StatusRow
                c={c}
                label="Database"
                state={!status ? 'wait' : status.database ? 'ok' : 'bad'}
                detail={!status ? 'Checking…' : status.database ? 'Connected' : 'Unreachable'}
              />
              <StatusRow
                c={c}
                label="Cloud storage"
                state={!status ? 'wait' : !status.cloud.configured ? 'off' : status.cloud.ok ? 'ok' : 'bad'}
                detail={
                  !status ? 'Checking…' : !status.cloud.configured ? 'Not configured' : status.cloud.ok ? 'Connected' : status.cloud.error || 'Unreachable'
                }
              />
            </View>

            <Pressable
              onPress={() => {
                setShowSettings(false);
                setConfirmClear(true);
              }}
              style={[styles.settingsWideBtn, { backgroundColor: alpha(c.bg900, 0.8), borderColor: c.border800 }]}
            >
              <Flame size={16} color={c.rose400} />
              <Text style={[styles.text12, { fontWeight: '500', color: c.text200 }]}>Clear chat (connection stays)</Text>
            </Pressable>

            <View style={[styles.settingsCard, { backgroundColor: alpha(c.bg900, 0.6), borderColor: alpha(c.border800, 0.8), gap: 10 }]}>
              <Text style={[styles.text12, { fontWeight: '600', color: c.text300 }]}>Theme</Text>
              <View style={styles.themeRow} accessibilityRole="radiogroup" accessibilityLabel="Chat theme">
                {(['light', 'dark'] as const).map((t) => {
                  const selected = chatTheme === t;
                  return (
                    <Pressable
                      key={t}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      onPress={() => setChatTheme(t)}
                      style={({ pressed }) => [
                        styles.themeBtn,
                        selected
                          ? // web: 1 px indigo-500 border + 2 px indigo-400 ring outside it (no layout change)
                            {
                              borderColor: tw.indigo500,
                              outlineWidth: 2,
                              outlineColor: tw.indigo400,
                              outlineStyle: 'solid',
                              backgroundColor: c.bg800,
                            }
                          : { borderColor: c.border700, backgroundColor: c.bg900 },
                        pressed && { transform: [{ scale: 0.98 }] },
                      ]}
                    >
                      <View style={[styles.swatch, { backgroundColor: t === 'light' ? '#FAF7F2' : tw.black, borderColor: c.bg500 }]} />
                      <Text style={[styles.text12, { fontWeight: '600', color: selected ? c.text100 : c.text400 }]}>
                        {t === 'light' ? 'Light' : 'Dark'}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {callHistory.length > 0 && (
              <View style={[styles.settingsCard, { backgroundColor: alpha(c.bg900, 0.6), borderColor: alpha(c.border800, 0.8) }]}>
                <Text style={[styles.text12, { fontWeight: '600', color: c.text300, marginBottom: 8 }]}>Recent Calls</Text>
                <View style={{ gap: 8 }}>
                  {callHistory.slice(0, 6).map((call) => {
                    const outgoing = call.caller_id === myId;
                    const missed = call.status === 'missed' || call.status === 'declined';
                    const Icon = missed ? PhoneMissed : outgoing ? PhoneOutgoing : PhoneIncoming;
                    const color = missed ? c.rose400 : c.text300;
                    return (
                      <View key={String(call.id)} style={styles.rowBetween}>
                        <View style={styles.rowCenter8}>
                          <Icon size={14} color={color} />
                          <Text style={[styles.text11, { color }]}>
                            {missed ? (outgoing ? 'Not answered' : 'Missed call') : outgoing ? 'Outgoing' : 'Incoming'}
                          </Text>
                          {call.duration_s > 0 && <Text style={[styles.text11, { color: c.text500 }]}>· {formatTimer(call.duration_s)}</Text>}
                        </View>
                        <Text style={[styles.text11, { color: c.text500 }]}>{formatCallDate(call.started_at)}</Text>
                      </View>
                    );
                  })}
                </View>
              </View>
            )}

            <View style={[styles.rowCenter6, { justifyContent: 'center' }]}>
              <ShieldCheck size={14} color={alpha(tw.emerald500, 0.7)} />
              <Text style={[styles.text11, { color: c.text500 }]}>Permanent link · screenshots protected</Text>
            </View>

            <View style={{ paddingTop: 8, alignItems: 'center' }}>
              {confirmUnpair ? (
                <View style={styles.unpairConfirm}>
                  <Text style={[styles.text12, { color: c.rose200 }]}>Unpairing permanently disconnects you both. Continue?</Text>
                  <View style={styles.rowCenter8}>
                    <Pressable
                      onPress={() => {
                        setConfirmUnpair(false);
                        setShowSettings(false);
                        unpair();
                      }}
                      style={({ pressed }) => [styles.smallBtn, { backgroundColor: pressed ? tw.rose500 : tw.rose600 }]}
                    >
                      <Text style={[styles.text12, { fontWeight: '600', color: tw.white }]}>Yes, unpair</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => setConfirmUnpair(false)}
                      style={({ pressed }) => [styles.smallBtn, { backgroundColor: pressed ? c.bg600 : alpha(c.bg700, 0.7) }]}
                    >
                      <Text style={[styles.text12, { fontWeight: '600', color: c.text200 }]}>Cancel</Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <Pressable
                  onPress={() => setConfirmUnpair(true)}
                  style={({ pressed }) => [styles.unpairBtn, pressed && { backgroundColor: alpha(tw.rose500, 0.1) }]}
                >
                  {({ pressed }) => (
                    <>
                      <Trash2 size={14} color={pressed ? c.rose400 : alpha(c.rose400, 0.8)} />
                      <Text style={[styles.text12, { color: pressed ? c.rose400 : alpha(c.rose400, 0.8) }]}>Unpair</Text>
                    </>
                  )}
                </Pressable>
              )}
            </View>
          </ScrollView>
        )}

        {toast}
        {clearDialog}
      </View>
    );
  }

  return (
    <View style={styles.flex} onTouchStart={onAnyTouchStart} onTouchEnd={onAnyTouchEnd}>
      {inCallView && <StatusBar style="light" />}
      {content}
      {/* Privacy cover while the app is not in front (the web blurred the page) */}
      {shielded && <View style={styles.shield} />}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  fill: { width: '100%', height: '100%' },
  center: { alignItems: 'center', justifyContent: 'center' },
  rowCenter4: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  rowCenter6: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  rowCenter8: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowCenter12: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  text10: { fontSize: 10 },
  text11: { fontSize: 11 },
  text12: { fontSize: 12 },
  text14: { fontSize: 14 },
  text16: { fontSize: 16 },
  text18: { fontSize: 18 },
  shield: { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0,0,0,0.92)', zIndex: 200, elevation: 200 },

  // loading
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },

  // toast
  toastWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 100, elevation: 100 },
  toast: {
    maxWidth: '90%',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radius['2xl'],
    borderWidth: 1,
    elevation: 12,
    shadowColor: tw.black,
    shadowOpacity: 0.35,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 12 },
  },

  // clear dialog
  dialogBackdrop: {
    ...StyleSheet.absoluteFill,
    zIndex: 110,
    elevation: 110,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  dialogCard: {
    width: '100%',
    maxWidth: 384,
    borderRadius: radius['3xl'],
    borderWidth: 1,
    padding: 20,
    elevation: 16,
    shadowColor: tw.black,
    shadowOpacity: 0.4,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 16 },
  },
  dialogTitle: { fontSize: 16, fontWeight: '600' },
  dialogBody: { marginTop: 6, fontSize: 14, lineHeight: 22 },
  dialogButtons: { marginTop: 20, flexDirection: 'row', gap: 12 },
  dialogBtn: { flex: 1, paddingVertical: 12, borderRadius: radius['2xl'], alignItems: 'center', justifyContent: 'center' },

  // call view
  callHeader: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 30,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  partnerPill: {
    backgroundColor: 'rgba(0,0,0,0.6)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  timerPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.5)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  dot10: { width: 10, height: 10, borderRadius: radius.full },
  dot6: { width: 6, height: 6, borderRadius: radius.full },
  callChatBtn: {
    position: 'relative',
    padding: 8,
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.5)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.1)',
  },
  callChatBadge: {
    position: 'absolute',
    top: -6,
    right: -6,
    backgroundColor: tw.rose500,
    height: 16,
    minWidth: 16,
    paddingHorizontal: 4,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  callPlaceholderRing: {
    width: 96,
    height: 96,
    borderRadius: radius.full,
    backgroundColor: alpha(tw.indigo600, 0.2),
    borderWidth: 2,
    borderColor: alpha(tw.indigo500, 0.4),
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  callPlaceholderPing: { position: 'absolute', width: 64, height: 64, borderRadius: radius.full, backgroundColor: alpha(tw.indigo600, 0.3) },
  soundWrap: { position: 'absolute', bottom: 12, left: 0, right: 0, zIndex: 20, alignItems: 'center' },
  soundGroup: {
    width: '90%',
    maxWidth: 320,
    flexDirection: 'row',
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.65)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
    padding: 4,
  },
  soundBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 8, borderRadius: radius.full },
  soundBtnSelected: { backgroundColor: tw.indigo600, elevation: 2 },
  pipWrap: { position: 'absolute', top: 64, right: 16, zIndex: 20 },
  pip: {
    overflow: 'hidden',
    borderRadius: radius['2xl'],
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)',
    elevation: 16,
    shadowColor: tw.black,
    shadowOpacity: 0.4,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 16 },
  },

  // incoming call
  incoming: { flex: 1, alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 24 },
  incomingPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: radius.full,
    backgroundColor: alpha(tw.emerald500, 0.2),
    borderWidth: 1,
    borderColor: alpha(tw.emerald500, 0.3),
    marginBottom: 16,
  },
  incomingName: { fontSize: 24, fontWeight: '800' },
  radar: { marginVertical: 40, alignItems: 'center', justifyContent: 'center', width: 160, height: 160 },
  radarPing: { position: 'absolute', width: 160, height: 160, borderRadius: radius.full, backgroundColor: alpha(tw.emerald500, 0.1) },
  radarPulse: { position: 'absolute', width: 112, height: 112, borderRadius: radius.full, backgroundColor: alpha(tw.emerald500, 0.2) },
  radarCore: {
    width: 80,
    height: 80,
    borderRadius: radius.full,
    backgroundColor: tw.emerald600,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 12,
    shadowColor: tw.emerald600,
    shadowOpacity: 0.5,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 12 },
  },
  incomingActions: { width: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around', gap: 24, paddingBottom: 32 },
  incomingAction: { alignItems: 'center', gap: 8 },
  declineCircle: {
    width: 64,
    height: 64,
    borderRadius: radius.full,
    backgroundColor: tw.rose600,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 12,
    shadowColor: '#881337',
    shadowOpacity: 0.5,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 12 },
  },
  acceptCircle: {
    width: 64,
    height: 64,
    borderRadius: radius.full,
    backgroundColor: tw.emerald600,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 12,
    shadowColor: tw.emerald600,
    shadowOpacity: 0.5,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 12 },
  },

  // pairing
  pairingContent: { flexGrow: 1, paddingHorizontal: 20 },
  pairingHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 8, marginBottom: 32 },
  lockBox: {
    width: 44,
    height: 44,
    borderRadius: radius['2xl'],
    backgroundColor: tw.indigo600,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 8,
    shadowColor: tw.indigo600,
    shadowOpacity: 0.3,
    shadowRadius: 15,
    shadowOffset: { width: 0, height: 10 },
  },
  onlinePill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.full, borderWidth: 1 },
  pairingCard: { borderWidth: 1, borderRadius: radius['3xl'], padding: 20 },
  cardLabel: { fontSize: 11, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.55, marginBottom: 8 },
  codeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderRadius: radius['2xl'],
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  myCode: { fontSize: 20, fontWeight: '700', letterSpacing: 2, ...mono, flexShrink: 1 },
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.xl },
  primaryBtn: { marginTop: 12, width: '100%', borderRadius: radius['2xl'], flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  orRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 20 },
  orLine: { height: 1, flex: 1 },
  codeInput: {
    width: '100%',
    borderWidth: 1,
    borderRadius: radius['2xl'],
    paddingHorizontal: 16,
    paddingVertical: 14,
    fontSize: 16,
    letterSpacing: 0.8,
    ...mono,
  },
  pairingFooter: { marginTop: 24, flexDirection: 'row', alignItems: 'flex-start', gap: 8 },

  // paired chat
  chatHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 8,
    borderBottomWidth: 1,
  },
  avatar: { position: 'relative', borderRadius: radius.full, borderWidth: 1, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  presenceDot: { position: 'absolute', bottom: -2, right: -2, width: 14, height: 14, borderRadius: radius.full, borderWidth: 2 },
  headerBtn: { borderRadius: radius.full, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  settingsPanel: { position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 40, elevation: 40 },
  settingsContent: { padding: 16, gap: 16 },
  settingsCard: { borderWidth: 1, borderRadius: radius['2xl'], padding: 16 },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 6 },
  statusRight: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusDot: { width: 8, height: 8, borderRadius: radius.full },
  settingsWideBtn: {
    width: '100%',
    paddingVertical: 12,
    borderRadius: radius['2xl'],
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  themeRow: { flexDirection: 'row', gap: 8 },
  themeBtn: { flex: 1, paddingVertical: 12, borderRadius: radius['2xl'], borderWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  swatch: { width: 16, height: 16, borderRadius: radius.full, borderWidth: 1 },
  unpairConfirm: {
    alignItems: 'center',
    gap: 8,
    borderRadius: radius['2xl'],
    borderWidth: 1,
    borderColor: alpha(tw.rose500, 0.3),
    backgroundColor: alpha(tw.rose500, 0.1),
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  smallBtn: { borderRadius: radius.xl, paddingHorizontal: 16, paddingVertical: 8 },
  unpairBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 8, paddingHorizontal: 12, borderRadius: radius.xl },
});
