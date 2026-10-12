import type { ReactNode } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { colors } from "../../theme/tokens";

export function SectionHeader({
  title,
  action,
  onAction,
}: {
  title: string;
  action?: ReactNode;
  onAction?: () => void;
}) {
  return (
    <View style={styles.row}>
      <Text style={styles.title}>{title}</Text>
      {action ? (
        onAction ? (
          <Pressable onPress={onAction} hitSlop={8} accessibilityRole="button">
            <Text style={styles.action}>{action}</Text>
          </Pressable>
        ) : (
          <Text style={styles.action}>{action}</Text>
        )
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    marginBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: -0.15,
    color: colors.foreground,
  },
  action: {
    fontSize: 14,
    fontWeight: "500",
    color: colors.primary,
  },
});
