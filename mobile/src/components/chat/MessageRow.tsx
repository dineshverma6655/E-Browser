// One row of the message list: call record / system pill / receiving placeholder / deleted tombstone / photo / video / text.
// Rows with a bubble carry the long-press (menu) and right-swipe (reply) gestures, exactly like the web rows.
import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent, type LayoutRectangle } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { GestureDetector, GestureStateManager, useCompetingGestures, useLongPressGesture, usePanGesture, type NativeGesture } from 'react-native-gesture-handler';
import { scheduleOnRN } from 'react-native-worklets';
import * as Haptics from 'expo-haptics';
import { Image } from 'expo-image';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useEventListener } from 'expo';
import { Ban, PhoneIncoming, PhoneMissed, PhoneOutgoing, Play, Reply, Video as VideoIcon } from 'lucide-react-native';
import type { ChatMessage, ReplyRef } from '../../types';
import { alpha, tw, type ChatColors } from '../../lib/theme';
import { ProgressBar, SaveButton, Spinner } from './pieces';
import { LONG_PRESS_MS, SWIPE_REPLY_PX, SWIPE_SPRING_BACK_MS, SWIPE_VISUAL_CAP_PX, formatTime, replySnippet, type Rect } from './constants';

export interface RowCtx {
  c: ChatColors;
  partnerName: string;
  connected: boolean;
  partnerOnline: boolean;
  onReply?: (msg: ChatMessage) => void;
  onSaveMedia?: (msg: ChatMessage) => void;
  /** long-press: open the popup for this message, anchored to its bubble */
  onOpenMenu: (msg: ChatMessage, bubble: React.ComponentRef<typeof View> | null) => void;
  onOpenViewer: (msg: ChatMessage) => void;
  onReactInfo: (id: string, rect: Rect) => void;
  jumpTo: (id: string) => void;
  /** the list's native scroll gesture: the list waits for a row's swipe to fail before it scrolls */
  scrollGesture: NativeGesture;
  /** inner width of the list (minus its horizontal padding) */
  contentWidth: number;
}

const sizeCache = new Map<string, { w: number; h: number }>();
const fit = (nat: { w: number; h: number } | null, maxW: number, maxH: number) => {
  if (!nat || !nat.w || !nat.h) return { w: 120, h: 80 };
  const s = Math.min(1, maxH / nat.h, maxW / nat.w);
  return { w: Math.max(120, Math.round(nat.w * s)), h: Math.max(80, Math.round(nat.h * s)) };
};

// ---------- pills without gestures ----------

function CallPill({ msg, c }: { msg: ChatMessage; c: ChatColors }) {
  const call = msg.call!;
  const kind = call.video ? 'Video' : 'Voice';
  const mm = String(Math.floor(call.duration / 60)).padStart(2, '0');
  const ss = String(call.duration % 60).padStart(2, '0');
  const bad = call.status !== 'completed';
  const Icon = bad ? PhoneMissed : call.outgoing ? PhoneOutgoing : PhoneIncoming;
  const label =
    call.status === 'completed'
      ? `${kind} call · ${mm}:${ss}`
      : call.status === 'declined'
        ? call.outgoing
          ? `${kind} call declined`
          : `You declined a ${kind.toLowerCase()} call`
        : call.outgoing
          ? `${kind} call · No answer`
          : `Missed ${kind.toLowerCase()} call`;
  const color = bad ? c.rose300 : c.emerald300;
  return (
    <View style={styles.center}>
      <View
        style={[
          styles.callPill,
          bad
            ? { backgroundColor: alpha(tw.rose500, 0.1), borderColor: alpha(tw.rose500, 0.25) }
            : { backgroundColor: alpha(tw.emerald500, 0.1), borderColor: alpha(tw.emerald500, 0.25) },
        ]}
      >
        {call.video && !bad ? <VideoIcon size={14} color={color} /> : <Icon size={14} color={color} />}
        <Text style={[styles.callText, { color }]}>{label}</Text>
        <Text style={[styles.callTime, { color, opacity: 0.6 }]}>{formatTime(msg.timestamp)}</Text>
      </View>
    </View>
  );
}

