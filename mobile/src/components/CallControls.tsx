// The dock of round buttons at the bottom of a call (port of the web CallControls).
import React from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Mic, MicOff, Video, VideoOff, PhoneOff, SwitchCamera, MessageSquare } from 'lucide-react-native';
import type { CallControlsProps } from './contracts';
import { alpha, chatColors, radius, tw } from '../lib/theme';

// The call screen is always dark.
const c = chatColors.dark;
const ROSE_900 = '#881337';

function RoundButton({
  onPress,
  label,
  active,
  style,
  pressedScale = 0.95,
  children,
}: {
  onPress: () => void;
  label: string;
  /** red (muted) state */
  active?: boolean;
  style?: StyleProp<ViewStyle>;
  pressedScale?: number;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.button,
        active ? styles.buttonActive : styles.buttonNormal,
        style,
        pressed && { transform: [{ scale: pressedScale }] },
      ]}
    >
      {children}
    </Pressable>
  );
}

export function CallControls({
  isAudioMuted,
  isVideoMuted,
  onToggleAudio,
  onToggleVideo,
  onSwitchCamera,
  onEndCall,
  onToggleChat,
  isChatOpen,
  unreadCount = 0,
}: CallControlsProps) {
  const insets = useSafeAreaInsets();
  return (
    <LinearGradient
      colors={['transparent', 'rgba(0,0,0,0.8)', tw.black]}
      style={[styles.dock, { paddingBottom: Math.max(16, insets.bottom) }]}
    >
      <View style={styles.row}>
        {/* Mic mute / unmute */}
        <RoundButton onPress={onToggleAudio} label={isAudioMuted ? 'Unmute Mic' : 'Mute Mic'} active={isAudioMuted}>
          {isAudioMuted ? <MicOff size={20} color={tw.white} /> : <Mic size={20} color={tw.white} />}
        </RoundButton>

        {/* Video camera toggle */}
        <RoundButton onPress={onToggleVideo} label={isVideoMuted ? 'Turn Camera On' : 'Turn Camera Off'} active={isVideoMuted}>
          {isVideoMuted ? <VideoOff size={20} color={tw.white} /> : <Video size={20} color={tw.white} />}
        </RoundButton>

        {/* Flip front / back camera */}
        <RoundButton onPress={onSwitchCamera} label="Flip Camera">
          <SwitchCamera size={20} color={tw.white} />
        </RoundButton>

        {/* Chat drawer toggle */}
        <RoundButton onPress={onToggleChat} label="Chat" style={isChatOpen ? styles.chatOpen : undefined}>
          <MessageSquare size={20} color={tw.white} />
          {unreadCount > 0 && !isChatOpen && (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{unreadCount > 9 ? '9+' : unreadCount}</Text>
            </View>
          )}
        </RoundButton>

        {/* End call */}
        <RoundButton onPress={onEndCall} label="End Call" style={styles.endCall} pressedScale={0.9}>
          <PhoneOff size={24} color={tw.white} />
        </RoundButton>
      </View>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  // web: `max-w-md w-full mx-auto` on the dock itself, so the gradient is capped too (448 px) on wide screens
  dock: { paddingHorizontal: 16, paddingTop: 12, width: '100%', maxWidth: 448, alignSelf: 'center' },
  row: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  button: {
    width: 48,
    height: 48,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 6,
    shadowColor: tw.black,
    shadowOpacity: 0.25,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 6 },
  },
  buttonNormal: {
    // web `bg-slate-800/80 border-slate-700/40` is not re-mapped by chat-theme.css, so these stay Tailwind slate
    backgroundColor: alpha(tw.slate800, 0.8),
    borderWidth: 1,
    borderColor: alpha(tw.slate700, 0.4),
  },
  buttonActive: { backgroundColor: alpha(tw.rose500, 0.9) },
  chatOpen: { backgroundColor: tw.indigo600, borderWidth: 0 },
  badge: {
    position: 'absolute',
    top: -4,
    right: -4,
    backgroundColor: tw.indigo500,
    height: 20,
    minWidth: 20,
    paddingHorizontal: 4,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: c.border950,
  },
  badgeText: { color: tw.white, fontSize: 11, fontWeight: '700' },
  endCall: {
    width: 56,
    height: 56,
    backgroundColor: tw.rose600,
    borderWidth: 0,
    elevation: 10,
    shadowColor: ROSE_900,
    shadowOpacity: 0.5,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 10 },
  },
});
