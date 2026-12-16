// Tailwind's `animate-pulse`, `animate-ping` and `animate-bounce` keyframes, rebuilt with Reanimated so the
// hidden app's call / pairing screens move exactly like the web app.
import React, { useEffect } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

type Props = { style?: StyleProp<ViewStyle>; children?: React.ReactNode };

/** `animate-pulse`: opacity 1 → 0.5 → 1 over 2 s, cubic-bezier(0.4, 0, 0.6, 1), forever. */
export function Pulse({ style, children }: Props) {
  const opacity = useSharedValue(1);
  useEffect(() => {
    const easing = Easing.bezier(0.4, 0, 0.6, 1);
    opacity.value = withRepeat(
      withSequence(withTiming(0.5, { duration: 1000, easing }), withTiming(1, { duration: 1000, easing })),
      -1,
      false
    );
  }, [opacity]);
  const animated = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return <Animated.View style={[style, animated]}>{children}</Animated.View>;
}

/** `animate-ping`: scale 1 → 2 while fading out during the first 75 % of each second, cubic-bezier(0, 0, 0.2, 1). */
export function Ping({ style, children }: Props) {
  const progress = useSharedValue(0);
  useEffect(() => {
    progress.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 750, easing: Easing.bezier(0, 0, 0.2, 1) }),
        withDelay(250, withTiming(0, { duration: 1 }))
      ),
      -1,
      false
    );
  }, [progress]);
  const animated = useAnimatedStyle(() => ({
    opacity: 1 - progress.value,
    transform: [{ scale: 1 + progress.value }],
  }));
  return <Animated.View style={[style, animated]}>{children}</Animated.View>;
}

/**
 * `animate-bounce`: translateY(-25 %) ↔ 0 every second (cubic-bezier(0.8, 0, 1, 1) up, cubic-bezier(0, 0, 0.2, 1) down).
 * `height` is the element height the 25 % is taken from.
 */
export function Bounce({ style, children, height }: Props & { height: number }) {
  const y = useSharedValue(-height * 0.25);
  useEffect(() => {
    y.value = -height * 0.25;
    y.value = withRepeat(
      withSequence(
        withTiming(0, { duration: 500, easing: Easing.bezier(0.8, 0, 1, 1) }),
        withTiming(-height * 0.25, { duration: 500, easing: Easing.bezier(0, 0, 0.2, 1) })
      ),
      -1,
      false
    );
  }, [y, height]);
  const animated = useAnimatedStyle(() => ({ transform: [{ translateY: y.value }] }));
  return <Animated.View style={[style, animated]}>{children}</Animated.View>;
}