function SystemPill({ msg, c }: { msg: ChatMessage; c: ChatColors }) {
  return (
    <View style={styles.center}>
      <Text style={[styles.systemPill, { color: c.theme === 'light' ? c.amber300 : alpha(c.amber300, 0.9), backgroundColor: alpha(tw.amber500, 0.1), borderColor: alpha(tw.amber500, 0.2) }]}>{msg.text}</Text>
    </View>
  );
}

function ReceivingBox({ msg, ctx }: { msg: ChatMessage; ctx: RowCtx }) {
  const { c } = ctx;
  const isMe = msg.sender === 'me';
  return (
    <View style={{ alignItems: isMe ? 'flex-end' : 'flex-start' }}>
      <View style={[styles.receiving, { backgroundColor: c.bg800, borderColor: alpha(c.border700, 0.6) }]}>
        {msg.replyTo && <Quote r={msg.replyTo} isMe={false} ctx={ctx} />}
        <View style={styles.receivingRow}>
          <Spinner size={16} color={c.emerald400} />
          <Text style={[styles.receivingText, { color: c.text200 }]}>
            Receiving {msg.mediaKind === 'image' ? 'photo' : 'video'}… {Math.round((msg.progress || 0) * 100)}%
          </Text>
        </View>
        <ProgressBar value={msg.progress || 0} />
      </View>
    </View>
  );
}

// ---------- parts of a bubble ----------

/** The quoted message at the top of a reply. */
function Quote({ r, isMe, ctx }: { r: ReplyRef; isMe: boolean; ctx: RowCtx }) {
  const { c } = ctx;
  // Quoted text colour. Inside my own indigo-600 bubble in the LIGHT theme the port keeps it white at 80 %.
  // This is a deliberate deviation from the web app, not parity: there chat-theme.css remaps `.text-slate-200/80` to a dark
  // stone colour (rgb(41 37 36 / .8)) and its white override only matches `.text-slate-200`, so the web shows dark text on
  // indigo. White on indigo is the readable choice, so it is kept here.
  const snippetColor = alpha(isMe && c.theme === 'light' ? '#ffffff' : c.text200, 0.8);
  return (
    <Pressable
      onPress={() => ctx.jumpTo(r.id)}
      style={[styles.quote, isMe ? { backgroundColor: 'rgba(0,0,0,0.2)', borderLeftColor: 'rgba(255,255,255,0.7)' } : { backgroundColor: 'rgba(0,0,0,0.25)', borderLeftColor: tw.emerald400 }]}
    >
      <Text style={[styles.quoteName, { color: isMe ? 'rgba(255,255,255,0.9)' : c.emerald300 }]}>{r.mine ? 'You' : ctx.partnerName}</Text>
      <Text numberOfLines={1} style={[styles.quoteSnippet, { color: snippetColor }]}>
        {replySnippet(r)}
      </Text>
    </Pressable>
  );
}

/** Emoji reactions shown just under a bubble. Tap the pill to see who reacted with what. */
function Reactions({ msg, isMe, ctx, onZone }: { msg: ChatMessage; isMe: boolean; ctx: RowCtx; onZone: (zone: LayoutRectangle | null) => void }) {
  const ref = useRef<React.ComponentRef<typeof View>>(null);
  const list = [msg.reactions?.me, msg.reactions?.peer].filter(Boolean) as string[];
  const has = list.length > 0;
  // the row must stop treating this area as "no-gesture" once the pill is gone (last reaction removed, or the row unmounts)
  useEffect(() => {
    if (!has) onZone(null);
    return () => onZone(null);
  }, [has, onZone]);
  if (!has) return null;
  const { c } = ctx;
  return (
    <View
      onLayout={(e) => onZone(e.nativeEvent.layout)}
      style={[styles.reactionsWrap, isMe ? { alignSelf: 'flex-end', paddingRight: 8 } : { alignSelf: 'flex-start', paddingLeft: 8 }]}
    >
      <Pressable
        ref={ref}
        accessibilityRole="button"
        accessibilityLabel="See who reacted"
        onPress={() => ref.current?.measureInWindow((x, y, w, h) => ctx.onReactInfo(msg.id, { left: x, right: x + w, top: y, bottom: y + h }))}
        style={({ pressed }) => [styles.reactPill, { backgroundColor: c.bg800, borderColor: alpha(c.border600, 0.7) }, pressed && styles.scale95]}
      >
        {list.map((e, i) => (
          <Text key={i} style={styles.reactEmoji}>
            {e}
          </Text>
        ))}
      </Pressable>
    </View>
  );
}

