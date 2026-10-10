import React, { useEffect, useRef, useState } from "react";
import { logger } from '../../utils/logger';
import {
  ActivityIndicator,
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Check, ScanFace, Sun, UserRound, X } from "lucide-react-native";

export type FaceScanStatus = "idle" | "success" | "error";

interface FaceCameraProps {
  onCapture: (imageUri: string) => Promise<void>;
  busy?: boolean;
  /** Result of the last scan; colours the face guide and the message. */
  status?: FaceScanStatus;
  title?: string;
  /** Heading shown in the bottom card. Falls back to a status-based default. */
  message?: string;
  /** Smaller line under the message (e.g. what went wrong). */
  detail?: string;
  onClose?: () => void;
}

const TIPS = [
  { Icon: Sun, label: "Good light" },
  { Icon: UserRound, label: "Face centred" },
  { Icon: ScanFace, label: "No mask or cap" },
];

const RING = { idle: "#ffffff", busy: "#818cf8", success: "#22c55e", error: "#ef4444" } as const;

export function FaceCamera({
  onCapture,
  busy = false,
  status = "idle",
  title = "Face check",
  message,
  detail,
  onClose,
}: FaceCameraProps) {
  const cameraRef = useRef<CameraView>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [error, setError] = useState<string | null>(null);
  const pulse = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (permission && !permission.granted && permission.canAskAgain) {
      requestPermission();
    }
  }, [permission?.granted]);

  // Soft breathing ring while a scan is being checked.
  useEffect(() => {
    if (!busy) {
      pulse.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 700, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: 700, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [busy, pulse]);

  if (!permission) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color="#fff" />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.center}>
        <View style={styles.permIcon}>
          <ScanFace size={34} color="#fff" strokeWidth={1.6} />
        </View>
        <Text style={styles.permTitle}>Camera access needed</Text>
        <Text style={styles.permBody}>We use the front camera only to check that it's really you.</Text>
        <Pressable style={styles.permButton} onPress={requestPermission}>
          <Text style={styles.permButtonText}>Allow camera</Text>
        </Pressable>
      </View>
    );
  }

  const capture = async () => {
    if (!cameraRef.current || busy) return;
    try {
      setError(null);
      const photo = await cameraRef.current.takePictureAsync({ quality: 0.8, skipProcessing: false });
      if (!photo?.uri) throw new Error("Camera did not return an image");
      await onCapture(photo.uri);
    } catch (err) {
      logger.error("[FaceCamera]", err);
      setError(err instanceof Error ? err.message : "Unable to capture face");
    }
  };

  const failed = status === "error" && !busy;
  const ringColor = busy ? RING.busy : RING[status];
  const heading =
    message ??
    (busy ? "Checking…" : status === "success" ? "Verified" : status === "error" ? "Couldn't verify" : "Look at the camera");
  const sub = detail ?? error ?? (status === "idle" && !busy ? "Fit your face inside the oval, then tap the button." : undefined);
  const scale = pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.035] });

  return (
    <View style={styles.container}>
      <CameraView ref={cameraRef} style={StyleSheet.absoluteFill} facing="front" />

      <View style={styles.topBar}>
        {onClose ? (
          <Pressable style={styles.closeBtn} onPress={onClose} hitSlop={12} accessibilityLabel="Close">
            <X size={20} color="#fff" />
          </Pressable>
        ) : (
          <View style={styles.closeBtn} />
        )}
        <Text style={styles.topTitle}>{title}</Text>
        <View style={styles.closeBtn} />
      </View>

      <View style={styles.guideWrap} pointerEvents="none">
        <Animated.View style={[styles.guide, { borderColor: ringColor, transform: [{ scale }] }]}>
          {status === "success" ? (
            <View style={[styles.badge, { backgroundColor: RING.success }]}>
              <Check size={34} color="#fff" strokeWidth={3} />
            </View>
          ) : failed ? (
            <View style={[styles.badge, { backgroundColor: RING.error }]}>
              <X size={34} color="#fff" strokeWidth={3} />
            </View>
          ) : null}
        </Animated.View>
      </View>

      <View style={styles.sheet}>
        <Text style={[styles.heading, failed && { color: "#fca5a5" }]}>{heading}</Text>
        {sub ? <Text style={styles.sub}>{sub}</Text> : null}

        <View style={styles.tips}>
          {TIPS.map(({ Icon, label }) => (
            <View key={label} style={styles.tip}>
              <Icon size={14} color="#c7d2fe" />
              <Text style={styles.tipText}>{label}</Text>
            </View>
          ))}
        </View>

        <Pressable
          onPress={capture}
          disabled={busy || status === "success"}
          accessibilityRole="button"
          accessibilityLabel={failed ? "Try again" : "Scan face"}
          style={[styles.shutterOuter, (busy || status === "success") && styles.disabled]}
        >
          {busy ? <ActivityIndicator color="#4f46e5" /> : <View style={styles.shutterInner} />}
        </Pressable>
        <Text style={styles.shutterLabel}>{busy ? "Scanning" : failed ? "Tap to try again" : "Tap to scan"}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#000" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 28, backgroundColor: "#0b0d14" },
  permIcon: {
    width: 76, height: 76, borderRadius: 38, alignItems: "center", justifyContent: "center",
    backgroundColor: "#6366f1", marginBottom: 20,
  },
  permTitle: { fontSize: 20, fontWeight: "800", color: "#fff", marginBottom: 8, textAlign: "center" },
  permBody: { fontSize: 14, lineHeight: 20, color: "#9ca3af", textAlign: "center", marginBottom: 24 },
  permButton: { backgroundColor: "#fff", paddingHorizontal: 28, paddingVertical: 14, borderRadius: 14 },
  permButtonText: { color: "#111827", fontWeight: "800", fontSize: 15 },

  topBar: {
    position: "absolute", top: 0, left: 0, right: 0, paddingTop: 48, paddingHorizontal: 16, paddingBottom: 16,
    flexDirection: "row", alignItems: "center", justifyContent: "space-between", backgroundColor: "rgba(0,0,0,0.35)",
  },
  closeBtn: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(255,255,255,0.18)" },
  topTitle: { color: "#fff", fontSize: 17, fontWeight: "700" },

  guideWrap: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center", paddingBottom: 150 },
  guide: {
    width: 250, height: 330, borderRadius: 165, borderWidth: 4, alignItems: "center", justifyContent: "center",
    backgroundColor: "rgba(255,255,255,0.04)",
  },
  badge: { width: 72, height: 72, borderRadius: 36, alignItems: "center", justifyContent: "center" },

  sheet: {
    position: "absolute", left: 0, right: 0, bottom: 0, alignItems: "center",
    paddingTop: 22, paddingBottom: 34, paddingHorizontal: 24,
    backgroundColor: "rgba(11,13,20,0.88)", borderTopLeftRadius: 28, borderTopRightRadius: 28,
  },
  heading: { color: "#fff", fontSize: 20, fontWeight: "800", textAlign: "center" },
  sub: { color: "#cbd5e1", fontSize: 14, lineHeight: 20, textAlign: "center", marginTop: 6 },
  tips: { flexDirection: "row", gap: 8, marginTop: 14, marginBottom: 18, flexWrap: "wrap", justifyContent: "center" },
  tip: {
    flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 6,
    borderRadius: 999, backgroundColor: "rgba(99,102,241,0.18)",
  },
  tipText: { color: "#e0e7ff", fontSize: 12, fontWeight: "600" },
  shutterOuter: {
    width: 78, height: 78, borderRadius: 39, borderWidth: 4, borderColor: "#fff",
    alignItems: "center", justifyContent: "center",
  },
  shutterInner: { width: 58, height: 58, borderRadius: 29, backgroundColor: "#fff" },
  shutterLabel: { color: "#94a3b8", fontSize: 12, fontWeight: "600", marginTop: 8 },
  disabled: { opacity: 0.6 },
});
