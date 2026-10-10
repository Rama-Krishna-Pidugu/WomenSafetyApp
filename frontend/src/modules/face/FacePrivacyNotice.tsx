import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { Lock } from "lucide-react-native";

import { colors, radii } from "../../theme/tokens";

export const FACE_PRIVACY_POINTS = [
  "We do NOT save your photo. The picture is deleted right after it is processed.",
  "You can delete it at any time from Trusted Faces.",
];

export function FacePrivacyNotice({ compact = false }: { compact?: boolean }) {
  return (
    <View style={styles.box}>
      <View style={styles.headerRow}>
        <Lock size={18} color={colors.primary} strokeWidth={2} />
        <Text style={styles.title}>Your face is never stored</Text>
      </View>
      {(compact ? FACE_PRIVACY_POINTS.slice(0, 1) : FACE_PRIVACY_POINTS).map((point) => (
        <Text key={point} style={styles.point}>
          {"•  "}
          {point}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    backgroundColor: `${colors.primary}10`,
    borderColor: `${colors.primary}40`,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: 16,
    gap: 8,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  title: {
    color: colors.foreground,
    fontSize: 15,
    fontWeight: "800",
  },
  point: {
    color: colors.mutedForeground,
    fontSize: 13,
    lineHeight: 19,
  },
});