/** Small status dot under your own messages: red = partner offline / no internet, blue = partner online, green = seen */
function StatusDot({ msg, ctx, inBubble }: { msg: ChatMessage; ctx: RowCtx; inBubble: boolean }) {
  const seen = msg.status === 'seen';
  const offline = !ctx.connected || !ctx.partnerOnline;
  const color = seen ? tw.emerald400 : offline ? tw.rose500 : tw.sky400;
  const label = seen ? 'Seen' : offline ? 'Waiting - partner is offline' : 'Sent - not seen yet';
  const word = seen ? 'Seen' : offline ? 'Waiting' : 'Sent';
  const pal = inBubble ? ctx.c.bubble : ctx.c;
  const wordColor = seen ? pal.emerald300 : offline ? pal.rose300 : pal.sky200;
  return (
    <View accessibilityLabel={label} style={styles.dotWrap}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={[styles.dotWord, { color: wordColor }]}>{word}</Text>
    </View>
  );
}

function TimeLine({ msg, ctx, isMe, inBubble }: { msg: ChatMessage; ctx: RowCtx; isMe: boolean; inBubble: boolean }) {
  const { c } = ctx;
  const color = inBubble ? (isMe ? c.bubble.indigo200 : c.text400) : c.text500;
  return (
    <View style={[styles.timeRow, inBubble ? styles.timeRowInBubble : styles.timeRowOutside]}>
      <Text style={[styles.timeText, { color }]}>{formatTime(msg.timestamp)}</Text>
      {isMe && <StatusDot msg={msg} ctx={ctx} inBubble={inBubble} />}
    </View>
  );
}

function PhotoImage({ uri, maxW, borderColor, onPress, onPressIn }: { uri: string; maxW: number; borderColor: string; onPress: () => void; onPressIn: () => void }) {
  const [nat, setNat] = useState<{ w: number; h: number } | null>(() => sizeCache.get(uri) ?? null);
  const dims = fit(nat, maxW, 256);
  return (
    <Pressable onPress={onPress} onPressIn={onPressIn}>
      <Image
        source={{ uri }}
        contentFit="cover"
        onLoad={(e) => {
          const { width, height } = e.source;
          if (width && height) {
            sizeCache.set(uri, { w: width, h: height });
            setNat({ w: width, h: height });
          }
        }}
        style={[styles.photo, { width: dims.w, height: dims.h, borderColor }]}
      />
    </Pressable>
  );
}

/** The actual player. Only mounted after the first tap, so a chat full of videos does not hold one native player each. */
function VideoSurface({ uri, onSize }: { uri: string; onSize: (w: number, h: number) => void }) {
  const player = useVideoPlayer(uri, (p) => {
    p.play();
  });
  useEventListener(player, 'sourceLoad', (p) => {
    const t = p.availableVideoTracks?.[0];
    if (t?.size?.width && t.size.height) onSize(t.size.width, t.size.height);
  });
  // textureView: the default Android SurfaceView is not clipped by the bubble's rounded corners
  return (
    <VideoView
      player={player}
      nativeControls
      contentFit="contain"
      allowsPictureInPicture={false}
      fullscreenOptions={{ enable: true }}
      surfaceType="textureView"
      style={StyleSheet.absoluteFill}
    />
  );
}

