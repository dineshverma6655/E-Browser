// Message list, bubbles, composer, gestures and popups (port of the web app's src/components/ChatSheet.tsx).
// 'sheet' = bottom overlay over the call screen (68 % tall, always dark); 'inline' = fills the chat screen.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { GestureDetector, useNativeGesture } from 'react-native-gesture-handler';
import { KeyboardAvoidingView, KeyboardEvents, useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import * as ImagePicker from 'expo-image-picker';
import { Camera, Flame, Image as ImageIcon, MessageCircle, Plus, Send, Trash2, X } from 'lucide-react-native';
import type { ChatMessage, LocalFile } from '../types';
import type { ChatSheetProps } from './contracts';
import { useChatColors } from '../lib/chatTheme';
import { alpha, tw, type ChatColors } from '../lib/theme';
import { fileSize } from '../lib/files';
import { withSystemDialog } from '../lib/systemDialog';
import { CameraCapture } from './CameraCapture';
import { MessageRow, type RowCtx } from './chat/MessageRow';
import { LongPressMenu, PhotoViewer, ReactInfoPopup, type MenuState } from './chat/Popups';
import { FLASH_MS, MAX_IMAGES_PER_SEND, MAX_VIDEO_BYTES, MENU_GRACE_MS, compressImage, messageSnippet, type Rect } from './chat/constants';

const Separator = () => <View style={{ height: 12 }} />;

function EmptyState({ c }: { c: ChatColors }) {
  return (
    <View style={styles.empty}>
      <View style={[styles.emptyCircle, { backgroundColor: c.bg900, borderColor: c.border800 }]}>
        <MessageCircle size={24} color={c.text500} />
      </View>
      <Text style={[styles.emptyTitle, { color: c.text300 }]}>No messages yet</Text>
      <Text style={[styles.emptyText, { color: c.text500 }]}>Photos and videos stay in the chat until it is cleared. Press and hold a message to reply, react or delete it.</Text>
    </View>
  );
}

/** Always-current ref to a value (so list rows can keep stable callbacks). */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

export function ChatSheet(props: ChatSheetProps) {
  const {
    isOpen,
    onClose,
    messages,
    onSendMessage,
    onSendPhoto,
    onSendVideo,
    onSaveMedia,
    onClearChat,
    onNotice,
    replyTarget = null,
    onReply,
    onCancelReply,
    onReact,
    onDeleteForMe,
    onDeleteForEveryone,
    partnerOnline = true,
    connected = true,
    partnerName = 'Partner',
    variant = 'sheet',
  } = props;
  // keepOnClose: closing only hides the sheet. Messages, photos and videos live in the hook, so nothing is lost here either way.
  const inline = variant === 'inline';
  const c = useChatColors(variant === 'sheet' ? 'dark' : undefined);
  const insets = useSafeAreaInsets();
  // Edge-to-edge: the keyboard's height already covers the navigation-bar area, so the bottom safe-area padding is only
  // wanted while the keyboard is closed (otherwise the message box floats a navigation bar's height above the keyboard).
  const keyboardVisible = useKeyboardState((s) => s.isVisible);
  const { width: winW } = useWindowDimensions();

  const [inputText, setInputText] = useState('');
  const [inputFocused, setInputFocused] = useState(false);
  const [viewer, setViewer] = useState<ChatMessage | null>(null);
  const [attachMenu, setAttachMenu] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  // Long-press popup anchored next to the pressed message (like WhatsApp)
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [moreEmoji, setMoreEmoji] = useState(false);
  // Tiny "who reacted with what" popup, opened by tapping the reaction pill under a message
  const [reactInfo, setReactInfo] = useState<{ id: string; rect: Rect } | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [listWidth, setListWidth] = useState(winW);
  const [composerH, setComposerH] = useState(68);

  // The parent hid the sheet (it stays mounted): forget every popup, so reopening it never shows a stale one.
  const visible = isOpen || inline;
  const [wasVisible, setWasVisible] = useState(visible);
  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (!visible) {
      setViewer(null);
      setMenu(null);
      setMoreEmoji(false);
      setReactInfo(null);
      setAttachMenu(false);
      setCameraOpen(false);
    }
  }

  const listRef = useRef<FlatList<ChatMessage>>(null);
  const inputRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const menuOpenedAt = useRef(0); // the finger-lift right after a long-press must not close the popup it just opened
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wantEnd = useRef(false);

  // The list's own scroll gesture: every row's swipe blocks it, so the list waits for the row to fail before scrolling.
  const scrollGesture = useNativeGesture({});

  useEffect(() => {
    if (isOpen || inline) {
      wantEnd.current = true;
      requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
    }
  }, [isOpen, inline, messages.length]);

  // Keyboard opened or closed (visible area changed): keep the newest message in view, like the web app did on every resize
  useEffect(() => {
    const toEnd = () => listRef.current?.scrollToEnd({ animated: false });
    const subs = [KeyboardEvents.addListener('keyboardDidShow', toEnd), KeyboardEvents.addListener('keyboardDidHide', toEnd)];
    return () => subs.forEach((sub) => sub.remove());
  }, []);

  // Replying: jump straight to the composer
  useEffect(() => {
    if (replyTarget) inputRef.current?.focus();
  }, [replyTarget]);

  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
      if (menuTimer.current) clearTimeout(menuTimer.current);
      if (retryTimer.current) clearTimeout(retryTimer.current);
    },
    []
  );

  // attach (+) rotates 45° while its popover is open
  const rot = useSharedValue(0);
  useEffect(() => {
    rot.value = withTiming(attachMenu ? 45 : 0, { duration: 150 });
  }, [attachMenu, rot]);
  const plusStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${rot.value}deg` }] }));

  const messagesRef = useLatest(messages);
  const onNoticeRef = useLatest(onNotice);

  const jumpTo = useCallback(
    (id: string) => {
      const index = messagesRef.current.findIndex((m) => m.id === id);
      if (index < 0) {
        onNoticeRef.current?.('That message is no longer in this chat.');
        return;
      }
      listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
      setFlashId(id);
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlashId(null), FLASH_MS);
    },
    [messagesRef, onNoticeRef]
  );

  // ---- long-press popup on a message ----
  const openMenu = useCallback(
    (msg: ChatMessage, bubble: React.ComponentRef<typeof View> | null) => {
      const index = messagesRef.current.findIndex((m) => m.id === msg.id);
      if (index >= 0) listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false }); // make room above and below the bubble
      if (menuTimer.current) clearTimeout(menuTimer.current);
      menuTimer.current = setTimeout(() => {
        menuTimer.current = null;
        const place = (rect: Rect) => {
          setMoreEmoji(false);
          menuOpenedAt.current = Date.now();
          setMenu({ msg, rect });
        };
        if (!bubble) {
          place({ top: 300, bottom: 340, left: 16, right: listWidth - 16 });
          return;
        }
        bubble.measureInWindow((x, y, w, h) => place({ top: y, bottom: y + h, left: x, right: x + w }));
      }, 60);
    },
    [messagesRef, listWidth]
  );

  const closeMenu = () => {
    setMenu(null);
    setMoreEmoji(false);
  };

  const copyText = async (text: string) => {
    try {
      await Clipboard.setStringAsync(text);
    } catch {
      /* clipboard unavailable */
    }
    onNotice?.('Copied');
  };

  const onReplyRef = useLatest(onReply);
  const onSaveMediaRef = useLatest(onSaveMedia);
  const hasReply = Boolean(onReply);
  const hasSave = Boolean(onSaveMedia);
  const stableReply = useMemo(() => (hasReply ? (m: ChatMessage) => onReplyRef.current?.(m) : undefined), [hasReply, onReplyRef]);
  const stableSave = useMemo(() => (hasSave ? (m: ChatMessage) => onSaveMediaRef.current?.(m) : undefined), [hasSave, onSaveMediaRef]);
  const onReactInfo = useCallback((id: string, rect: Rect) => setReactInfo({ id, rect }), []);
  const onOpenViewer = useCallback((m: ChatMessage) => setViewer(m), []);

  const ctx = useMemo<RowCtx>(
    () => ({
      c,
      partnerName,
      connected,
      partnerOnline,
      onReply: stableReply,
      onSaveMedia: stableSave,
      onOpenMenu: openMenu,
      onOpenViewer,
      onReactInfo,
      jumpTo,
      scrollGesture,
      contentWidth: Math.max(120, listWidth - 32),
    }),
    [c, partnerName, connected, partnerOnline, stableReply, stableSave, openMenu, onOpenViewer, onReactInfo, jumpTo, scrollGesture, listWidth]
  );

  // `flash` is a per-row prop (not part of ctx), so highlighting one message re-renders only that row
  const renderItem = useCallback(({ item }: { item: ChatMessage }) => <MessageRow msg={item} ctx={ctx} flash={flashId === item.id} />, [ctx, flashId]);

  if (!isOpen && !inline) return null;

  // Closing the chat only hides it: messages, photos and videos stay until "Clear chat" is pressed.
  const handleClose = () => {
    setViewer(null);
    setMenu(null);
    setMoreEmoji(false);
    setReactInfo(null);
    setAttachMenu(false);
    setCameraOpen(false);
    onClose();
  };

  const handleSendText = () => {
    if (inputText.trim()) {
      onSendMessage(inputText);
      setInputText('');
    }
  };

  const processFiles = async (files: LocalFile[]) => {
    if (!files.length) return;

    let images = files.filter((f) => f.type.startsWith('image/'));
    const videos = files.filter((f) => f.type.startsWith('video/'));

    if (images.length > MAX_IMAGES_PER_SEND) {
      onNotice?.(`You can send up to ${MAX_IMAGES_PER_SEND} photos at a time.`);
      images = images.slice(0, MAX_IMAGES_PER_SEND);
    }
    for (const file of images) {
      try {
        onSendPhoto?.(await compressImage(file.uri));
      } catch (e) {
        // the reason is shown too: this is what tells us what is wrong on a real phone
        onNotice?.(`One of the photos could not be read (${String((e as { message?: string })?.message || e).slice(0, 70)}).`);
      }
    }
    for (const file of videos) {
      if (file.size > MAX_VIDEO_BYTES) {
        onNotice?.('Videos must be 500 MB or smaller.');
        continue;
      }
      const ok = await onSendVideo?.(file);
      if (ok === false) break; // limit reached or failed: do not keep trying the rest
    }
  };

  const openCamera = () => {
    setAttachMenu(false);
    setCameraOpen(true); // in-app camera (photo + video)
  };

  // Gallery: any number of photos / videos can be picked; like the web app, only the first 20 photos are sent (with a notice,
  // see processFiles) and a video does not use up one of those 20. So no `selectionLimit` here.
  const openGallery = async () => {
    setAttachMenu(false);
    let res: ImagePicker.ImagePickerResult;
    try {
      // the picker (and any permission prompt it triggers) is one of the app's own system dialogs: no auto-lock / privacy shield meanwhile
      res = await withSystemDialog(() => ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], allowsMultipleSelection: true, quality: 1 }));
    } catch (e) {
      console.warn('[chat] gallery picker failed', e);
      return;
    }
    if (res.canceled) return;
    const ts = Date.now();
    const files: LocalFile[] = res.assets.map((a) => {
      const isVideo = a.type === 'video' || (a.mimeType ?? '').startsWith('video/');
      return isVideo
        ? { uri: a.uri, name: a.fileName || `video-${ts}.mp4`, type: a.mimeType || 'video/mp4', size: a.fileSize || fileSize(a.uri) }
        : { uri: a.uri, name: a.fileName || `photo-${ts}.jpg`, type: a.mimeType || 'image/jpeg', size: a.fileSize || fileSize(a.uri) };
    });
    void processFiles(files);
  };

  const reactMsg = reactInfo ? messages.find((x) => x.id === reactInfo.id) : undefined;
  const canSend = Boolean(inputText.trim());
  const border800_80 = alpha(c.border800, 0.8);

  return (
    <View style={inline ? styles.inlineRoot : [styles.sheetRoot, { backgroundColor: c.bg950, borderTopColor: alpha(c.border700, 0.7) }]}>
      <KeyboardAvoidingView behavior="padding" style={styles.flex}>
        {!inline && (
          <>
            <View style={styles.handleWrap}>
              <View style={[styles.handle, { backgroundColor: c.bg700 }]} />
            </View>
            <View style={[styles.sheetHeader, { borderBottomColor: border800_80, backgroundColor: c.bg950 }]}>
              <View style={styles.headerLeft}>
                <View style={[styles.flameCircle, { backgroundColor: alpha(tw.rose500, 0.15), borderColor: alpha(tw.rose500, 0.3) }]}>
                  <Flame size={16} color={c.rose400} />
                </View>
                <View style={styles.shrink}>
                  <Text numberOfLines={1} style={[styles.headerName, { color: c.text100 }]}>
                    {partnerName}
                  </Text>
                  <Text style={[styles.headerSub, { color: c.text400 }]}>Messages stay until you clear the chat</Text>
                </View>
              </View>
              <View style={styles.headerRight}>
                {onClearChat && (
                  <Pressable accessibilityRole="button" accessibilityLabel="Clear chat" onPress={onClearChat} style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: c.bg800 }]}>
                    <Trash2 size={16} color={c.text400} />
                  </Pressable>
                )}
                <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={handleClose} style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: c.bg800 }]}>
                  <X size={20} color={c.text400} />
                </Pressable>
              </View>
            </View>
          </>
        )}

        {/* Messages */}
        <GestureDetector gesture={scrollGesture}>
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(m) => m.id}
            renderItem={renderItem}
            extraData={flashId}
            ItemSeparatorComponent={Separator}
            ListEmptyComponent={<EmptyState c={c} />}
            style={styles.flex}
            contentContainerStyle={[styles.listContent, messages.length === 0 && styles.flexGrow]}
            onLayout={(e) => setListWidth(e.nativeEvent.layout.width)}
            showsVerticalScrollIndicator={false}
            overScrollMode="never"
            keyboardShouldPersistTaps="handled"
            removeClippedSubviews={false}
            onContentSizeChange={() => {
              if (wantEnd.current) {
                wantEnd.current = false;
                listRef.current?.scrollToEnd({ animated: true });
              }
            }}
            onScrollToIndexFailed={(info) => {
              listRef.current?.scrollToOffset({ offset: Math.max(0, info.averageItemLength * info.index), animated: false });
              if (retryTimer.current) clearTimeout(retryTimer.current);
              retryTimer.current = setTimeout(() => {
                retryTimer.current = null;
                listRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: true });
              }, 100);
            }}
          />
        </GestureDetector>

        {/* Reply preview above the composer */}
        {replyTarget && (
          <View style={[styles.replyBar, { borderTopColor: border800_80, backgroundColor: alpha(c.bg950, 0.95) }]}>
            <View style={styles.replyAccent} />
            <View style={styles.flexShrinkGrow}>
              <Text style={[styles.replyTitle, { color: c.emerald300 }]}>Replying to {replyTarget.sender === 'me' ? 'yourself' : partnerName}</Text>
              <Text numberOfLines={1} style={[styles.replySnippet, { color: c.text300 }]}>
                {messageSnippet(replyTarget)}
              </Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Cancel reply" onPress={onCancelReply} style={({ pressed }) => [styles.replyClose, pressed && { backgroundColor: c.bg800 }]}>
              <X size={16} color={c.text400} />
            </Pressable>
          </View>
        )}

        {/* Composer */}
        <View
          onLayout={(e) => setComposerH(e.nativeEvent.layout.height)}
          style={[styles.composer, { paddingBottom: 12 + (keyboardVisible ? 0 : insets.bottom), borderTopColor: border800_80, backgroundColor: inline ? alpha(c.bg950, 0.9) : c.bg950 }]}
        >
          <View style={styles.composerRow}>
            {(onSendPhoto || onSendVideo) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Attach"
                accessibilityState={{ expanded: attachMenu }}
                onPress={() => setAttachMenu((v) => !v)}
                style={({ pressed }) => [styles.roundBtn, attachMenu ? { backgroundColor: c.indigo600, borderColor: c.indigo500 } : { backgroundColor: c.bg900, borderColor: c.border800 }, pressed && styles.scale95]}
              >
                <Animated.View style={plusStyle}>
                  <Plus size={20} color={attachMenu ? tw.white : c.text300} />
                </Animated.View>
              </Pressable>
            )}

            <TextInput
              ref={inputRef}
              value={inputText}
              onChangeText={setInputText}
              placeholder="Message"
              placeholderTextColor={c.placeholder}
              returnKeyType="send"
              submitBehavior="submit"
              multiline={false}
              onSubmitEditing={handleSendText}
              onFocus={() => {
                setInputFocused(true);
                setAttachMenu(false);
              }}
              onBlur={() => setInputFocused(false)}
              style={[styles.input, { backgroundColor: c.bg900, borderColor: inputFocused ? c.indigo500 : c.border800, color: c.text100 }]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send"
              disabled={!canSend}
              onPress={handleSendText}
              style={({ pressed }) => [styles.roundBtn, { backgroundColor: pressed ? c.indigo500 : c.indigo600, borderColor: pressed ? c.indigo500 : c.indigo600 }, !canSend && styles.disabled, pressed && styles.scale95]}
            >
              <Send size={16} color={tw.white} style={styles.sendIcon} />
            </Pressable>
          </View>
        </View>

        {/* Attach popover: Camera (in-app camera, photo or video) / Gallery (up to 20 photos / a video) */}
        {attachMenu && (
          <>
            <Pressable style={styles.attachBackdrop} onPress={() => setAttachMenu(false)} />
            <View style={[styles.popover, { bottom: composerH + 4, backgroundColor: c.bg900, borderColor: c.border700 }]}>
              <Pressable onPress={openCamera} style={({ pressed }) => [styles.popItem, pressed && { backgroundColor: c.bg800 }]}>
                <Camera size={16} color={c.rose400} />
                <Text style={[styles.popText, { color: c.text100 }]}>Camera</Text>
              </Pressable>
              <Pressable onPress={() => void openGallery()} style={({ pressed }) => [styles.popItem, { borderTopWidth: 1, borderTopColor: c.border800 }, pressed && { backgroundColor: c.bg800 }]}>
                <ImageIcon size={16} color={c.indigo400} />
                <Text style={[styles.popText, { color: c.text100 }]}>Gallery</Text>
              </Pressable>
            </View>
          </>
        )}
      </KeyboardAvoidingView>

      {/* Long-press popup: 5 quick reactions + "+", then Reply / Copy / Delete — anchored next to the message */}
      {menu && (
        <LongPressMenu
          menu={menu}
          c={c}
          moreEmoji={moreEmoji}
          onMoreEmoji={() => setMoreEmoji(true)}
          canClose={() => Date.now() - menuOpenedAt.current > MENU_GRACE_MS}
          onClose={closeMenu}
          onReact={onReact}
          onReply={onReply}
          onCopy={(t) => void copyText(t)}
          onDeleteForMe={onDeleteForMe}
          onDeleteForEveryone={onDeleteForEveryone}
        />
      )}

      {/* Who reacted with what */}
      {reactInfo && reactMsg && <ReactInfoPopup msg={reactMsg} rect={reactInfo.rect} c={c} partnerName={partnerName} onReact={onReact} onClose={() => setReactInfo(null)} />}

      {/* CameraCapture is itself a full-screen Modal (with its own Back handling): no wrapper Modal around it */}
      {cameraOpen && (
        <CameraCapture
          onClose={() => setCameraOpen(false)}
          onCapture={(file) => {
            setCameraOpen(false);
            void processFiles([file]); // the captured file itself is left alone: only a discarded capture is deleted (by CameraCapture)
          }}
        />
      )}

      {/* Fullscreen photo viewer — unlimited replay while the chat is open */}
      {viewer?.imageUrl && <PhotoViewer msg={viewer} c={c} onSaveMedia={onSaveMedia} onClose={() => setViewer(null)} />}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  flexGrow: { flexGrow: 1 },
  shrink: { flexShrink: 1, minWidth: 0 },
  flexShrinkGrow: { flex: 1, minWidth: 0 },
  inlineRoot: { flex: 1, minHeight: 0 },
  sheetRoot: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: 50,
    height: '68%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    overflow: 'hidden',
    boxShadow: '0 -12px 40px rgba(0,0,0,0.6)',
  },
  handleWrap: { alignItems: 'center', paddingTop: 8 },
  handle: { width: 40, height: 4, borderRadius: 9999 },
  sheetHeader: { paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 },
  flameCircle: { width: 32, height: 32, borderRadius: 16, borderWidth: 1, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  headerName: { fontSize: 14, lineHeight: 20, fontWeight: '600' },
  headerSub: { fontSize: 10, lineHeight: 14 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  iconBtn: { padding: 8, borderRadius: 9999 },
  listContent: { paddingHorizontal: 16, paddingVertical: 16 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  emptyCircle: { width: 56, height: 56, borderRadius: 28, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  emptyTitle: { fontSize: 14, lineHeight: 20, fontWeight: '500', textAlign: 'center' },
  emptyText: { fontSize: 12, lineHeight: 19.5, marginTop: 4, maxWidth: 256, textAlign: 'center' },
  replyBar: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 1 },
  replyAccent: { width: 4, alignSelf: 'stretch', borderRadius: 4, backgroundColor: tw.emerald400 },
  replyTitle: { fontSize: 11, lineHeight: 14, fontWeight: '600' },
  replySnippet: { fontSize: 12, lineHeight: 16 },
  replyClose: { padding: 6, borderRadius: 9999 },
  composer: { paddingHorizontal: 12, paddingTop: 8, borderTopWidth: 1 },
  composerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  roundBtn: { width: 44, height: 44, borderRadius: 22, borderWidth: 1, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  input: { flex: 1, minWidth: 0, borderWidth: 1, borderRadius: 9999, paddingHorizontal: 16, paddingVertical: 12, fontSize: 16, lineHeight: 24 },
  sendIcon: { marginLeft: 2 },
  disabled: { opacity: 0.4 },
  attachBackdrop: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 20 },
  popover: { position: 'absolute', left: 12, zIndex: 30, width: 176, borderRadius: 16, borderWidth: 1, overflow: 'hidden', elevation: 24 },
  popItem: { width: '100%', flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12 },
  popText: { fontSize: 14, lineHeight: 20 },
  scale95: { transform: [{ scale: 0.95 }] },
});
