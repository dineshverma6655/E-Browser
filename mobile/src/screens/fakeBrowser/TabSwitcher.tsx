// Tab switcher overlay (port of FakeBrowser.tsx:1222-1272): full-screen, 2-column grid of tab cards, New tab / Private.
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { EyeOff, Globe, Plus, Search, X } from 'lucide-react-native';
import { tw } from '../../lib/theme';
import type { Tab } from './model';
import { Press, shadowSm } from './ui';

interface Props {
  dark: boolean;
  tabs: Tab[];
  activeId: string;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
  onDone: () => void;
  onAdd: (priv: boolean) => void;
}

export function TabSwitcher({ dark, tabs, activeId, onSelect, onCloseTab, onDone, onAdd }: Props) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const cardW = Math.floor((width - 32 - 12) / 2);
  const text = dark ? tw.white : tw.slate900;

  return (
    <View style={[styles.root, { backgroundColor: dark ? '#161616' : tw.slate100 }]}>
      <View style={[styles.header, { paddingTop: Math.max(12, insets.top) }]}>
        <Text style={[styles.title, { color: text }]}>
          {tabs.length} {tabs.length === 1 ? 'tab' : 'tabs'}
        </Text>
        <Pressable onPress={onDone} style={styles.done}>
          <Text style={styles.doneText}>Done</Text>
        </Pressable>
      </View>

      <ScrollView style={styles.flex} contentContainerStyle={styles.grid} bounces={false} overScrollMode="never" showsVerticalScrollIndicator={false}>
        {tabs.map((t) => {
          const q = t.stack[t.idx];
          const active = t.id === activeId;
          return (
            <Pressable
              key={t.id}
              onPress={() => onSelect(t.id)}
             
              style={[
                styles.card,
                shadowSm,
                { width: cardW, backgroundColor: t.priv ? '#2a2146' : dark ? '#2b2b2b' : tw.white },
              ]}
            >
              {/* Tailwind `ring-2`: drawn outside the 144 px box, so the content area is the same for every card */}
              {active && <View pointerEvents="none" style={styles.ring} />}
              <View style={styles.cardHead}>
                <View style={styles.cardTitleRow}>
                  {t.priv && <EyeOff size={12} color={text} />}
                  <Text numberOfLines={1} style={[styles.cardTitle, { color: text }]}>
                    {q || (t.priv ? 'Private tab' : 'New tab')}
                  </Text>
                </View>
                <Pressable onPress={() => onCloseTab(t.id)} accessibilityLabel="Close tab" style={styles.close} hitSlop={6}>
                  <X size={14} color={text} />
                </Pressable>
              </View>
              <View style={[styles.preview, { backgroundColor: dark ? 'rgba(255,255,255,0.05)' : tw.slate100 }]}>
                {q ? <Search size={28} color={text} style={styles.faint} /> : <Globe size={28} color={text} style={styles.faint} />}
              </View>
            </Pressable>
          );
        })}
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: Math.max(14, insets.bottom) }]}>
        <Press scale={0.98} onPress={() => onAdd(false)} style={[styles.footBtn, { backgroundColor: tw.sky600 }]}>
          <Plus size={20} color={tw.white} />
          <Text style={[styles.footText, { color: tw.white }]}>New tab</Text>
        </Press>
        <Press scale={0.98} onPress={() => onAdd(true)} style={[styles.footBtn, { backgroundColor: dark ? 'rgba(255,255,255,0.1)' : tw.slate800 }]}>
          <EyeOff size={20} color={tw.white} />
          <Text style={[styles.footText, { color: tw.white }]}>Private</Text>
        </Press>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 40, flexDirection: 'column' },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 12 },
  title: { fontSize: 16, lineHeight: 24, fontWeight: '600' },
  done: { paddingHorizontal: 8, paddingVertical: 4 },
  doneText: { fontSize: 14, lineHeight: 20, fontWeight: '600', color: tw.sky500 },
  grid: { paddingHorizontal: 16, paddingTop: 2, paddingBottom: 16, flexDirection: 'row', flexWrap: 'wrap', gap: 12, alignContent: 'flex-start' },
  card: { borderRadius: 16, padding: 12, height: 144 },
  ring: { position: 'absolute', top: -2, left: -2, right: -2, bottom: -2, borderRadius: 18, borderWidth: 2, borderColor: tw.sky400 },
  cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  cardTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 4, flex: 1, paddingRight: 8 },
  cardTitle: { fontSize: 12, lineHeight: 16, fontWeight: '500', flexShrink: 1 },
  close: { width: 24, height: 24, borderRadius: 9999, backgroundColor: 'rgba(0,0,0,0.1)', alignItems: 'center', justifyContent: 'center' },
  preview: { height: 80, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  faint: { opacity: 0.3 },
  footer: { paddingHorizontal: 16, flexDirection: 'row', gap: 12 },
  footBtn: { flex: 1, height: 48, borderRadius: 9999, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  footText: { fontSize: 14, lineHeight: 20, fontWeight: '600' },
});
