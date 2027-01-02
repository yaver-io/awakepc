import React from "react";
import { StyleSheet, View, type ViewStyle } from "react-native";
import { AwakeMark, MARK_PER_ICON, RUST } from "./AwakeMark";

/**
 * The one canonical AwakePC mark used before authentication and during startup.
 * Keeping it here prevents individual entry points from drawing their own version.
 * It is drawn, not loaded, so it is there on the first frame (see AwakeMark).
 */
export function YaverAppIcon({
  size = 92,
  style,
}: {
  size?: number;
  style?: ViewStyle;
}) {
  return (
    <View
      accessibilityRole="image"
      accessibilityLabel="AwakePC"
      style={[styles.tile, { width: size, height: size, borderRadius: Math.round(size * 0.23) }, style]}
    >
      <AwakeMark size={size * MARK_PER_ICON} />
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    overflow: "hidden",
    backgroundColor: RUST,
    alignItems: "center",
    justifyContent: "center",
  },
});
