// Small UI pieces of the fake browser: Sheet, Switch, MenuItem (ports of FakeBrowser.tsx:177-213) plus the RN stand-ins
// for CSS features (active:scale, animate-pulse, <img onError>, <input type=checkbox>).
import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import Animated, { Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image } from 'expo-image';
import { Check, Loader2 } from 'lucide-react-native';
import { tw } from '../../lib/theme';
import { favicon } from './model';

/* ───────────────────────── Press: Pressable with active:scale / active:bg ───────────────────────── */

type PressProps = Omit<PressableProps, 'style' | 'children'> & {
  /** `active:scale-*`; null = no scaling */
  scale?: number | null;
  style?: StyleProp<ViewStyle>;
  /** `active:bg-*` */
  pressedStyle?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
};

export function Press({ scale = 0.95, style, pressedStyle, children, disabled, ...rest }: PressProps) {
  return (
    <Pressable
     
      disabled={disabled}
      {...rest}
      style={({ pressed }) => [style, pressed && !disabled && scale != null && { transform: [{ scale }] }, pressed && !disabled && pressedStyle]}
    >
      {children}
    </Pressable>
  );
}

/* ───────────────────────── Pulse: Tailwind animate-pulse ───────────────────────── */

export function Pulse({ style, children }: { style?: StyleProp<ViewStyle>; children?: React.ReactNode }) {
  const o = useSharedValue(1);
  useEffect(() => {
    o.value = withRepeat(withTiming(0.5, { duration: 1000, easing: Easing.bezier(0.4, 0, 0.6, 1) }), -1, true);
  }, [o]);
  const a = useAnimatedStyle(() => ({ opacity: o.value }));
  return <Animated.View style={[style, a]}>{children}</Animated.View>;
}

/* ───────────────────────── Spinner: lucide Loader2 + Tailwind animate-spin (1 s linear) ───────────────────────── */

export function Spinner({ size, color }: { size: number; color: string }) {
  const r = useSharedValue(0);
  useEffect(() => {
    r.value = withRepeat(withTiming(360, { duration: 1000, easing: Easing.linear }), -1, false);
  }, [r]);
  const a = useAnimatedStyle(() => ({ transform: [{ rotate: `${r.value}deg` }] }));
  return (
    <Animated.View style={a}>
      <Loader2 size={size} color={color} />
    </Animated.View>
  );
}

/* ───────────────────────── Favicon: <img onError → hidden> ───────────────────────── */

export function Favicon({ domain, size = 16 }: { domain: string; size?: number }) {
  const [hidden, setHidden] = useState(false);
  return (
    <Image
      source={{ uri: favicon(domain) }}
      contentFit="cover"
      onError={() => setHidden(true)}
      style={{ width: size, height: size, borderRadius: 4, opacity: hidden ? 0 : 1 }}
    />
  );
}

/* ───────────────────────── Sheet (FakeBrowser.tsx:177-190) ───────────────────────── */

export function Sheet({ title, dark = true, onClose, children }: { title?: string; dark?: boolean; onClose: () => void; children: React.ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={styles.sheetOverlay}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" />
      <View style={[styles.sheetPanel, { backgroundColor: dark ? '#2b2b2b' : tw.white }]}>
        <ScrollView
          bounces={false}
          overScrollMode="never"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: Math.max(16, insets.bottom) }}
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.handle, { backgroundColor: dark ? 'rgba(255,255,255,0.3)' : tw.slate300 }]} />
          {title ? <Text style={[styles.sheetTitle, { color: dark ? tw.white : tw.slate900 }]}>{title}</Text> : null}
          {children}
        </ScrollView>
      </View>
    </View>
  );
}

/* ───────────────────────── Switch (FakeBrowser.tsx:192-202) ───────────────────────── */

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: on }}
      accessibilityLabel={label}
      onPress={() => onChange(!on)}
     
      style={[styles.switch, { backgroundColor: on ? tw.sky500 : 'rgba(100,116,139,0.6)' }]}
    >
      <View style={[styles.knob, { left: on ? 22 : 2 }]} />
    </Pressable>
  );
}

