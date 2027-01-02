import React from "react";
import { Animated, StyleSheet, View } from "react-native";

// The AwakePC mark drawn with plain views: a PC screen with the sun coming up. The numbers
// are the 100 x 100 field of brand/make_icons.py. No image file is involved on purpose: this
// is the first thing people see, and a wrong image lookup once put a blue arrow here.
export const RUST = "#b8431a";
export const CREAM = "#f6f2ea";
/** The app icon shows the mark 76 units high on half of the tile. */
export const MARK_PER_ICON = 0.5 / 0.76;

type Motion = Animated.Value | Animated.AnimatedInterpolation<number> | number;
const RAYS = [
  { x: 32, y: 35, turn: "-45deg", long: 7.07 },
  { x: 50, y: 27.5, turn: "0deg", long: 7 },
  { x: 68, y: 35, turn: "45deg", long: 7.07 },
];
const RAY = 4.5;

/** sun: 0 = below the edge, 1 = up. rays: one value per ray, 0 = hidden, 1 = out. */
export function AwakeMark({ size, sun = 1, rays = [1, 1, 1], color = CREAM, ground = RUST }: {
  size: number; sun?: Motion; rays?: Motion[]; color?: string; ground?: string;
}) {
  const u = size / 100;
  const drop = typeof sun === "number" ? (1 - sun) * 20 * u : sun.interpolate({ inputRange: [0, 1], outputRange: [20 * u, 0] });
  return (
    <View style={{ width: size, height: size }}>
      <View style={[styles.part, { left: 8 * u, top: 12 * u, width: 84 * u, height: 60 * u, borderRadius: 11 * u, backgroundColor: color }]} />
      <View style={[styles.part, { left: 31 * u, top: 80 * u, width: 38 * u, height: 8 * u, borderRadius: 4 * u, backgroundColor: color }]} />
      {/* The window ends at the horizon, so the sun comes up from behind it. */}
      <View style={[styles.part, styles.window, { left: 8 * u, top: 12 * u, width: 84 * u, height: 46 * u }]}>
        <Animated.View style={[styles.part, { left: 25 * u, top: 29 * u, width: 34 * u, height: 34 * u, borderRadius: 17 * u, backgroundColor: ground, transform: [{ translateY: drop }] }]} />
      </View>
      {RAYS.map((ray, i) => (
        <Animated.View
          key={ray.turn}
          style={[styles.part, {
            left: (ray.x - RAY / 2) * u, top: (ray.y - (ray.long + RAY) / 2) * u, width: RAY * u, height: (ray.long + RAY) * u,
            borderRadius: (RAY / 2) * u, backgroundColor: ground, opacity: rays[i],
            transform: [{ rotate: ray.turn }, { scale: rays[i] }],
          }]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  part: { position: "absolute" },
  window: { overflow: "hidden" },
});
