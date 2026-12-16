// Small building blocks of the message list: spinner (CSS animate-spin), progress bar, Save pill.
import React, { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { Download, LoaderCircle } from 'lucide-react-native';
import type { ChatMessage } from '../../types';
import { tw } from '../../lib/theme';

/** Lucide `Loader2` with Tailwind `animate-spin` (1 s linear, infinite). */
export function Spinner({ size, color }: { size: number; color: string }) {
  const turn = useSharedValue(0);
  useEffect(() => {
    turn.value = withRepeat(withTiming(360, { duration: 1000, easing: Easing.linear }), -1, false);
  }, [turn]);
  const style = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }));
  return (
    <Animated.View style={[{ width: size, height: size }, style]}>
      <LoaderCircle size={size} color={color} />
    </Animated.View>
  );
}

/** `h-1 w-full rounded-full bg-white/15` track with an emerald-400 fill. */
export function ProgressBar({ value }: { value: number }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <View style={styles.track}>
      <View style={[styles.fill, { width: `${pct}%` }]} />
    </View>
  );
}

/** Save pill over a photo/video (dark = on the black viewer). */
export function SaveButton({ msg, dark = false, onSaveMedia, style }: { msg: ChatMessage; dark?: boolean; onSaveMedia?: (m: ChatMessage) => void; style?: StyleProp<ViewStyle> }) {
  if (!onSaveMedia) return null;
  return (
    <Pressable
      onPress={() => onSaveMedia(msg)}
      accessibilityRole="button"
      accessibilityLabel={msg.sender === 'peer' ? 'Save (your partner will be notified)' : 'Save'}
      style={({ pressed }) => [styles.save, { backgroundColor: dark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.55)' }, pressed && styles.pressed95, style]}
    >
      <Download size={12} color={tw.white} />
      <Text style={styles.saveText}>Save</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  track: { height: 4, width: '100%', borderRadius: 9999, backgroundColor: 'rgba(255,255,255,0.15)', overflow: 'hidden' },
  fill: { height: '100%', backgroundColor: tw.emerald400 },
  save: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 9999 },
  saveText: { fontSize: 11, lineHeight: 14, fontWeight: '500', color: tw.white },
  pressed95: { transform: [{ scale: 0.95 }] },
});
