import { useCallback, useEffect, useState } from "react";
import { View, Text, Pressable, ScrollView, StyleSheet } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { LinearGradient } from "expo-linear-gradient";
import {
  ChevronRight,
  Flame,
  Hospital,
  Lightbulb,
  MapPinned,
  Route as RouteIcon,
  ShieldCheck,
  Users,
} from "lucide-react-native";
import { colors, gradientBrand, radii } from "../theme/tokens";
import { Badge } from "../components/ds/Badge";
import { Card } from "../components/ds/Card";
import { ListItem } from "../components/ds/ListItem";
import { SectionHeader } from "../components/ds/SectionHeader";
import { BottomNav, type TabKey } from "../components/app/BottomNav";
import { useEmergencyContacts } from "../hooks/useEmergencyContacts";
import { locationService } from "../modules/location/services/locationService";
import { riskApi, type RiskLevel } from "../modules/risk/riskApi";
import { RISK_LABELS } from "../modules/risk/RiskBadge";
import { emergencyServicesService, calculateHaversineDistanceKm } from "../services/emergency/emergencyServicesService";

export type SafetyState = "default" | "loading";

type RiskView =
  | { status: "loading" }
  | { status: "unavailable"; reason: string }
  | { status: "ready"; score: number; level: RiskLevel; insufficient: boolean; reasons: string[] };

const NO_LOCATION = "Turn on location to see your area's safety picture.";

function levelTone(level: RiskLevel): "success" | "warning" | "brand" {
  return level === "LOW" ? "success" : "warning";
}

type ZoneRow = { id: string; name: string; detail: string; level: RiskLevel };
type HelpRow = { id: string; name: string; kind: "police" | "hospital"; distance: string; open?: boolean };

function formatDistance(km: number): string {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
}

const SAFETY_TIPS = [
  { id: "t1", title: "Share your live route early", body: "Sending journey tracking before getting into a cab gives your trusted contacts time to check in.", minutes: 2 },
  { id: "t2", title: "Enable Voice SOS key phrase", body: "Setting up a discreet keyword lets your phone activate emergency mode even inside your bag.", minutes: 3 },
];

function formatRelationLabel(relation: string): string {
  if (!relation) return "Other";
  return relation
    .split("_")
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join(" ");
}

function RiskDial({ score, tone }: { score: number; tone: "success" | "warning" | "brand" }) {
  const color = tone === "warning" ? colors.warning : tone === "success" ? colors.success : colors.primary;
  return (
    <View style={styles.dialContainer}>
      <View style={[styles.dialRing, { borderColor: `${color}30` }]}>
        <View style={[styles.dialCore, { borderColor: color }]}>
          <Text style={styles.dialScoreText}>{score}</Text>
          <Text style={styles.dialScoreLabel}>of 100</Text>
        </View>
      </View>
    </View>
  );
}