function VideoBox({
  uri,
  maxW,
  borderColor,
  guard,
  onPressIn,
  children,
}: {
  uri: string;
  maxW: number;
  borderColor: string;
  guard: (fn: () => void) => () => void;
  onPressIn: () => void;
  children?: React.ReactNode;
}) {
  // A plain dark box with a Play button first; the player is created on the first tap (and starts playing).
  const [started, setStarted] = useState(false);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(() => sizeCache.get(uri) ?? null);
  const onSize = useCallback(
    (w: number, h: number) => {
      sizeCache.set(uri, { w, h });
      setNat({ w, h });
    },
    [uri]
  );
  const dims = nat ? fit(nat, maxW, 288) : { w: maxW, h: Math.min(288, Math.round((maxW * 9) / 16)) };
  return (
    <View style={[styles.video, { width: dims.w, height: dims.h, borderColor }]}>
      {started ? (
        <VideoSurface uri={uri} onSize={onSize} />
      ) : (
        <Pressable accessibilityRole="button" accessibilityLabel="Play video" onPressIn={onPressIn} onPress={guard(() => setStarted(true))} style={styles.videoPoster}>
          <View style={styles.playCircle}>
            <Play size={22} color={tw.white} fill={tw.white} style={styles.playIcon} />
          </View>
        </Pressable>
      )}
      {children}
    </View>
  );
}

// ---------- a row with gestures (deleted / photo / video / text) ----------

/** Is the point inside one of the flat `[x, y, w, h, x, y, w, h, ...]` rectangles? (runs on the UI thread) */
function inZones(zones: number[], x: number, y: number) {
  'worklet';
  for (let i = 0; i + 3 < zones.length; i += 4) {
    if (x >= zones[i] && x <= zones[i] + zones[i + 2] && y >= zones[i + 1] && y <= zones[i + 1] + zones[i + 3]) return true;
  }
  return false;
}