/* ───────────────────────── MenuItem (FakeBrowser.tsx:204-213) ───────────────────────── */

// The icon arrives already coloured (`menuIconColor(true)` for the sky-400 accented ones); the label stays white like on the web.
export function MenuItem({ icon, label, onPress, disabled }: { icon: React.ReactNode; label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Press
      scale={null}
      onPress={disabled ? undefined : onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      style={[styles.menuItem, disabled && { opacity: 0.4 }]}
      pressedStyle={{ backgroundColor: 'rgba(255,255,255,0.1)' }}
    >
      <View style={styles.menuIcon}>{icon}</View>
      <Text style={styles.menuLabel}>{label}</Text>
    </Press>
  );
}

/** Icon colour of a MenuItem: `text-sky-400` when accented, else the sheet's white text. */
export const menuIconColor = (accent?: boolean) => (accent ? tw.sky400 : tw.white);

/* ───────────────────────── Checkbox (<input type=checkbox accent-sky-500>) ───────────────────────── */

export function Checkbox({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      accessibilityLabel={label}
      onPress={() => onChange(!checked)}
     
      style={[styles.checkbox, checked ? { backgroundColor: tw.sky500, borderColor: tw.sky500 } : { borderColor: tw.slate400 }]}
    >
      {checked && <Check size={14} color={tw.white} strokeWidth={3} />}
    </Pressable>
  );
}

/* ───────────────────────── Empty state used by several sheets ───────────────────────── */

export function SheetEmpty({ icon, text, py = 40, px = 12 }: { icon: React.ReactNode; text: string; py?: number; px?: number }) {
  return (
    <View style={{ paddingVertical: py, paddingHorizontal: px, alignItems: 'center' }}>
      <View style={{ opacity: 0.4, marginBottom: py >= 48 ? 12 : 8 }}>{icon}</View>
      <Text style={styles.emptyText}>{text}</Text>
    </View>
  );
}

/* ───────────────────────── shadows (Tailwind shadow / shadow-sm / shadow-xl) ───────────────────────── */

export const shadowSm: ViewStyle = { shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 2, shadowOffset: { width: 0, height: 1 }, elevation: 1 };
export const shadow: ViewStyle = { shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 2 };
export const shadowXl: ViewStyle = { shadowColor: '#000', shadowOpacity: 0.25, shadowRadius: 25, shadowOffset: { width: 0, height: 20 }, elevation: 12 };
/** Tailwind `drop-shadow` on text over the wallpaper */
export const textShadow = { textShadowColor: 'rgba(0,0,0,0.3)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 2 } as const;

const styles = StyleSheet.create({
  sheetOverlay: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 40, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.55)' },
  sheetPanel: { maxHeight: '88%', borderTopLeftRadius: 24, borderTopRightRadius: 24, overflow: 'hidden' },
  handle: { alignSelf: 'center', marginTop: 10, marginBottom: 4, width: 40, height: 4, borderRadius: 9999 },
  sheetTitle: { paddingHorizontal: 20, paddingTop: 8, paddingBottom: 12, fontSize: 18, lineHeight: 28, fontWeight: '600' },
  switch: { width: 48, height: 28, borderRadius: 9999, flexShrink: 0 },
  knob: { position: 'absolute', top: 2, width: 24, height: 24, borderRadius: 9999, backgroundColor: tw.white, ...shadow },
  menuItem: { flex: 1, alignItems: 'center', gap: 8, paddingVertical: 8, paddingHorizontal: 4, borderRadius: 12 },
  menuIcon: { height: 28, alignItems: 'center', justifyContent: 'center' },
  menuLabel: { fontSize: 12, lineHeight: 15, textAlign: 'center', color: tw.white },
  checkbox: { width: 20, height: 20, borderRadius: 4, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  emptyText: { textAlign: 'center', color: tw.slate400, fontSize: 14, lineHeight: 20 },
});