export function SafetyScreen({
  state = "default",
  onTab,
  onSafetyMode,
  onSafeRoute,
  onNearby,
  onContacts,
  onAssistant,
  onSos,
  onRiskZone,
}: {
  state?: SafetyState;
  onTab?: (t: TabKey) => void;
  onSafetyMode?: () => void;
  onSafeRoute?: () => void;
  onNearby?: () => void;
  onContacts?: () => void;
  onAssistant?: () => void;
  onSos?: () => void;
  onRiskZone?: () => void;
}) {
  const [risk, setRisk] = useState<RiskView>({ status: "loading" });
  const [zones, setZones] = useState<ZoneRow[]>([]);
  const [zonesNote, setZonesNote] = useState<string | null>(null);
  const [helpPlaces, setHelpPlaces] = useState<HelpRow[] | null>(null);
  const { contacts, refreshContacts } = useEmergencyContacts();
  const emergencyContacts = [...contacts].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));

  useEffect(() => {
    if (state === "loading") return;
    let cancelled = false;
    (async () => {
      const loc = await locationService.getCurrentLocation().catch(() => null);
      if (cancelled) return;
      if (!loc) {
        setRisk({ status: "unavailable", reason: NO_LOCATION });
        setZonesNote(NO_LOCATION);
        setHelpPlaces([]);
        return;
      }
      const { latitude, longitude } = loc.coordinates;
      const now = new Date();
      riskApi
        .score(latitude, longitude, now)
        .then((r) => {
          if (cancelled) return;
          setRisk({
            status: "ready",
            score: r.score,
            level: r.level,
            insufficient: r.insufficient_data,
            reasons: r.reasons ?? [],
          });
        })
        .catch(() => {
          if (!cancelled) setRisk({ status: "unavailable", reason: "Risk data is unavailable right now." });
        });
      riskApi
        .zones(latitude, longitude, 5, now)
        .then((z) => {
          if (cancelled) return;
          const rows = (z.cells ?? [])
            .filter((c) => c.level === "HIGH" || c.level === "CRITICAL")
            .map((c) => ({
              id: c.id,
              name: `Higher-risk area, ${formatDistance(calculateHaversineDistanceKm(latitude, longitude, c.lat, c.lng))} away`,
              detail: c.reasons?.length ? c.reasons.join(" · ") : RISK_LABELS[c.level],
              level: c.level,
            }))
            .slice(0, 3);
          setZones(rows);
          setZonesNote(
            rows.length
              ? null
              : z.insufficient_data
              ? "Not enough community data in this area yet."
              : "No higher-risk areas reported nearby."
          );
        })
        .catch(() => {
          if (!cancelled) setZonesNote("Risk data is unavailable right now.");
        });
      emergencyServicesService
        .search({ latitude, longitude, radiusMeters: 5000 })
        .then((res) => {
          if (cancelled) return;
          const pick = (t: "POLICE" | "HOSPITAL", kind: "police" | "hospital") =>
            res.services
              .filter((x) => x.type === t)
              .slice(0, 2)
              .map((x) => ({ id: x.id, name: x.name, kind, distance: formatDistance(x.distanceKm), open: x.isOpen }));
          setHelpPlaces([...pick("POLICE", "police"), ...pick("HOSPITAL", "hospital")]);
        })
        .catch(() => {
          if (!cancelled) setHelpPlaces([]);
        });
    })();
    return () => {
      cancelled = true;
    };
  }, [state]);

  useFocusEffect(
    useCallback(() => {
      refreshContacts();
    }, [refreshContacts])
  );

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Safety</Text>
        <Text style={styles.headerSub}>Everything that keeps tonight predictable.</Text>
      </View>

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Risk Card */}
        <Pressable onPress={onRiskZone} accessibilityRole="button" accessibilityLabel="View Risk Zone Prediction">
        <Card style={styles.riskCard}>
          {risk.status === "ready" && !risk.insufficient ? (
            <>
              <RiskDial score={risk.score} tone={levelTone(risk.level)} />
              <View style={styles.riskTextWrap}>
                <Badge tone={levelTone(risk.level) === "warning" ? "warning" : "success"}>{RISK_LABELS[risk.level]}</Badge>
                <Text style={styles.riskHeading}>
                  {risk.level === "LOW" ? "This area looks calm right now" : "Prefer lit, busy roads"}
                </Text>
                {risk.reasons.length ? <Text style={styles.riskNote}>{risk.reasons.join(" · ")}</Text> : null}
              </View>
            </>
          ) : (
            <View style={styles.riskTextWrap}>
              <Text style={styles.riskHeading}>
                {risk.status === "loading"
                  ? "Reading your area"
                  : risk.status === "ready"
                  ? "Not enough data for this area"
                  : "Area risk unavailable"}
              </Text>
              <Text style={styles.riskNote}>
                {risk.status === "unavailable"
                  ? risk.reason
                  : risk.status === "ready"
                  ? "We only show a score when enough community reports exist."
                  : ""}
              </Text>
            </View>
          )}
        </Card>
        </Pressable>

        {/* Safety Mode Banner */}
        <Pressable onPress={onSafetyMode} style={styles.safetyModeCard}>
          <LinearGradient colors={gradientBrand as unknown as [string, string, ...string[]]} style={styles.safetyModeIcon}>
            <ShieldCheck size={24} color={colors.primaryForeground} strokeWidth={2} />
          </LinearGradient>
          <View style={styles.safetyModeText}>
            <Text style={styles.safetyModeTitle}>Guarded Journey</Text>
            <Text style={styles.safetyModeSub}>We watch your route and step in if you drift.</Text>
          </View>
          <ChevronRight size={20} color={colors.mutedForeground} />
        </Pressable>

        {/* Zones to avoid */}
        <View style={styles.section}>
          <SectionHeader
            title="Zones to avoid nearby"
            action="Map"
            onAction={onRiskZone}
          />
          <Card style={styles.zonesCard}>
            {zones.map((z) => (
              <Pressable key={z.id} onPress={onRiskZone}>
              <ListItem
                icon={
                  <Flame
                    size={18}
                    color={z.level === "CRITICAL" ? colors.emergency : colors.warning}
                    strokeWidth={2}
                  />
                }
                title={z.name}
                subtitle={z.detail}
              />
              </Pressable>
            ))}
            {zones.length === 0 ? <ListItem title={zonesNote ?? "Checking your area"} /> : null}
          </Card>
        </View>

        {/* Safe places horizontal scroll */}
        <View style={styles.section}>
          <SectionHeader title="Safe places nearby" action="See all" />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.horizontalScroll}>
            {(helpPlaces ?? []).map((p) => (
              <Pressable key={p.id} onPress={onNearby} style={styles.placeCard}>
                <View style={styles.placeIconWrap}>
                  {p.kind === "hospital" ? (
                    <Hospital size={18} color={colors.primary} strokeWidth={2} />
                  ) : (
                    <ShieldCheck size={18} color={colors.primary} strokeWidth={2} />
                  )}
                </View>
                <Text style={styles.placeName}>{p.name}</Text>
                <Text style={styles.placeDetail}>{p.distance}{p.open === undefined ? "" : p.open ? " · Open now" : " · Closed"}</Text>
              </Pressable>
            ))}
          </ScrollView>
          {helpPlaces !== null && helpPlaces.length === 0 ? (
            <Text style={styles.riskNote}>No nearby help found. Open Nearby help to search again.</Text>
          ) : null}
        </View>

        {/* Quick Links */}
        <View style={[styles.section, styles.linksRow]}>
          <Pressable onPress={onSafeRoute} style={styles.linkCard}>
            <RouteIcon size={22} color={colors.primary} strokeWidth={2} />
            <Text style={styles.linkTitle}>Route Planner</Text>
            <Text style={styles.linkSub}>Plan the lit way home</Text>
          </Pressable>
          <Pressable onPress={onNearby} style={styles.linkCard}>
            <MapPinned size={22} color={colors.primary} strokeWidth={2} />
            <Text style={styles.linkTitle}>Nearby help</Text>
            <Text style={styles.linkSub}>Police, hospitals, NGOs</Text>
          </Pressable>
        </View>

        {/* Emergency Contacts */}
        <View style={styles.section}>
          <SectionHeader title="Emergency contacts" action="Manage" />
          <Card style={styles.contactsCard}>
            {emergencyContacts.map((c) => (
              <ListItem
                key={c.id}
                onPress={onContacts}
                icon={<Text style={styles.contactInitials}>{c.initials || c.name.substring(0, 2).toUpperCase()}</Text>}
                title={c.name}
                subtitle={`${formatRelationLabel(c.relation)} · ${c.phone}`}
              />
            ))}
            <ListItem
              onPress={onContacts}
              icon={<Users size={18} color={colors.primary} strokeWidth={2} />}
              title="Add a contact"
              subtitle="Up to 5 people"
            />
          </Card>
        </View>

        {/* Safety Tips */}
        <View style={styles.section}>
          <SectionHeader title="Safety tips" action="All tips" />
          <View style={styles.tipsList}>
            {SAFETY_TIPS.map((t) => (
              <Card key={t.id} style={styles.tipCard}>
                <View style={styles.tipIconWrap}>
                  <Lightbulb size={18} color={colors.primary} strokeWidth={2} />
                </View>
                <View style={styles.tipTextWrap}>
                  <Text style={styles.tipTitle}>{t.title}</Text>
                  <Text style={styles.tipBody}>{t.body}</Text>
                  <Text style={styles.tipMinutes}>{t.minutes} min read</Text>
                </View>
              </Card>
            ))}
          </View>
        </View>
      </ScrollView>

      <BottomNav active="safety" onSelect={onTab} onAssistant={onAssistant} onSos={onSos} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  header: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 12 },
  headerTitle: { fontSize: 28, fontWeight: "700", color: colors.foreground, letterSpacing: -0.3 },
  headerSub: { fontSize: 15, color: colors.mutedForeground, marginTop: 4 },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 20, paddingBottom: 24 },
  riskCard: { flexDirection: "row", alignItems: "center", gap: 16, padding: 16, marginBottom: 16 },
  dialContainer: { width: 110, height: 110, alignItems: "center", justifyContent: "center" },
  dialRing: { width: 110, height: 110, borderRadius: 55, borderWidth: 8, alignItems: "center", justifyContent: "center" },
  dialCore: { width: 90, height: 90, borderRadius: 45, borderWidth: 4, alignItems: "center", justifyContent: "center" },
  dialScoreText: { fontSize: 26, fontWeight: "700", color: colors.foreground },
  dialScoreLabel: { fontSize: 11, color: colors.mutedForeground },
  riskTextWrap: { flex: 1, gap: 6 },
  riskHeading: { fontSize: 16, fontWeight: "600", color: colors.foreground, lineHeight: 20 },
  riskNote: { fontSize: 13, color: colors.mutedForeground },
  safetyModeCard: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: `${colors.primary}10`,
    borderWidth: 1,
    borderColor: `${colors.primary}30`,
    borderRadius: radii.xl2,
    padding: 16,
    gap: 12,
    marginBottom: 24,
  },
  safetyModeIcon: { width: 48, height: 48, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  safetyModeText: { flex: 1 },
  safetyModeTitle: { fontSize: 17, fontWeight: "700", color: colors.foreground },
  safetyModeSub: { fontSize: 13, color: colors.mutedForeground, marginTop: 2 },
  section: { marginBottom: 24 },
  zonesCard: { padding: 8 },
  horizontalScroll: { gap: 12 },
  placeCard: {
    width: 200,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    padding: 14,
    gap: 6,
  },
  placeIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  placeName: { fontSize: 15, fontWeight: "600", color: colors.foreground },
  placeDetail: { fontSize: 12, color: colors.mutedForeground },
  linksRow: { flexDirection: "row", gap: 12 },
  linkCard: {
    flex: 1,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    padding: 16,
    gap: 6,
  },
  linkTitle: { fontSize: 15, fontWeight: "600", color: colors.foreground, marginTop: 4 },
  linkSub: { fontSize: 12, color: colors.mutedForeground },
  contactsCard: { padding: 8 },
  contactInitials: { fontSize: 14, fontWeight: "700", color: colors.foreground },
  tipsList: { gap: 10 },
  tipCard: { flexDirection: "row", alignItems: "flex-start", gap: 12, padding: 14 },
  tipIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: `${colors.primary}15`,
    alignItems: "center",
    justifyContent: "center",
  },
  tipTextWrap: { flex: 1 },
  tipTitle: { fontSize: 15, fontWeight: "600", color: colors.foreground },
  tipBody: { fontSize: 13, color: colors.mutedForeground, marginTop: 4, lineHeight: 18 },
  tipMinutes: { fontSize: 11, color: `${colors.mutedForeground}90`, marginTop: 6 },
});