function GestureRow({ msg, ctx, flash }: { msg: ChatMessage; ctx: RowCtx; flash: boolean }) {
  const { c } = ctx;
  const isMe = msg.sender === 'me';
  const bubbleRef = useRef<React.ComponentRef<typeof View>>(null);
  const longFired = useRef(false); // a long-press must not also "tap" the photo/video underneath
  const tx = useSharedValue(0);
  const fired = useSharedValue(false); // reply already triggered during this gesture

  // The small reply button and the reactions pill must not start the row's long-press or swipe (the web stops pointer-down
  // there). Their rectangles are kept in row coordinates; a touch that starts inside one makes both row gestures fail, so
  // the Pressable underneath still gets the tap and the list still scrolls.
  const zones = useSharedValue<number[]>([]);
  const layouts = useRef<{ row: LayoutRectangle | null; btn: LayoutRectangle | null; react: LayoutRectangle | null }>({ row: null, btn: null, react: null });
  const syncZones = useCallback(() => {
    const { row, btn, react } = layouts.current;
    const z: number[] = [];
    if (row && btn) z.push(row.x + btn.x, row.y + btn.y, btn.width, btn.height); // the button sits in the row of bubble + button
    if (react) z.push(react.x, react.y, react.width, react.height);
    zones.set(z);
  }, [zones]);
  const onMediaRowLayout = (e: LayoutChangeEvent) => {
    layouts.current.row = e.nativeEvent.layout;
    syncZones();
  };
  const onReplyBtnLayout = (e: LayoutChangeEvent) => {
    layouts.current.btn = e.nativeEvent.layout;
    syncZones();
  };
  const onReactionsZone = useCallback(
    (zone: LayoutRectangle | null) => {
      layouts.current.react = zone;
      syncZones();
    },
    [syncZones]
  );
  const hasReplyBtn = Boolean(ctx.onReply) && !msg.deleted;
  useEffect(() => {
    if (!hasReplyBtn) {
      layouts.current.btn = null;
      syncZones();
    }
  }, [hasReplyBtn, syncZones]);

  const fireReply = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    ctx.onReply?.(msg);
  };
  const openMenu = () => {
    longFired.current = true;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    ctx.onOpenMenu(msg, bubbleRef.current);
  };

  const canSwipe = Boolean(ctx.onReply) && !msg.deleted;
  const pan = usePanGesture({
    enabled: canSwipe,
    // Nothing in the list scrolls until this gesture activates or fails, so it must fail fast on vertical movement.
    // A little sideways slack (8) keeps a slightly drifting finger from cancelling the long-press.
    activeOffsetX: 8,
    failOffsetY: [-10, 10],
    block: ctx.scrollGesture,
    onTouchesDown: (e) => {
      const t = e.changedTouches[0] ?? e.allTouches[0];
      if (t && inZones(zones.get(), t.x, t.y)) GestureStateManager.fail(e.handlerTag);
    },
    onUpdate: (e) => {
      if (fired.value) return;
      // the message follows the finger, and the reply starts as soon as the slide is light-but-clear
      tx.value = Math.max(0, Math.min(e.translationX, SWIPE_VISUAL_CAP_PX));
      if (e.translationX > SWIPE_REPLY_PX) {
        fired.value = true;
        tx.value = withTiming(0, { duration: SWIPE_SPRING_BACK_MS }); // springs back
        scheduleOnRN(fireReply);
      }
    },
    onDeactivate: () => {
      fired.value = false;
      tx.value = withTiming(0, { duration: SWIPE_SPRING_BACK_MS });
    },
  });
  const longPress = useLongPressGesture({
    minDuration: LONG_PRESS_MS,
    maxDistance: 10,
    onTouchesDown: (e) => {
      const t = e.changedTouches[0] ?? e.allTouches[0];
      if (t && inZones(zones.get(), t.x, t.y)) GestureStateManager.fail(e.handlerTag);
    },
    onActivate: () => {
      scheduleOnRN(openMenu);
    },
  });
  const gesture = useCompetingGestures(pan, longPress);
  const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: tx.value }] }));

  const guardedTap = (fn: () => void) => () => {
    if (longFired.current) {
      longFired.current = false;
      return;
    }
    fn();
  };
  const resetGuard = () => {
    longFired.current = false;
  };

  const flashRing = flash ? <View pointerEvents="none" style={styles.flashRing} /> : null;
  const replyBtn =
    ctx.onReply && !msg.deleted ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Reply"
        onLayout={onReplyBtnLayout}
        onPress={() => ctx.onReply?.(msg)}
        style={({ pressed }) => [styles.replyBtn, pressed && styles.scale90]}
      >
        <Reply size={16} color={c.text500} />
      </Pressable>
    ) : null;
  const border60 = alpha(c.border700, 0.6);

  let body: React.ReactNode;
  if (msg.deleted) {
    // "Delete for everyone" tombstone
    body = (
      <View ref={bubbleRef} style={[styles.tombstone, { borderColor: c.border800 }]}>
        <Ban size={14} color={c.text500} />
        <Text style={[styles.tombstoneText, { color: c.text500 }]}>{isMe ? 'You deleted this message' : 'This message was deleted'}</Text>
      </View>
    );
  } else if (msg.imageUrl) {
    const maxW = Math.round(ctx.contentWidth * 0.72);
    body = (
      <>
        <View style={styles.mediaRow} onLayout={onMediaRowLayout}>
          {isMe && replyBtn}
          <View ref={bubbleRef} style={{ maxWidth: maxW }}>
            {flashRing}
            {msg.replyTo && (
              <View style={[styles.quoteWrap, isMe ? { backgroundColor: c.indigo600 } : { backgroundColor: c.bg800, borderWidth: 1, borderColor: border60 }]}>
                <Quote r={msg.replyTo} isMe={isMe} ctx={ctx} />
              </View>
            )}
            <View>
              <PhotoImage uri={msg.imageUrl} maxW={maxW} borderColor={border60} onPress={guardedTap(() => ctx.onOpenViewer(msg))} onPressIn={resetGuard} />
              <View style={styles.saveBottomRight}>
                <SaveButton msg={msg} onSaveMedia={ctx.onSaveMedia} />
              </View>
            </View>
          </View>
          {!isMe && replyBtn}
        </View>
        <Reactions msg={msg} isMe={isMe} ctx={ctx} onZone={onReactionsZone} />
        <TimeLine msg={msg} ctx={ctx} isMe={isMe} inBubble={false} />
      </>
    );
  } else if (msg.videoUrl) {
    const maxW = Math.round(ctx.contentWidth * 0.72);
    body = (
      <>
        <View style={styles.mediaRow} onLayout={onMediaRowLayout}>
          {isMe && replyBtn}
          <View ref={bubbleRef} style={{ maxWidth: maxW }}>
            {flashRing}
            {msg.replyTo && (
              <View style={[styles.quoteWrap, isMe ? { backgroundColor: c.indigo600 } : { backgroundColor: c.bg800, borderWidth: 1, borderColor: border60 }]}>
                <Quote r={msg.replyTo} isMe={isMe} ctx={ctx} />
              </View>
            )}
            <VideoBox uri={msg.videoUrl} maxW={maxW} borderColor={border60} guard={guardedTap} onPressIn={resetGuard}>
              {msg.transfer === 'sending' ? (
                <View style={styles.sendingStrip}>
                  <Text style={[styles.sendingText, { color: c.theme === 'light' ? '#E7E5E4' : c.text100 }]}>Sending… {Math.round((msg.progress || 0) * 100)}%</Text>
                  <ProgressBar value={msg.progress || 0} />
                </View>
              ) : (
                <View style={styles.saveTopRight}>
                  <SaveButton msg={msg} onSaveMedia={ctx.onSaveMedia} />
                </View>
              )}
            </VideoBox>
          </View>
          {!isMe && replyBtn}
        </View>
        <Reactions msg={msg} isMe={isMe} ctx={ctx} onZone={onReactionsZone} />
        <TimeLine msg={msg} ctx={ctx} isMe={isMe} inBubble={false} />
      </>
    );
  } else {
    body = (
      <>
        <View style={styles.mediaRow} onLayout={onMediaRowLayout}>
          {isMe && replyBtn}
          <View
            ref={bubbleRef}
            style={[
              styles.textBubble,
              { maxWidth: Math.round(ctx.contentWidth * 0.8) },
              isMe ? { backgroundColor: c.indigo600, borderBottomRightRadius: 6 } : { backgroundColor: c.bg800, borderBottomLeftRadius: 6, borderWidth: 1, borderColor: border60 },
            ]}
          >
            {flashRing}
            {msg.replyTo && <Quote r={msg.replyTo} isMe={isMe} ctx={ctx} />}
            <Text style={[styles.textBody, { color: isMe ? tw.white : c.text100 }]}>{msg.text}</Text>
            <TimeLine msg={msg} ctx={ctx} isMe={isMe} inBubble />
          </View>
          {!isMe && replyBtn}
        </View>
        <Reactions msg={msg} isMe={isMe} ctx={ctx} onZone={onReactionsZone} />
      </>
    );
  }

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={[{ alignItems: isMe ? 'flex-end' : 'flex-start' }, rowStyle]}>{body}</Animated.View>
    </GestureDetector>
  );
}

