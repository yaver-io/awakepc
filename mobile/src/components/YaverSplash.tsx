import React, { useEffect, useRef, useState } from "react";
import * as Haptics from "expo-haptics";
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from "react-native";
import { leaveDelay, OPENING } from "../lib/openingPlan";
import { AwakeMark, CREAM, MARK_PER_ICON, RUST } from "./AwakeMark";

const MARK = 200 * MARK_PER_ICON; // the system launch screen shows the icon 200 wide (app.json)
const value = (start: number) => new Animated.Value(start);

/**
 * The opening: sunrise on the PC screen. It starts on exactly the picture of the system launch
 * screen, the sun sets and comes up again with its rays and two waves of light, the name appears, and we fly through
 * the screen into the app. Leaves when the app is ready, never later than OPENING.limit.
 */
export default function YaverSplash({ ready, onDone }: { ready: boolean; onDone?: () => void }) {
  const done = useRef(onDone);
  done.current = onDone;
  const started = useRef(Date.now()).current;
  const [still, setStill] = useState<boolean | null>(null);
  const leaving = useRef(false);
  const m = useRef({
    sun: value(1), rays: [value(1), value(1), value(1)], mark: value(1),
    waves: [value(0), value(0)], name: value(0), leave: value(0),
  }).current;

  useEffect(() => {
    let here = true;
    AccessibilityInfo.isReduceMotionEnabled().then((on) => { if (here) setStill(on); }, () => { if (here) setStill(false); });
    return () => { here = false; };
  }, []);

  useEffect(() => {
    if (still === null) return;
    if (still) { m.name.setValue(1); return; }
    const to = (v: Animated.Value, toValue: number, duration: number, easing = Easing.out(Easing.cubic)) =>
      Animated.timing(v, { toValue, duration, easing, useNativeDriver: true });
    const show = Animated.sequence([
      Animated.parallel([to(m.sun, 0, OPENING.set, Easing.in(Easing.quad)), ...m.rays.map((ray) => to(ray, 0, OPENING.set * 0.7)), to(m.mark, 0.84, OPENING.set)]),
      Animated.parallel([
        to(m.sun, 1, OPENING.rise, Easing.out(Easing.back(1.4))),
        Animated.spring(m.mark, { toValue: 1, friction: 4, tension: 110, useNativeDriver: true }),
        Animated.sequence([Animated.delay(OPENING.rise * 0.45), Animated.parallel([
          ...m.rays.map((ray, i) => Animated.sequence([Animated.delay(i * OPENING.rayStep), to(ray, 1, OPENING.rays, Easing.out(Easing.back(2.2)))])),
          ...m.waves.map((wave, i) => Animated.sequence([Animated.delay(i * 110), to(wave, 1, OPENING.wave)])),
          to(m.name, 1, OPENING.name),
        ])]),
      ]),
    ]);
    show.start();
    // One thump with the burst of light. Phones without it stay silent.
    const thump = setTimeout(() => { void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {}); }, OPENING.set + OPENING.rise * 0.45);
    return () => { clearTimeout(thump); show.stop(); };
  }, [m, still]);

  useEffect(() => {
    if (still === null) return;
    const leave = () => {
      if (leaving.current) return;
      leaving.current = true;
      Animated.timing(m.leave, {
        toValue: 1, duration: still ? OPENING.stillLeave : OPENING.leave, easing: Easing.in(Easing.cubic), useNativeDriver: true,
      }).start(() => done.current?.());
    };
    const wait = leaveDelay(Date.now() - started, ready, still);
    const timer = setTimeout(leave, wait ?? Math.max(0, OPENING.limit - (Date.now() - started)));
    return () => clearTimeout(timer);
  }, [m, ready, started, still]);

  const grow = m.leave.interpolate({ inputRange: [0, 1], outputRange: [1, still ? 1 : 7] });
  const ground = m.leave.interpolate({ inputRange: [0, 0.35, 1], outputRange: [1, 1, 0] });
  const front = m.leave.interpolate({ inputRange: [0, 0.45, 1], outputRange: [1, 1, 0] });
  const nameOut = m.leave.interpolate({ inputRange: [0, 0.3], outputRange: [1, 0], extrapolate: "clamp" });
  return (
    <View style={[StyleSheet.absoluteFill, styles.over]} accessibilityRole="image" accessibilityLabel="AwakePC">
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: RUST, opacity: ground }]} />
      {m.waves.map((wave, i) => (
        <View key={i} style={[StyleSheet.absoluteFill, styles.middle]}>
          <Animated.View style={[styles.wave, {
            opacity: Animated.multiply(nameOut, wave.interpolate({ inputRange: [0, 0.05, 1], outputRange: [0, 0.3, 0] })),
            transform: [{ scale: wave.interpolate({ inputRange: [0, 1], outputRange: [0.4, 5] }) }],
          }]} />
        </View>
      ))}
      <View style={[StyleSheet.absoluteFill, styles.middle]}>
        <Animated.View style={{ opacity: front, transform: [{ scale: Animated.multiply(m.mark, grow) }] }}>
          <AwakeMark size={MARK} sun={m.sun} rays={m.rays} />
        </Animated.View>
      </View>
      <View style={[StyleSheet.absoluteFill, styles.middle]}>
        <Animated.Text allowFontScaling={false} style={[styles.name, {
          opacity: Animated.multiply(m.name, nameOut),
          transform: [{ translateY: m.name.interpolate({ inputRange: [0, 1], outputRange: [MARK * 0.5 + 44, MARK * 0.5 + 30] }) }],
        }]}>AwakePC</Animated.Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  over: { zIndex: 1000, overflow: "hidden" },
  middle: { alignItems: "center", justifyContent: "center" },
  wave: { width: MARK * 1.3, height: MARK * 1.3, borderRadius: MARK, backgroundColor: CREAM },
  name: { position: "absolute", color: CREAM, fontSize: 34, fontWeight: "700", letterSpacing: -0.8 },
});
