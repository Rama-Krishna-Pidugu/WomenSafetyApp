import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Switch,
  TouchableOpacity,
  TextInput,
  Alert,
  AppState,
} from "react-native";
import { Phone, Clock, Bell, Volume2, ShieldCheck, Play, CheckCircle2, AlertTriangle } from "lucide-react-native";
import { colors, radii } from "../theme/tokens";
import { NavBar } from "../components/ds/NavBar";
import { Card } from "../components/ds/Card";
import { fakeCallService } from "../services/fakeCallService";
import { FakeCallConfig, FakeCallReadiness } from "../types/fakeCall";

const DELAY_OPTIONS = [
  { label: "Instant", seconds: 0 },
  { label: "10s", seconds: 10 },
  { label: "30s", seconds: 30 },
  { label: "1m", seconds: 60 },
  { label: "2m", seconds: 120 },
  { label: "5m", seconds: 300 },
];

const READINESS_ITEMS: { key: keyof FakeCallReadiness; title: string; why: string }[] = [
  { key: "notifications", title: "Notifications", why: "Lets the incoming call appear on the lock screen." },
  { key: "fullScreenIntent", title: "Full-screen alerts", why: "Lets the call take over the screen when the phone is locked (Android 14+)." },
  { key: "overlay", title: "Display over other apps", why: "Lets the call open instantly even if the app is closed." },
  { key: "batteryUnrestricted", title: "Unrestricted battery", why: "Stops the phone delaying a scheduled call to save power." },
];

const PRESET_CALLERS = ["Mom", "Dad", "Police", "Boss", "Friend"];
const RINGTONES = ["Marimba", "Classic", "Digital", "Silent"];

function describeDelay(sec: number): string {
  if (sec <= 0) return "instantly";
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  const parts = [m > 0 ? `${m} min` : "", r > 0 ? `${r} sec` : ""].filter(Boolean);
  return `after ${parts.join(" ")}`;
}