export const MessageRow = memo(function MessageRow({ msg, ctx, flash }: { msg: ChatMessage; ctx: RowCtx; flash: boolean }) {
  if (msg.call) return <CallPill msg={msg} c={ctx.c} />;
  if (msg.sender === 'system') return <SystemPill msg={msg} c={ctx.c} />;
  // Incoming media still arriving (no gestures)
  if (!msg.deleted && !msg.imageUrl && msg.transfer && !msg.videoUrl) return <ReceivingBox msg={msg} ctx={ctx} />;
  return <GestureRow msg={msg} ctx={ctx} flash={flash} />;
});

const styles = StyleSheet.create({
  center: { alignItems: 'center' },
  callPill: { flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 9999, paddingHorizontal: 14, paddingVertical: 6, borderWidth: 1 },
  callText: { fontSize: 12, lineHeight: 16 },
  callTime: { fontSize: 10, lineHeight: 12 },
  systemPill: { fontSize: 11, lineHeight: 15, borderRadius: 9999, paddingHorizontal: 12, paddingVertical: 4, borderWidth: 1, overflow: 'hidden', textAlign: 'center' },
  receiving: { width: 224, borderRadius: 16, borderWidth: 1, paddingHorizontal: 16, paddingVertical: 12, gap: 8 },
  receivingRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  receivingText: { fontSize: 12, lineHeight: 16 },
  quote: { marginBottom: 6, borderRadius: 8, borderLeftWidth: 3, paddingHorizontal: 10, paddingVertical: 6, alignSelf: 'stretch' },
  quoteName: { fontSize: 11, lineHeight: 14, fontWeight: '600' },
  quoteSnippet: { fontSize: 12, lineHeight: 16, maxWidth: 224 },
  quoteWrap: { borderRadius: 16, paddingHorizontal: 8, paddingTop: 8 },
  reactionsWrap: { marginTop: -8, zIndex: 1 },
  reactPill: { flexDirection: 'row', alignItems: 'center', gap: 2, borderRadius: 9999, borderWidth: 1, paddingHorizontal: 6, paddingVertical: 2, elevation: 2 },
  reactEmoji: { fontSize: 14, lineHeight: 20 },
  dotWrap: { flexDirection: 'row', alignItems: 'center', marginLeft: 6 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  dotWord: { marginLeft: 4, fontSize: 10, lineHeight: 11 },
  timeRow: { flexDirection: 'row', alignItems: 'center' },
  timeRowInBubble: { justifyContent: 'flex-end', marginTop: 2 },
  timeRowOutside: { marginTop: 4 },
  timeText: { fontSize: 10, lineHeight: 12 },
  mediaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '100%' },
  replyBtn: { alignSelf: 'center', flexShrink: 0, width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  flashRing: { position: 'absolute', top: -2, left: -2, right: -2, bottom: -2, borderWidth: 2, borderColor: alpha(tw.emerald400, 0.7), borderRadius: 18, zIndex: 2 },
  tombstone: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 8 },
  tombstoneText: { fontSize: 12, lineHeight: 16, fontStyle: 'italic' },
  photo: { borderRadius: 16, borderWidth: 1, elevation: 4 },
  video: { borderRadius: 16, borderWidth: 1, overflow: 'hidden', backgroundColor: tw.black, elevation: 4 },
  videoPoster: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  playCircle: { width: 48, height: 48, borderRadius: 24, backgroundColor: 'rgba(255,255,255,0.2)', alignItems: 'center', justifyContent: 'center' },
  playIcon: { marginLeft: 2 },
  saveBottomRight: { position: 'absolute', bottom: 8, right: 8 },
  saveTopRight: { position: 'absolute', top: 8, right: 8 },
  sendingStrip: { position: 'absolute', left: 0, right: 0, bottom: 0, borderBottomLeftRadius: 16, borderBottomRightRadius: 16, backgroundColor: 'rgba(0,0,0,0.7)', paddingHorizontal: 12, paddingVertical: 8, gap: 6 },
  sendingText: { fontSize: 11, lineHeight: 14 },
  textBubble: { minWidth: 0, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 8, elevation: 3 },
  textBody: { fontSize: 15, lineHeight: 21 },
  scale95: { transform: [{ scale: 0.95 }] },
  scale90: { transform: [{ scale: 0.9 }] },
});
