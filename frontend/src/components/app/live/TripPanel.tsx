import React, { useEffect, useRef } from "react";
import { Alert, Animated, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { Battery, Gauge, MessageCircle, Navigation, Phone, Share2, StopCircle } from "lucide-react-native";
import { colors, radii } from "../../../theme/tokens";
import { initialsOf, type TripMode } from "./tripFormat";

export interface TripViewModel {
  name: string;
  mode: TripMode;
  isSos: boolean;
  statusLine: string;
  pillText: string;
  destinationName?: string;
  originName?: string;
  /** 0-100 or null when it cannot be derived. */
  progressPercent: number | null;
  batteryLevel?: number | null;
  speedKmh?: number | null;
  /** Dialable number (already sanitised) if one is known. */
  phone?: string;
  lat?: number;
  lng?: number;
}

export interface SharedWithPerson {
  id: string;
  name: string;
  initials?: string;
}

const RED = colors.destructive;

function PulsingDot({ color, pulse }: { color: string; pulse: boolean }) {
  const scale = useRef(new Animated.Value(1)).current;
  const opacity = useRef(new Animated.Value(0.7)).current;
  useEffect(() => {
    if (!pulse) return;
    const loop = Animated.loop(
      Animated.parallel([
        Animated.timing(scale, { toValue: 3, duration: 1500, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0, duration: 1500, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => {
      loop.stop();
      scale.setValue(1);
      opacity.setValue(0.7);
    };
  }, [pulse, scale, opacity]);
  return (
    <View style={styles.dotWrap}>
      {pulse ? <Animated.View style={[styles.dotPulse, { backgroundColor: color, opacity, transform: [{ scale }] }]} /> : null}
      <View style={[styles.dot, { backgroundColor: color }]} />
    </View>
  );
}

function open(url: string) {
  Linking.openURL(url).catch(() => undefined);
}

/** Always-visible part of the sheet: who, status line, live pill and (SOS) the big call buttons. */
export function TripHeader({ vm }: { vm: TripViewModel }) {
  const sos = vm.isSos && (vm.mode === "live" || vm.mode === "stale");
  const accent = sos
    ? RED
    : vm.mode === "stale"
      ? colors.warning
      : vm.mode === "live" || vm.mode === "arrived"
        ? colors.success
        : colors.mutedForeground;
  return (
    <View>
      <View style={styles.whoRow}>
        <View style={[styles.avatar, { backgroundColor: sos ? RED : colors.primary }]}>
          <Text style={styles.avatarText}>{initialsOf(vm.name)}</Text>
        </View>
        <View style={styles.flex1}>
          <Text style={styles.name} numberOfLines={1}>
            {vm.name}
          </Text>
          <Text style={[styles.status, sos && styles.statusSos]} accessibilityLiveRegion="polite" numberOfLines={2}>
            {vm.statusLine}
          </Text>
        </View>
      </View>

      <View style={[styles.pill, { backgroundColor: `${accent}22` }]} accessible accessibilityLabel={vm.pillText}>
        <PulsingDot color={accent} pulse={vm.mode === "live"} />
        <Text style={[styles.pillText, { color: accent }]}>{vm.pillText}</Text>
      </View>

      {sos ? (
        <View style={styles.sosRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Call ${vm.name}`}
            accessibilityState={{ disabled: !vm.phone }}
            disabled={!vm.phone}
            onPress={() => vm.phone && open(`tel:${vm.phone}`)}
            style={[styles.sosBtn, { backgroundColor: RED }, !vm.phone && styles.disabled]}
          >
            <Text style={styles.sosBtnText}>Call {vm.name}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Call 112"
            onPress={() => open("tel:112")}
            style={[styles.sosBtn, { backgroundColor: "#7F1D1D" }]}
          >
            <Text style={styles.sosBtnText}>Call 112</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function ActionButton({
  label,
  icon,
  onPress,
  disabled,
  a11y,
}: {
  label: string;
  icon: React.ReactNode;
  onPress: () => void;
  disabled?: boolean;
  a11y?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y ?? label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.action, disabled && styles.disabled]}
    >
      {icon}
      <Text style={styles.actionText}>{label}</Text>
    </Pressable>
  );
}

export interface TripBodyProps {
  vm: TripViewModel;
  /** "sender" sees Stop sharing + Sharing with; "viewer" sees call/emergency affordances only. */
  role: "sender" | "viewer";
  sharedWith?: SharedWithPerson[];
  onShareLink: () => void;
  onStopSharing?: () => void;
}

export function TripBody({ vm, role, sharedWith = [], onShareLink, onStopSharing }: TripBodyProps) {
  const hasPosition = vm.lat != null && vm.lng != null;
  const ended = vm.mode === "ended" || vm.mode === "arrived";
  const lowBattery = vm.batteryLevel != null && vm.batteryLevel <= 20;

  const confirmStop = () => {
    Alert.alert("Stop sharing?", "Your contacts will no longer see your live location.", [
      { text: "Keep sharing", style: "cancel" },
      { text: "Stop sharing", style: "destructive", onPress: () => onStopSharing?.() },
    ]);
  };

  return (
    <>
      {/* Pickup dot -> destination square */}
      <View style={styles.timeline}>
        <View style={styles.rail}>
          <View style={styles.pickup} />
          <View style={styles.railBar} />
          <View style={styles.destSquare} />
        </View>
        <View style={styles.flex1}>
          <Text style={styles.tlLabel}>From</Text>
          <Text style={styles.tlValue}>{vm.originName || "Start of trip"}</Text>
          <Text style={[styles.tlLabel, { marginTop: 14 }]}>To</Text>
          <Text style={styles.tlValue}>{vm.destinationName || "Destination not shared"}</Text>
        </View>
      </View>

      <View>
        <View
          style={styles.progressTrack}
          accessibilityRole="progressbar"
          accessibilityLabel="Route completed"
          accessibilityValue={{ min: 0, max: 100, now: vm.progressPercent ?? 0 }}
        >
          <View
            style={[
              styles.progressFill,
              { width: `${vm.progressPercent ?? 0}%`, backgroundColor: vm.isSos ? RED : colors.success },
            ]}
          />
        </View>
        <Text style={styles.progressLabel}>
          {vm.progressPercent == null ? "Route progress unavailable" : `${vm.progressPercent}% of route completed`}
        </Text>
      </View>

      <View style={styles.chips}>
        {vm.batteryLevel != null ? (
          <View style={[styles.chip, lowBattery && styles.chipLow]} accessible accessibilityLabel={`Battery ${vm.batteryLevel} percent`}>
            <Battery size={14} color={lowBattery ? colors.warning : colors.foreground} />
            <Text style={styles.chipText}>{vm.batteryLevel}%</Text>
          </View>
        ) : null}
        {vm.speedKmh != null && vm.mode === "live" ? (
          <View style={styles.chip} accessible accessibilityLabel={`Speed ${Math.round(vm.speedKmh)} kilometres per hour`}>
            <Gauge size={14} color={colors.foreground} />
            <Text style={styles.chipText}>{Math.round(vm.speedKmh)} km/h</Text>
          </View>
        ) : null}
      </View>

      <View style={styles.actions}>
        <ActionButton
          label="Call"
          a11y={vm.phone ? `Call ${vm.name}` : "Call (number not shared)"}
          icon={<Phone size={20} color={colors.foreground} />}
          disabled={!vm.phone}
          onPress={() => vm.phone && open(`tel:${vm.phone}`)}
        />
        <ActionButton
          label="Message"
          a11y={vm.phone ? `Message ${vm.name}` : "Message (number not shared)"}
          icon={<MessageCircle size={20} color={colors.foreground} />}
          disabled={!vm.phone}
          onPress={() => vm.phone && open(`sms:${vm.phone}`)}
        />
        <ActionButton
          label="Directions"
          a11y={`Directions to ${vm.name}`}
          icon={<Navigation size={20} color={colors.foreground} />}
          disabled={!hasPosition}
          onPress={() => hasPosition && open(`https://www.google.com/maps/dir/?api=1&destination=${vm.lat},${vm.lng}`)}
        />
        <ActionButton label="Share link" icon={<Share2 size={20} color={colors.foreground} />} onPress={onShareLink} />
      </View>

      {role === "sender" ? (
        <>
          {sharedWith.length > 0 ? (
            <View>
              <Text style={styles.sectionLabel}>Sharing with</Text>
              <View style={styles.sharedRow}>
                {sharedWith.map((p) => (
                  <View key={p.id} style={styles.sharedPerson} accessible accessibilityLabel={`Sharing with ${p.name}`}>
                    <View style={styles.sharedAvatar}>
                      <Text style={styles.sharedAvatarText}>{p.initials || initialsOf(p.name)}</Text>
                    </View>
                    <Text style={styles.sharedName} numberOfLines={1}>
                      {p.name}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          ) : null}
          {!ended ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Stop sharing" onPress={confirmStop} style={styles.stopBtn}>
              <StopCircle size={20} color="#fff" />
              <Text style={styles.stopText}>Stop sharing</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}

      {role === "viewer" && !vm.isSos ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Call 112" onPress={() => open("tel:112")} style={styles.emergency}>
          <Text style={styles.emergencyText}>🚨 Emergency SOS (Call 112)</Text>
        </Pressable>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  flex1: { flex: 1, minWidth: 0 },
  disabled: { opacity: 0.45 },
  whoRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  avatar: { width: 48, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
  avatarText: { color: "#fff", fontWeight: "800", fontSize: 18 },
  name: { fontSize: 18, fontWeight: "800", color: colors.foreground },
  status: { fontSize: 14, color: colors.mutedForeground, marginTop: 2 },
  statusSos: { color: RED, fontWeight: "800" },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    alignSelf: "flex-start",
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
  },
  pillText: { fontSize: 12.5, fontWeight: "700" },
  dotWrap: { width: 9, height: 9, alignItems: "center", justifyContent: "center" },
  dot: { width: 9, height: 9, borderRadius: 5 },
  dotPulse: { position: "absolute", width: 9, height: 9, borderRadius: 5 },
  sosRow: { flexDirection: "row", gap: 10, marginTop: 12 },
  sosBtn: { flex: 1, minHeight: 52, borderRadius: 14, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 },
  sosBtnText: { color: "#fff", fontWeight: "800", fontSize: 15, textAlign: "center" },
  timeline: { flexDirection: "row", gap: 12 },
  rail: { alignItems: "center", paddingVertical: 6 },
  pickup: { width: 12, height: 12, borderRadius: 6, borderWidth: 3, borderColor: colors.foreground, backgroundColor: colors.background },
  railBar: { flex: 1, width: 2, backgroundColor: colors.border, marginVertical: 4, minHeight: 22 },
  destSquare: { width: 12, height: 12, backgroundColor: colors.foreground },
  tlLabel: { fontSize: 11.5, color: colors.mutedForeground, textTransform: "uppercase", letterSpacing: 0.4 },
  tlValue: { fontSize: 15, fontWeight: "700", color: colors.foreground },
  progressTrack: { height: 6, borderRadius: 3, backgroundColor: colors.muted, overflow: "hidden" },
  progressFill: { height: 6, borderRadius: 3 },
  progressLabel: { fontSize: 12, color: colors.mutedForeground, marginTop: 4 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: colors.muted, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 7 },
  chipLow: { backgroundColor: `${colors.warning}30` },
  chipText: { fontSize: 13, fontWeight: "700", color: colors.foreground },
  actions: { flexDirection: "row", gap: 8 },
  action: { flex: 1, minHeight: 64, borderRadius: 14, backgroundColor: colors.muted, alignItems: "center", justifyContent: "center", gap: 4, paddingVertical: 6 },
  actionText: { fontSize: 12, fontWeight: "700", color: colors.foreground },
  sectionLabel: { fontSize: 12, fontWeight: "700", color: colors.mutedForeground, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 },
  sharedRow: { flexDirection: "row", flexWrap: "wrap", gap: 14 },
  sharedPerson: { alignItems: "center", width: 64 },
  sharedAvatar: { width: 44, height: 44, borderRadius: 22, backgroundColor: `${colors.primary}22`, alignItems: "center", justifyContent: "center" },
  sharedAvatarText: { color: colors.primary, fontWeight: "800", fontSize: 14 },
  sharedName: { fontSize: 12, color: colors.foreground, marginTop: 4 },
  stopBtn: { minHeight: 54, borderRadius: radii.lg, backgroundColor: RED, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8 },
  stopText: { color: "#fff", fontSize: 16, fontWeight: "800" },
  emergency: { minHeight: 52, borderRadius: 14, backgroundColor: RED, alignItems: "center", justifyContent: "center" },
  emergencyText: { color: "#fff", fontSize: 15, fontWeight: "800" },
});
