// Overlays of the chat: long-press popup (quick reactions / full picker / actions / delete choices), "who reacted" popup
// and the full-screen photo viewer. All are <Modal>s so they sit above the call screen and the 68 % chat sheet alike.
// Every Modal is also `navigationBarTranslucent` (the app is edge-to-edge), so a Modal's area is the whole window: the
// backdrop dims the navigation bar too and `useWindowDimensions()` is exactly the Modal's size. Anything that is
// positioned from the window height keeps `insets.bottom` clear so it never sits under the navigation bar.
import React, { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import { Copy as CopyIcon, Plus, Reply, Trash2, X } from 'lucide-react-native';
import type { ChatMessage } from '../../types';
import { alpha, tw, type ChatColors } from '../../lib/theme';
import { SaveButton } from './pieces';
import { ALL_EMOJIS, QUICK_REACTIONS, type Rect } from './constants';

// ---------- long-press popup ----------

export interface MenuState {
  msg: ChatMessage;
  rect: Rect;
}

interface LongPressMenuProps {
  menu: MenuState;
  c: ChatColors;
  moreEmoji: boolean;
  onMoreEmoji: () => void;
  /** false while the finger-lift right after the long-press could still land on the backdrop */
  canClose: () => boolean;
  onClose: () => void;
  onReact?: (msgId: string, emoji: string) => void;
  onReply?: (msg: ChatMessage) => void;
  onCopy: (text: string) => void;
  /** "Delete" opens the delete choices inside this same Modal (a second Modal presented while this one dismisses can get dropped on iOS) */
  onDeleteForMe?: (id: string) => void;
  onDeleteForEveryone?: (id: string) => void;
}

export function LongPressMenu({ menu, c, moreEmoji, onMoreEmoji, canClose, onClose, onReact, onReply, onCopy, onDeleteForMe, onDeleteForEveryone }: LongPressMenuProps) {
  const { width: vw, height: vh } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [deleting, setDeleting] = useState(false);
  const hasDelete = Boolean(onDeleteForMe || onDeleteForEveryone);
  const { msg, rect } = menu;
  const mine = msg.sender === 'me';
  const minX = 8;
  const maxX = vw - 8;
  const avail = Math.max(200, maxX - minX);
  const BW = Math.min(296, avail); // emoji bar / picker width
  const MW = Math.min(216, avail); // action menu width
  const canCopy = !msg.deleted && Boolean(msg.text);
  const actionCount = (!msg.deleted && onReply ? 1 : 0) + (canCopy ? 1 : 0) + (hasDelete ? 1 : 0);
  const MH = actionCount * 46 + 2;
  const clampX = (x: number, w: number) => Math.max(minX, Math.min(x, maxX - w));
  const barLeft = clampX(mine ? rect.right - BW : rect.left, BW);
  const menuLeft = clampX(mine ? rect.right - MW : rect.left, MW);
  const topMin = Math.max(8, insets.top + 4);
  const bottomMax = vh - Math.max(8, insets.bottom + 4); // lowest y a popup may reach (clear of the navigation bar)
  const barTop = Math.max(topMin, rect.top - 60);
  const menuTop = Math.min(rect.bottom + 8, bottomMax - MH);
  const gridTop = Math.max(topMin, Math.min(rect.top - 60, bottomMax - 284));
  const cell = Math.floor((BW - 16 - 5 * 2) / 6);

  const pick = (emoji: string) => {
    onReact?.(msg.id, emoji);
    onClose();
  };
  const selectedStyle = { backgroundColor: alpha(tw.indigo600, 0.4), borderWidth: 1, borderColor: tw.indigo400 };

  const actions = [
    !msg.deleted && onReply
      ? {
          key: 'reply',
          label: 'Reply',
          icon: <Reply size={16} color={c.text300} />,
          danger: false,
          run: () => {
            onReply(msg);
            onClose();
          },
        }
      : null,
    canCopy
      ? {
          key: 'copy',
          label: 'Copy',
          icon: <CopyIcon size={16} color={c.text300} />,
          danger: false,
          run: () => {
            onCopy(msg.text as string);
            onClose();
          },
        }
      : null,
    hasDelete
      ? {
          key: 'delete',
          label: 'Delete',
          icon: <Trash2 size={16} color={c.rose400} />,
          danger: true,
          run: () => setDeleting(true),
        }
      : null,
  ].filter((x): x is NonNullable<typeof x> => Boolean(x));

  return (
    <Modal visible transparent statusBarTranslucent navigationBarTranslucent animationType="none" onRequestClose={onClose}>
      {deleting ? (
        <DeleteChoices msg={msg} c={c} onDeleteForMe={onDeleteForMe} onDeleteForEveryone={onDeleteForEveryone} onClose={onClose} />
      ) : (
        <Pressable style={styles.menuBackdrop} onPress={() => canClose() && onClose()}>
          {!msg.deleted && onReact && !moreEmoji && (
            <Pressable style={[styles.quickBar, { left: barLeft, top: barTop, width: BW, backgroundColor: c.bg900, borderColor: c.border700 }]} onPress={() => {}}>
              {QUICK_REACTIONS.map((emoji) => (
                <Pressable
                  key={emoji}
                  accessibilityRole="button"
                  accessibilityLabel={`React ${emoji}`}
                  onPress={() => pick(emoji)}
                  style={({ pressed }) => [styles.quickBtn, msg.reactions?.me === emoji && selectedStyle, pressed && styles.scale90]}
                >
                  <Text style={styles.emoji24}>{emoji}</Text>
                </Pressable>
              ))}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="More emojis"
                onPress={onMoreEmoji}
                style={({ pressed }) => [styles.moreBtn, { backgroundColor: c.bg800 }, pressed && styles.scale90]}
              >
                <Plus size={20} color={c.text200} />
              </Pressable>
            </Pressable>
          )}

          {!msg.deleted && onReact && moreEmoji && (
            <Pressable style={[styles.grid, { left: barLeft, top: gridTop, width: BW, backgroundColor: c.bg900, borderColor: c.border700 }]} onPress={() => {}}>
              <ScrollView style={styles.gridScroll} showsVerticalScrollIndicator={false} overScrollMode="never">
                <View style={styles.gridInner}>
                  {ALL_EMOJIS.map((emoji) => (
                    <Pressable
                      key={emoji}
                      onPress={() => pick(emoji)}
                      style={({ pressed }) => [styles.gridCell, { width: cell }, msg.reactions?.me === emoji && selectedStyle, pressed && styles.scale90]}
                    >
                      <Text style={styles.emoji24}>{emoji}</Text>
                    </Pressable>
                  ))}
                </View>
              </ScrollView>
            </Pressable>
          )}

          {!moreEmoji && (
            <Pressable style={[styles.actionMenu, { left: menuLeft, top: menuTop, width: MW, backgroundColor: c.bg900, borderColor: c.border700 }]} onPress={() => {}}>
              {actions.map((item, i) => (
                <Pressable
                  key={item.key}
                  onPress={item.run}
                  style={({ pressed }) => [styles.actionRow, i > 0 && { borderTopWidth: 1, borderTopColor: c.border800 }, pressed && { backgroundColor: c.bg800 }]}
                >
                  {item.icon}
                  <Text style={[styles.actionLabel, { color: item.danger ? c.rose400 : c.text100 }]}>{item.label}</Text>
                </Pressable>
              ))}
            </Pressable>
          )}
        </Pressable>
      )}
    </Modal>
  );
}

// ---------- delete choices (shown inside the long-press Modal) ----------

interface DeleteChoicesProps {
  msg: ChatMessage;
  c: ChatColors;
  onDeleteForMe?: (id: string) => void;
  onDeleteForEveryone?: (id: string) => void;
  onClose: () => void;
}

function DeleteChoices({ msg, c, onDeleteForMe, onDeleteForEveryone, onClose }: DeleteChoicesProps) {
  return (
    <Pressable style={styles.deleteBackdrop} onPress={onClose}>
      <Pressable style={[styles.deleteCard, { backgroundColor: c.bg900, borderColor: c.border700 }]} onPress={() => {}}>
        <Text style={[styles.deleteTitle, { color: c.textWhite }]}>Delete message?</Text>
        <View style={styles.deleteButtons}>
          {msg.sender === 'me' && !msg.deleted && onDeleteForEveryone && (
            <Pressable
              onPress={() => {
                onDeleteForEveryone(msg.id);
                onClose();
              }}
              style={({ pressed }) => [styles.deleteBtn, { backgroundColor: pressed ? c.rose500 : c.rose600 }]}
            >
              <Text style={[styles.deleteBtnText, styles.semibold, { color: tw.white }]}>Delete for everyone</Text>
            </Pressable>
          )}
          {onDeleteForMe && (
            <Pressable
              onPress={() => {
                onDeleteForMe(msg.id);
                onClose();
              }}
              style={({ pressed }) => [styles.deleteBtn, { backgroundColor: pressed ? c.bg700 : c.bg800 }]}
            >
              <Text style={[styles.deleteBtnText, styles.medium, { color: c.text100 }]}>Delete for me</Text>
            </Pressable>
          )}
          <Pressable onPress={onClose} style={({ pressed }) => [styles.deleteBtn, pressed && { backgroundColor: c.bg800 }]}>
            <Text style={[styles.deleteBtnText, styles.medium, { color: c.text400 }]}>Cancel</Text>
          </Pressable>
        </View>
      </Pressable>
    </Pressable>
  );
}

// ---------- who reacted with what ----------

interface ReactInfoPopupProps {
  msg: ChatMessage;
  rect: Rect;
  c: ChatColors;
  partnerName: string;
  onReact?: (msgId: string, emoji: string) => void;
  onClose: () => void;
}

export function ReactInfoPopup({ msg, rect, c, partnerName, onReact, onClose }: ReactInfoPopupProps) {
  const { width: vw, height: vh } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const mine = msg.reactions?.me;
  const theirs = msg.reactions?.peer;
  if (!mine && !theirs) return null;
  const minX = 8;
  const maxX = vw - 8;
  const W = Math.min(190, Math.max(160, maxX - minX));
  const H = (mine ? 40 : 0) + (theirs ? 40 : 0) + 8;
  const left = Math.max(minX, Math.min(rect.left, maxX - W));
  const top = rect.bottom + 6 + H > vh - Math.max(8, insets.bottom + 4) ? rect.top - H - 6 : rect.bottom + 6;
  return (
    <Modal visible transparent statusBarTranslucent navigationBarTranslucent animationType="none" onRequestClose={onClose}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onClose}>
        <Pressable style={[styles.reactCard, { left, top, width: W, backgroundColor: c.bg900, borderColor: c.border700 }]} onPress={() => {}}>
          {mine && (
            <Pressable
              accessibilityLabel="Tap to remove your reaction"
              onPress={() => {
                onReact?.(msg.id, mine); // tapping your own reaction removes it
                onClose();
              }}
              style={({ pressed }) => [styles.reactRow, pressed && { backgroundColor: c.bg800 }]}
            >
              <Text style={[styles.reactName, { color: c.text100 }]}>You</Text>
              <View style={styles.reactRight}>
                <Text style={[styles.reactHint, { color: c.text500 }]}>tap to remove</Text>
                <Text style={styles.emoji20}>{mine}</Text>
              </View>
            </Pressable>
          )}
          {theirs && (
            <View style={styles.reactRow}>
              <Text numberOfLines={1} style={[styles.reactName, styles.shrink, { color: c.text100 }]}>
                {partnerName}
              </Text>
              <Text style={styles.emoji20}>{theirs}</Text>
            </View>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

// ---------- fullscreen photo viewer — unlimited replay while the chat is open ----------

export function PhotoViewer({ msg, c, onSaveMedia, onClose }: { msg: ChatMessage; c: ChatColors; onSaveMedia?: (m: ChatMessage) => void; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const { height: vh } = useWindowDimensions();
  return (
    <Modal visible statusBarTranslucent navigationBarTranslucent animationType="none" onRequestClose={onClose}>
      <Pressable style={styles.viewer} onPress={onClose}>
        <View style={[styles.viewerTop, { paddingTop: Math.max(12, insets.top) }]}>
          <SaveButton msg={msg} dark onSaveMedia={onSaveMedia} />
          <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={styles.viewerClose}>
            <X size={24} color={tw.white} />
          </Pressable>
        </View>
        <View style={[styles.viewerBody, { maxHeight: vh * 0.8 }]}>
          <Image source={{ uri: msg.imageUrl }} contentFit="contain" style={styles.viewerImage} />
        </View>
        <Text style={[styles.viewerFooter, { color: c.theme === 'light' ? '#E7E5E4' : c.text400, paddingBottom: Math.max(24, insets.bottom + 8) }]}>This photo is deleted when the chat is closed</Text>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  menuBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  quickBar: { position: 'absolute', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderRadius: 9999, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 6, elevation: 24 },
  quickBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  moreBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  emoji24: { fontSize: 24, lineHeight: 32 },
  emoji20: { fontSize: 20, lineHeight: 28 },
  grid: { position: 'absolute', borderRadius: 24, borderWidth: 1, padding: 8, elevation: 24 },
  gridScroll: { maxHeight: 272 },
  gridInner: { flexDirection: 'row', flexWrap: 'wrap', gap: 2 },
  gridCell: { height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  actionMenu: { position: 'absolute', borderRadius: 16, borderWidth: 1, overflow: 'hidden', elevation: 24 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12 },
  actionLabel: { fontSize: 14, lineHeight: 20 },
  deleteBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  deleteCard: { width: '100%', maxWidth: 320, borderRadius: 24, borderWidth: 1, padding: 16, elevation: 24 },
  deleteTitle: { paddingHorizontal: 4, fontSize: 16, lineHeight: 24, fontWeight: '600' },
  deleteButtons: { marginTop: 12, gap: 8 },
  deleteBtn: { width: '100%', paddingVertical: 12, borderRadius: 16, alignItems: 'center' },
  deleteBtnText: { fontSize: 14, lineHeight: 20 },
  semibold: { fontWeight: '600' },
  medium: { fontWeight: '500' },
  reactCard: { position: 'absolute', borderRadius: 16, borderWidth: 1, paddingVertical: 4, elevation: 24 },
  reactRow: { width: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 14, height: 40, borderRadius: 12 },
  reactName: { fontSize: 14, lineHeight: 20 },
  shrink: { flexShrink: 1 },
  reactRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  reactHint: { fontSize: 10, lineHeight: 12 },
  viewer: { flex: 1, backgroundColor: tw.black, justifyContent: 'space-between', padding: 16 },
  viewerTop: { width: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  viewerClose: { padding: 10, borderRadius: 9999, backgroundColor: 'rgba(255,255,255,0.2)' },
  viewerBody: { flex: 1, width: '100%', alignItems: 'center', justifyContent: 'center' },
  viewerImage: { width: '100%', height: '100%', borderRadius: 16 },
  viewerFooter: { fontSize: 11, lineHeight: 14, textAlign: 'center' },
  scale90: { transform: [{ scale: 0.9 }] },
});
