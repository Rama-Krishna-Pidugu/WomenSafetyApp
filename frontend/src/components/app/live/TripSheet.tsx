import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, PanResponder, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { colors } from "../../../theme/tokens";

export type SheetSnap = "collapsed" | "half" | "expanded";
const ORDER: SheetSnap[] = ["collapsed", "half", "expanded"];

export interface TripSheetProps {
  children: React.ReactNode;
  /** Always-visible header (avatar, status, pill ...). Rendered above the scrollable body. */
  header: React.ReactNode;
  /** Height of the sheet when collapsed (header must fit). */
  collapsedHeight?: number;
  initialSnap?: SheetSnap;
  /** Red SOS treatment. */
  sos?: boolean;
  /** Reports the live sheet height so floating controls can sit above it. */
  onHeightChange?: (height: number) => void;
}

export function TripSheet({
  children,
  header,
  collapsedHeight = 200,
  initialSnap = "half",
  sos = false,
  onHeightChange,
}: TripSheetProps) {
  const { height: windowH } = useWindowDimensions();
  const heights = useMemo(
    () => ({
      collapsed: collapsedHeight,
      half: Math.max(collapsedHeight + 80, Math.round(windowH * 0.5)),
      expanded: Math.max(collapsedHeight + 160, Math.round(windowH * 0.88)),
    }),
    [collapsedHeight, windowH]
  );
  const [snap, setSnap] = useState<SheetSnap>(initialSnap);
  const heightAnim = useRef(new Animated.Value(heights[initialSnap])).current;
  const currentH = useRef(heights[initialSnap]);
  const startH = useRef(heights[initialSnap]);
  const heightsRef = useRef(heights);
  heightsRef.current = heights;
  const snapRef = useRef(snap);
  snapRef.current = snap;

  useEffect(() => {
    const id = heightAnim.addListener(({ value }) => {
      currentH.current = value;
      onHeightChange?.(value);
    });
    return () => heightAnim.removeListener(id);
  }, [heightAnim, onHeightChange]);

  const goTo = useCallback(
    (next: SheetSnap) => {
      setSnap(next);
      Animated.timing(heightAnim, { toValue: heightsRef.current[next], duration: 220, useNativeDriver: false }).start();
    },
    [heightAnim]
  );

  // Re-fit on rotation / collapsedHeight changes.
  useEffect(() => {
    heightAnim.setValue(heights[snapRef.current]);
  }, [heights, heightAnim]);

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dy) > 4,
        onPanResponderGrant: () => {
          heightAnim.stopAnimation((v) => {
            startH.current = v;
          });
        },
        onPanResponderMove: (_e, g) => {
          const h = heightsRef.current;
          heightAnim.setValue(Math.max(h.collapsed * 0.85, Math.min(h.expanded, startH.current - g.dy)));
        },
        onPanResponderRelease: (_e, g) => {
          const h = heightsRef.current;
          if (Math.abs(g.dy) < 5) {
            goTo(ORDER[(ORDER.indexOf(snapRef.current) + 1) % ORDER.length]!);
            return;
          }
          const projected = startH.current - g.dy - g.vy * 120;
          let best: SheetSnap = "collapsed";
          let bestD = Infinity;
          for (const k of ORDER) {
            const d = Math.abs(h[k] - projected);
            if (d < bestD) {
              bestD = d;
              best = k;
            }
          }
          goTo(best);
        },
      }),
    [goTo, heightAnim]
  );

  const step = (dir: 1 | -1) => {
    const i = Math.max(0, Math.min(2, ORDER.indexOf(snapRef.current) + dir));
    goTo(ORDER[i]!);
  };

  return (
    <Animated.View style={[styles.sheet, sos && styles.sheetSos, { height: heightAnim }]} testID="trip-sheet">
      <View {...pan.panHandlers} style={styles.grabArea}>
        <Pressable
          accessibilityRole="adjustable"
          accessibilityLabel="Trip details. Swipe up or down to expand or collapse"
          accessibilityValue={{ text: snap }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? 1 : -1)}
          style={styles.grabHit}
        >
          <View style={styles.grabber} />
        </Pressable>
      </View>
      <View style={styles.header}>{header}</View>
      <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent} showsVerticalScrollIndicator={false} nestedScrollEnabled>
        {children}
      </ScrollView>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.background,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: -4 },
    elevation: 16,
    overflow: "hidden",
  },
  sheetSos: { backgroundColor: "#FEF2F2" },
  grabArea: { alignItems: "center" },
  grabHit: { width: "100%", height: 32, alignItems: "center", justifyContent: "center" },
  grabber: { width: 44, height: 5, borderRadius: 3, backgroundColor: colors.border },
  header: { paddingHorizontal: 16, paddingBottom: 12 },
  body: { flex: 1 },
  bodyContent: { paddingHorizontal: 16, paddingBottom: 32, gap: 14 },
});
