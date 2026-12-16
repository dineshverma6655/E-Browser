// One video tile of a call (the partner full-screen, or the self picture-in-picture). Port of the web VideoPlayer:
// the <video> element becomes an RTCView; remote audio is played by WebRTC itself (no RemoteAudio element needed).
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { RTCView } from 'react-native-webrtc';
import { LinearGradient } from 'expo-linear-gradient';
import { MicOff, User, VideoOff } from 'lucide-react-native';
import type { VideoPlayerProps } from './contracts';
import { alpha, chatColors, radius, tw } from '../lib/theme';

// The video tiles only ever appear on the call screen, which is always dark.
const c = chatColors.dark;

export function VideoPlayer({
  stream,
  isMuted = false,
  isVideoDisabled = false,
  isMirrored = false,
  userName = 'User',
  isSelf = false,
  compact = false,
  fit = 'cover',
  style,
}: VideoPlayerProps) {
  const hasVideo = Boolean(stream && stream.getVideoTracks().some((t) => t.enabled && t.readyState === 'live'));
  const showVideoPlaceholder = isVideoDisabled || !hasVideo;

  return (
    // Note: on Android an RTCView is a SurfaceView, which `overflow: 'hidden'` + `borderRadius` of a parent cannot clip, so the
    // self picture-in-picture (rounded 16 px on the web) shows square video corners. There is no clean fix with RTCView.
    <View style={[styles.root, style]}>
      {/* Video stream (unmounted instead of opacity 0: a hidden native surface would still cover the placeholder) */}
      {stream && !showVideoPlaceholder && (
        <RTCView
          streamURL={stream.toURL()}
          objectFit={fit}
          mirror={isMirrored}
          zOrder={isSelf ? 1 : 0}
          style={StyleSheet.absoluteFill}
        />
      )}

      {/* Video disabled / camera off fallback */}
      {showVideoPlaceholder && (
        <LinearGradient
          // web `from-slate-900 via-slate-950 to-indigo-950` (bg-gradient-to-br) is not re-mapped by chat-theme.css
          colors={[tw.slate900, tw.slate950, tw.indigo950]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={styles.placeholder}
        >
          <View style={[styles.avatar, compact ? styles.avatarCompact : styles.avatarLarge]}>
            <User size={compact ? 24 : 40} color={c.text400} />
            {isMuted && (
              <View style={styles.avatarMic}>
                <MicOff size={12} color={tw.white} />
              </View>
            )}
          </View>
          {!compact && (
            <>
              <Text style={styles.placeholderName}>{isSelf ? 'Your camera is off' : userName}</Text>
              <View style={styles.cameraOffRow}>
                <VideoOff size={12} color={c.text500} />
                <Text style={styles.cameraOffText}>Camera off</Text>
              </View>
            </>
          )}
        </LinearGradient>
      )}

      {/* Overlay status chips */}
      {compact ? (
        isSelf && (
          <View style={styles.youCompact} pointerEvents="none">
            <Text style={styles.youCompactText}>YOU</Text>
          </View>
        )
      ) : (
        <View style={styles.chips} pointerEvents="none">
          <View style={styles.namePill}>
            <Text style={styles.nameText}>{userName}</Text>
            {isSelf && (
              <View style={styles.youPill}>
                <Text style={styles.youPillText}>YOU</Text>
              </View>
            )}
          </View>
          {isMuted && (
            <View style={styles.micChip}>
              <MicOff size={14} color={tw.white} />
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: c.bg900,
    alignItems: 'center',
    justifyContent: 'center',
  },
  placeholder: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
  },
  avatar: {
    position: 'relative',
    borderRadius: radius.full,
    backgroundColor: alpha(tw.slate800, 0.8), // web `bg-slate-800/80` stays Tailwind slate (not re-mapped)
    borderWidth: 1,
    borderColor: alpha(c.border700, 0.6),
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 8,
    shadowColor: tw.black,
    shadowOpacity: 0.3,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 8 },
  },
  avatarCompact: { width: 48, height: 48 },
  avatarLarge: { width: 80, height: 80, marginBottom: 12 },
  avatarMic: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    padding: 4,
    backgroundColor: tw.rose500,
    borderRadius: radius.full,
    elevation: 3,
  },
  placeholderName: { fontWeight: '500', color: c.text200, fontSize: 14, letterSpacing: 0.35 },
  cameraOffRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  cameraOffText: { fontSize: 12, color: c.text500 },
  youCompact: {
    position: 'absolute',
    bottom: 6,
    left: 6,
    backgroundColor: alpha(tw.indigo500, 0.9),
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.full,
  },
  youCompactText: { fontSize: 9, fontWeight: '700', color: tw.white },
  chips: { position: 'absolute', bottom: 12, left: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
  namePill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.full,
    backgroundColor: 'rgba(0,0,0,0.6)',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    elevation: 3,
  },
  nameText: { color: tw.white, fontSize: 12, fontWeight: '500' },
  youPill: {
    backgroundColor: alpha(tw.indigo500, 0.8),
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.full,
  },
  youPillText: { fontSize: 10, color: tw.white, fontWeight: '700' },
  micChip: { padding: 4, borderRadius: radius.full, backgroundColor: alpha(tw.rose500, 0.9), elevation: 3 },
});
