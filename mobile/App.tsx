// To anyone looking at the screen this is an ordinary web browser. The chat sits behind a secret code that is typed
// into the address/search bar. SecretChat stays mounted (but hidden) while locked, so calls, messages and presence keep
// working in the background. (Port of the web app's src/app/page.tsx.)
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import { FakeBrowser } from './src/screens/FakeBrowser';
import { SecretChat } from './src/screens/SecretChat';
import { useChatTheme } from './src/lib/chatTheme';
import { CHAT_THEME_COLORS } from './src/lib/theme';
import { SECRET_CODE } from './src/lib/config';
import { askStartupPermissions } from './src/lib/permissions';

function Shell() {
  const [unlocked, setUnlocked] = useState(false);
  const [chatTheme] = useChatTheme();
  const unlockedRef = useRef(false);
  unlockedRef.current = unlocked;

  const unlock = useCallback(() => setUnlocked(true), []);
  const lock = useCallback(() => setUnlocked(false), []);

  // The system Back button closes the chat and returns to the browser screen (the web app used a history entry for this).
  // There is no "forward" on a phone, so the only way back in is the code.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (unlockedRef.current) {
        setUnlocked(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, []);

  // First start: ask for everything the app needs (camera, microphone, ...) right away, once, instead of in the middle of a call.
  // Short delay: the permission dialog needs the activity to be on screen.
  useEffect(() => {
    const t = setTimeout(() => {
      askStartupPermissions();
    }, 700);
    return () => clearTimeout(t);
  }, []);

  // The area behind the app matches whichever screen is showing (fake browser = white, chat = its theme).
  useEffect(() => {
    SystemUI.setBackgroundColorAsync(unlocked ? CHAT_THEME_COLORS[chatTheme] : '#ffffff').catch(() => {});
  }, [unlocked, chatTheme]);

  return (
    <View style={[styles.root, { backgroundColor: unlocked ? CHAT_THEME_COLORS[chatTheme] : '#ffffff' }]}>
      <StatusBar style={unlocked ? (chatTheme === 'dark' ? 'light' : 'dark') : 'auto'} />
      <View style={[styles.root, !unlocked && styles.hidden]} pointerEvents={unlocked ? 'auto' : 'none'}>
        <SecretChat active={unlocked} onLock={lock} />
      </View>
      {!unlocked && <FakeBrowser secretCode={SECRET_CODE} onSecret={unlock} />}
    </View>
  );
}

export default function App() {
  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <KeyboardProvider>
          <Shell />
        </KeyboardProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  hidden: { display: 'none' },
});
