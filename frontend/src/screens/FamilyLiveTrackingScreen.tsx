import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, Text, StyleSheet, Pressable, Share } from "react-native";
import { ArrowLeft, AlertTriangle, WifiOff } from "lucide-react-native";
import { colors } from "../theme/tokens";
import { LiveTrackingMapView, LatLng } from "../components/app/LiveTrackingMapView";
import { TripSheet } from "../components/app/live/TripSheet";
import { TripBody, TripHeader, type SharedWithPerson, type TripViewModel } from "../components/app/live/TripPanel";
import {
  buildPillText,
  buildStatusLine,
  computeTripMode,
  haversineKm,
  routeProgressPercent,
} from "../components/app/live/tripFormat";
import { getLiveLocation, stopLiveLocationSharing } from "../services/liveLocationSharing";
import { locationService } from "../modules/location/services/locationService";
import { getShareUrl } from "../services/trackingLinkService";

export function FamilyLiveTrackingScreen({
  sessionId,
  destinationName,
  destinationLat,
  destinationLng,
  role = "viewer",
  sharedWith = [],
  onBack,
  onEmergencyAlert,
}: {
  sessionId?: string;
  destinationName?: string;
  destinationLat?: number;
  destinationLng?: number;
  /** "sender" is the person sharing (Sharing with + Stop sharing); "viewer" watches a link. */
  role?: "viewer" | "sender";
  sharedWith?: SharedWithPerson[];
  onBack?: () => void;
  onEmergencyAlert?: () => void;
}) {
  const [userName, setUserName] = useState("");
  const [userLocation, setUserLocation] = useState<LatLng | null>(null);
  const [origin, setOrigin] = useState<LatLng | null>(null);
  const [batteryLevel, setBatteryLevel] = useState<number | null>(null);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [isLiveActive, setIsLiveActive] = useState(true);
  const [signalLost, setSignalLost] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [speedKmh, setSpeedKmh] = useState<number | null>(null);
  const [isSos, setIsSos] = useState(false);
  const prevFix = useRef<{ lat: number; lng: number; at: number } | null>(null);
  // A destination exists only when the caller really has one (no demo defaults).
  const destinationLocation: LatLng | null = useMemo(
    () =>
      typeof destinationLat === "number" && typeof destinationLng === "number"
        ? { lat: destinationLat, lng: destinationLng }
        : null,
    [destinationLat, destinationLng]
  );

  // Poll the live snapshot (GET /api/v1/tracking/live/{id}) every 4 s.
  useEffect(() => {
    if (stopped || !sessionId) return;
    let alive = true;
    const fetchLiveFeed = async () => {
      const data = await getLiveLocation(sessionId);
      if (!alive) return;
      if (data && typeof data.lat === "number" && typeof data.lng === "number") {
        setSignalLost(false);
        setUserName(data.userName || "User");
        setIsSos(Boolean(data.isSos));
        setUserLocation({ lat: data.lat, lng: data.lng });
        setOrigin((o) => o ?? { lat: data.lat, lng: data.lng });
        setBatteryLevel(typeof data.batteryLevel === "number" ? data.batteryLevel : null);
        setIsLiveActive(data.active);
        const at = data.updatedAt || Date.now();
        setUpdatedAt(at);
        const prev = prevFix.current;
        if (prev && at > prev.at) {
          const km = haversineKm(prev, data);
          setSpeedKmh(km < 0.003 ? 0 : Math.min(200, km / ((at - prev.at) / 3_600_000)));
        }
        if (!prev || at > prev.at) prevFix.current = { lat: data.lat, lng: data.lng, at };
      } else {
        setSignalLost(true);
      }
    };
    void fetchLiveFeed();
    const interval = setInterval(fetchLiveFeed, 4000);
    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [sessionId, stopped]);

  // 1 s clock so "updated Ns ago" and stale detection stay fresh between polls.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const handleStopLiveTracking = useCallback(async () => {
    setStopped(true);
    setIsLiveActive(false);
    if (sessionId) await stopLiveLocationSharing(sessionId);
  }, [sessionId]);

  const handleShareTrackingLink = useCallback(async () => {
    if (!sessionId) return;
    try {
      const trackingUrl = await getShareUrl(sessionId);
      const who = userName ? `${userName} is` : "I am";
      const where = destinationName ? ` travelling to ${destinationName}` : " sharing a live location";
      await Share.share({
        message: `🛡️ Live Safety Tracking: ${who}${where}. Track live location on map: ${trackingUrl}`,
      });
    } catch {
      /* ignore */
    }
  }, [sessionId, userName, destinationName]);

  const vm: TripViewModel = useMemo(() => {
    const distKm = userLocation && destinationLocation
      ? locationService.calculateDistanceKm(userLocation.lat, userLocation.lng, destinationLocation.lat, destinationLocation.lng)
      : null;
    const mode = computeTripMode({ hasFix: !!userLocation, active: isLiveActive, updatedAt, distanceKm: distKm }, now);
    let eta: number | null = null;
    if (distKm != null) {
      eta = speedKmh != null && speedKmh >= 3 ? Math.max(1, Math.round((distKm / speedKmh) * 60)) : locationService.calculateETA(distKm, 15);
    }
    const age = updatedAt ? now - updatedAt : 0;
    const total = origin && destinationLocation ? haversineKm(origin, destinationLocation) : null;
    return {
      name: userName || "Someone",
      mode,
      isSos,
      statusLine: buildStatusLine({ mode, etaMinutes: eta, distanceKm: distKm, ageMs: age, now }),
      pillText: buildPillText(mode, age),
      destinationName: destinationName ?? "",
      progressPercent: routeProgressPercent(distKm, total, mode),
      batteryLevel,
      speedKmh,
      lat: userLocation?.lat,
      lng: userLocation?.lng,
    };
  }, [userLocation, isLiveActive, updatedAt, now, speedKmh, origin, destinationLocation, destinationName, userName, batteryLevel, isSos]);

  const mapLocation = userLocation ?? destinationLocation;

  // No real session to show: never fall back to a demo session.
  if (!sessionId) {
    return (
      <View style={[styles.screen, styles.emptyWrap]}>
        {onBack ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Go back" onPress={onBack} style={styles.backBtn}>
            <ArrowLeft size={22} color={colors.foreground} />
          </Pressable>
        ) : null}
        <Text style={styles.emptyTitle}>No live session</Text>
        <Text style={styles.emptySub}>
          Start sharing from Safe Route (or open a tracking link) to watch a live location here.
        </Text>
      </View>
    );
  }
  const initials = userName ? userName.split(" ").map((n) => n[0]).join("").slice(0, 2) : "?";

  return (
    <View style={styles.screen}>
      <View style={StyleSheet.absoluteFill}>
        {mapLocation ? (
          <LiveTrackingMapView
            userLocation={mapLocation}
            destination={destinationLocation ?? undefined}
            origin={origin ?? undefined}
            isFamilyView={role === "viewer"}
            userAvatarInitials={initials}
            height="100%"
            isFullScreen
          />
        ) : (
          <View style={styles.emptyWrap}>
            <Text style={styles.emptyTitle}>Waiting for the first location</Text>
            <Text style={styles.emptySub}>The map appears as soon as the sender's phone reports a position.</Text>
          </View>
        )}
      </View>

      {onBack ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Go back" onPress={onBack} style={styles.backBtn}>
          <ArrowLeft size={22} color={colors.foreground} />
        </Pressable>
      ) : null}

      {signalLost ? (
        <View style={styles.signalBanner} accessibilityRole="alert">
          <WifiOff size={16} color="#fff" />
          <Text style={styles.signalText}>
            {updatedAt
              ? `Location signal lost — last seen at ${new Date(updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
              : "Location signal lost — waiting for the first update"}
          </Text>
        </View>
      ) : null}

      <TripSheet header={<TripHeader vm={vm} />} sos={vm.isSos} collapsedHeight={vm.isSos ? 290 : 190} initialSnap="collapsed">
        <TripBody
          vm={vm}
          role={role}
          sharedWith={sharedWith}
          onShareLink={handleShareTrackingLink}
          onStopSharing={handleStopLiveTracking}
        />
        {onEmergencyAlert ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Trigger emergency assistance"
            onPress={onEmergencyAlert}
            style={styles.emergencyCard}
          >
            <AlertTriangle size={20} color="#EF4444" />
            <View style={{ flex: 1 }}>
              <Text style={styles.emergencyTitle}>Trigger Emergency Assistance</Text>
              <Text style={styles.emergencySub}>Alert emergency contacts and dispatch police immediately</Text>
            </View>
          </Pressable>
        ) : null}
      </TripSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  emptyWrap: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 32 },
  emptyTitle: { fontSize: 18, fontWeight: "700", color: colors.foreground, textAlign: "center" },
  emptySub: { fontSize: 14, color: colors.mutedForeground, textAlign: "center", marginTop: 8 },
  backBtn: {
    position: "absolute",
    top: 48,
    left: 12,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.background,
    alignItems: "center",
    justifyContent: "center",
    elevation: 6,
    shadowColor: "#000",
    shadowOpacity: 0.25,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
  },
  signalBanner: {
    position: "absolute",
    top: 48,
    left: 68,
    right: 12,
    minHeight: 44,
    borderRadius: 22,
    backgroundColor: "#B45309",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  signalText: { flex: 1, color: "#fff", fontSize: 12, fontWeight: "700" },
  emergencyCard: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#EF444415",
    borderWidth: 1,
    borderColor: "#EF444440",
    borderRadius: 16,
    padding: 14,
    gap: 12,
  },
  emergencyTitle: { fontSize: 14, fontWeight: "800", color: "#EF4444" },
  emergencySub: { fontSize: 12, color: colors.mutedForeground, marginTop: 2 },
});