export function FakeCallScreen({
  onBack,
}: {
  onBack?: () => void;
}) {
  const [config, setConfig] = useState<FakeCallConfig | null>(null);
  const [customCaller, setCustomCaller] = useState("");
  const [customMinutes, setCustomMinutes] = useState("");
  const [readiness, setReadiness] = useState<FakeCallReadiness | null>(null);

  // Re-check after the user returns from Android's settings pages.
  useEffect(() => {
    const refresh = () => {
      fakeCallService.getReadiness().then(setReadiness).catch(() => undefined);
    };
    refresh();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    async function load() {
      const cfg = await fakeCallService.getConfig();
      setConfig(cfg);
      if (!PRESET_CALLERS.includes(cfg.callerName)) setCustomCaller(cfg.callerName);
    }
    load();
  }, []);

  const saveSetting = async (updates: Partial<FakeCallConfig>) => {
    if (!config) return;
    const newConfig = { ...config, ...updates };
    setConfig(newConfig);
    await fakeCallService.saveConfig(newConfig);
  };

  const runCall = async () => {
    if (!config) return;
    const delay = config.delaySeconds ?? (config.delayMinutes ? config.delayMinutes * 60 : 0);
    if (delay <= 0) {
      await fakeCallService.triggerImmediateFakeCall();
    } else {
      await fakeCallService.scheduleFakeCall(delay);
      const displayTime = delay >= 60 ? `${Math.floor(delay / 60)} minute(s)` : `${delay} seconds`;
      Alert.alert("Fake Call Scheduled", `A fake call from ${config.callerName} will appear in ${displayTime}.`);
    }
  };

  // Ask for missing permissions at the moment the user tries to use the feature.
  const handleTestCall = async () => {
    const state = await fakeCallService.getReadiness();
    const missing = READINESS_ITEMS.filter(
      (item) => item.key !== "batteryUnrestricted" && !state[item.key],
    );
    setReadiness(state);
    if (missing.length === 0) {
      await runCall();
      return;
    }
    Alert.alert(
      "Allow permission for Fake Call",
      `To show the call on your lock screen even when the app is closed, allow: ${missing
        .map((m) => m.title)
        .join(", ")}. Without it the call may not appear.`,
      [
        { text: "Not now", style: "cancel", onPress: () => void runCall() },
        { text: "Allow", onPress: () => void fakeCallService.openPermissionSettings(missing[0].key) },
      ],
    );
  };

  if (!config) {
    return (
      <View style={styles.screen}>
        <NavBar title="Fake Call Generator" onBack={onBack} />
        <Text style={styles.loadingText}>Loading settings...</Text>
      </View>
    );
  }

  const selectedDelaySec = config.delaySeconds ?? (config.delayMinutes ? config.delayMinutes * 60 : 0);

  return (
    <View style={styles.screen}>
      <NavBar title="Fake Call Generator" onBack={onBack} />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        <Card style={styles.bannerCard}>
          <View style={styles.bannerIconCircle}>
            <Phone size={22} color={colors.primary} />
          </View>
          <View style={styles.bannerTextWrap}>
            <Text style={styles.bannerTitle}>Quick Settings Tile Ready</Text>
            <Text style={styles.bannerSub}>
              Settings saved here automatically configure your Android Quick Settings Tile. Tap the tile anytime to trigger this call—even when the app is closed.
            </Text>
          </View>
        </Card>

        {readiness && READINESS_ITEMS.some((item) => !readiness[item.key]) && (
          <Card style={styles.readinessCard}>
            <View style={styles.readinessHeader}>
              <AlertTriangle size={18} color={colors.destructive} />
              <Text style={styles.readinessTitle}>Allow these so the call always works</Text>
            </View>
            {READINESS_ITEMS.map((item) => {
              const ok = readiness[item.key];
              return (
                <TouchableOpacity
                  key={item.key}
                  style={styles.readinessRow}
                  disabled={ok}
                  onPress={() => fakeCallService.openPermissionSettings(item.key)}
                  accessibilityLabel={`${item.title} ${ok ? "allowed" : "not allowed, tap to allow"}`}
                >
                  {ok ? (
                    <CheckCircle2 size={18} color={colors.primary} />
                  ) : (
                    <AlertTriangle size={18} color={colors.destructive} />
                  )}
                  <View style={styles.readinessText}>
                    <Text style={styles.readinessItemTitle}>{item.title}</Text>
                    <Text style={styles.readinessWhy}>{item.why}</Text>
                  </View>
                  {!ok && <Text style={styles.readinessAction}>Allow</Text>}
                </TouchableOpacity>
              );
            })}
          </Card>
        )}

        {/* 1. Predefined / Custom Caller */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>CALLER IDENTITY</Text>
          <View style={styles.optionsRow}>
            {PRESET_CALLERS.map((name) => (
              <TouchableOpacity
                key={name}
                style={[styles.optionBtn, config.callerName === name && styles.optionBtnActive]}
                onPress={() => saveSetting({ callerName: name })}
              >
                <Text style={[styles.optionText, config.callerName === name && styles.optionTextActive]}>
                  {name}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <TextInput
            style={styles.input}
            value={customCaller}
            placeholder="Or type a custom name"
            placeholderTextColor={colors.mutedForeground}
            maxLength={30}
            onChangeText={(text) => {
              setCustomCaller(text);
              if (text.trim()) saveSetting({ callerName: text.trim() });
            }}
          />
          <TextInput
            style={styles.input}
            value={config.phoneNumber ?? ""}
            placeholder="Phone number shown on the call"
            placeholderTextColor={colors.mutedForeground}
            keyboardType="phone-pad"
            maxLength={20}
            onChangeText={(text) => saveSetting({ phoneNumber: text })}
          />
        </View>

        {/* 2. Delay Trigger */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>SCHEDULED DELAY</Text>
          <View style={styles.optionsRow}>
            {DELAY_OPTIONS.map((opt) => (
              <TouchableOpacity
                key={opt.label}
                style={[
                  styles.optionBtn,
                  selectedDelaySec === opt.seconds && styles.optionBtnActive,
                ]}
                onPress={() => {
                  setCustomMinutes("");
                  saveSetting({ delaySeconds: opt.seconds, delayMinutes: Math.floor(opt.seconds / 60) });
                }}
              >
                <Text
                  style={[
                    styles.optionText,
                    selectedDelaySec === opt.seconds && styles.optionTextActive,
                  ]}
                >
                  {opt.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={styles.customDelayRow}>
            <TextInput
              style={[styles.input, styles.customDelayInput]}
              value={customMinutes}
              placeholder="Custom (minutes)"
              placeholderTextColor={colors.mutedForeground}
              keyboardType="number-pad"
              maxLength={3}
              onChangeText={(text) => {
                const digits = text.replace(/[^0-9]/g, "");
                setCustomMinutes(digits);
                const mins = Math.min(parseInt(digits || "0", 10), 120);
                if (digits) saveSetting({ delaySeconds: mins * 60, delayMinutes: mins });
              }}
            />
          </View>
          <Text style={styles.delaySummary}>
            Tapping the Quick Settings tile will place the call {describeDelay(selectedDelaySec)}.
          </Text>
        </View>

        {/* 3. Ringtone Selection */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>RINGTONE</Text>
          <View style={styles.optionsRow}>
            {RINGTONES.map((tone) => (
              <TouchableOpacity
                key={tone}
                style={[styles.optionBtn, config.ringtone === tone && styles.optionBtnActive]}
                onPress={() => saveSetting({ ringtone: tone })}
              >
                <Text style={[styles.optionText, config.ringtone === tone && styles.optionTextActive]}>
                  {tone}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {/* 4. Toggles */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>PREFERENCES</Text>
          <Card style={styles.toggleCard}>
            <View style={styles.toggleRow}>
              <View style={styles.toggleTextWrap}>
                <Text style={styles.toggleLabel}>Vibration</Text>
                <Text style={styles.toggleSub}>Vibrate phone during incoming call</Text>
              </View>
              <Switch
                value={config.vibrate}
                onValueChange={(val) => saveSetting({ vibrate: val })}
                trackColor={{ false: colors.border, true: colors.primary }}
              />
            </View>

            <View style={styles.divider} />

            <View style={styles.toggleRow}>
              <View style={styles.toggleTextWrap}>
                <Text style={styles.toggleLabel}>Auto-Play Voice</Text>
                <Text style={styles.toggleSub}>Play simulated ambient audio on answer</Text>
              </View>
              <Switch
                value={config.autoPlayVoice}
                onValueChange={(val) => saveSetting({ autoPlayVoice: val })}
                trackColor={{ false: colors.border, true: colors.primary }}
              />
            </View>
          </Card>
        </View>

        {/* 5. Trigger / Preview Button */}
        <TouchableOpacity
          style={styles.testBtn}
          onPress={handleTestCall}
          accessibilityLabel="Test Fake Call"
        >
          <Play size={18} color={colors.primaryForeground} />
          <Text style={styles.testBtnText}>
            {selectedDelaySec > 0 ? `Schedule Test Call (${selectedDelaySec}s)` : "Trigger Test Call Now"}
          </Text>
        </TouchableOpacity>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 20, paddingBottom: 40 },
  loadingText: { textAlign: "center", marginTop: 40, color: colors.mutedForeground },
  bannerCard: {
    flexDirection: "row",
    gap: 12,
    alignItems: "center",
    padding: 14,
    borderRadius: radii.lg,
    backgroundColor: `${colors.primary}10`,
    borderWidth: 1,
    borderColor: `${colors.primary}30`,
    marginVertical: 14,
  },
  bannerIconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: `${colors.primary}20`,
    alignItems: "center",
    justifyContent: "center",
  },
  bannerTextWrap: { flex: 1 },
  bannerTitle: { fontSize: 14, fontWeight: "700", color: colors.foreground },
  bannerSub: { fontSize: 12, color: colors.mutedForeground, marginTop: 2, lineHeight: 17 },
  section: { marginTop: 18 },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.mutedForeground,
    letterSpacing: 0.6,
    marginBottom: 8,
  },
  optionsRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  optionBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    minWidth: 70,
    alignItems: "center",
  },
  optionBtnActive: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  optionText: { fontSize: 13, fontWeight: "600", color: colors.foreground },
  optionTextActive: { color: colors.primaryForeground },
  toggleCard: {
    padding: 14,
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
  },
  toggleRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 6,
  },
  toggleTextWrap: { flex: 1, paddingRight: 12 },
  toggleLabel: { fontSize: 14, fontWeight: "600", color: colors.foreground },
  toggleSub: { fontSize: 12, color: colors.mutedForeground, marginTop: 2 },
  divider: { height: 1, backgroundColor: colors.border, marginVertical: 8 },
  input: {
    marginTop: 10,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    color: colors.foreground,
  },
  customDelayRow: { flexDirection: "row" },
  customDelayInput: { flex: 1 },
  delaySummary: { marginTop: 10, fontSize: 12, lineHeight: 17, color: colors.mutedForeground },
  readinessCard: {
    padding: 14,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: `${colors.destructive}40`,
    backgroundColor: `${colors.destructive}08`,
    marginBottom: 4,
  },
  readinessHeader: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 6 },
  readinessTitle: { fontSize: 14, fontWeight: "700", color: colors.foreground },
  readinessRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 },
  readinessText: { flex: 1 },
  readinessItemTitle: { fontSize: 13, fontWeight: "600", color: colors.foreground },
  readinessWhy: { fontSize: 12, color: colors.mutedForeground, marginTop: 1, lineHeight: 16 },
  readinessAction: { fontSize: 13, fontWeight: "700", color: colors.primary },
  testBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: colors.primary,
    paddingVertical: 14,
    borderRadius: radii.lg,
    marginTop: 28,
  },
  testBtnText: { fontSize: 15, fontWeight: "700", color: colors.primaryForeground },
});
