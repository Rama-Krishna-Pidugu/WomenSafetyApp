import React, { useCallback, useEffect, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
  Linking,
  ActivityIndicator,
  RefreshControl,
  Share,
} from "react-native";
import {
  Hospital,
  ShieldCheck,
  HeartHandshake,
  Navigation,
  PhoneCall,
  Map as MapIcon,
  List,
  MapPin,
  Ambulance,
  Bus,
  Building2,
  Share2,
  Star,
  LocateOff,
  WifiOff,
} from "lucide-react-native";
import { colors, radii } from "../theme/tokens";
import { Card } from "../components/ds/Card";
import { Chip } from "../components/ds/Chip";
import { NavBar } from "../components/ds/NavBar";
import {
  LiveTrackingMapView,
  LatLng,
  SafeSpotMarker,
} from "../components/app/LiveTrackingMapView";
import {
  emergencyServicesService,
  EmergencyServiceCategory,
  NormalizedEmergencyService,
  INDIA_HELPLINES,
} from "../services/emergency";
import { locationService } from "../modules/location/services/locationService";
import {
  getSafeSpots,
  addSafeSpot,
  removeSafeSpot,
  SavedSafeSpot,
} from "../modules/location/services/safeSpotsStore";

export type NearbyState = "list" | "map" | "loading";

type LocationStatus = "checking" | "ready" | "denied" | "unavailable";

const CATEGORY_CHIPS: Array<{ id: "ALL" | EmergencyServiceCategory; label: string }> = [
  { id: "ALL", label: "All" },
  { id: "POLICE", label: "Police" },
  { id: "HOSPITAL", label: "Hospitals" },
  { id: "AMBULANCE", label: "Ambulance" },
  { id: "WOMEN_SUPPORT", label: "Women Support" },
  { id: "NGO", label: "NGOs" },
  { id: "PUBLIC_TRANSPORT", label: "Transport" },
];

const RADIUS_OPTIONS: Array<{ meters: number; label: string }> = [
  { meters: 1000, label: "1 km" },
  { meters: 2000, label: "2 km" },
  { meters: 5000, label: "5 km" },
  { meters: 10000, label: "10 km" },
];

const DEBOUNCE_MS = 350;

function mapsUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
}

function firstPhone(phone?: string): string | undefined {
  if (!phone) return undefined;
  const first = phone.split(/[;,/]/)[0];
  const clean = first.replace(/[^0-9+]/g, "");
  return clean.length >= 3 ? clean : undefined;
}

export function NearbyHelpScreen({
  state: initialState = "list",
  onBack,
}: {
  state?: NearbyState;
  onBack?: () => void;
  onNavigateHome?: () => void;
  onNavigateMap?: () => void;
}) {
  const [view, setView] = useState<"list" | "map">(initialState === "map" ? "map" : "list");
  const [selectedCategory, setSelectedCategory] = useState<EmergencyServiceCategory | "ALL">("ALL");
  const [radiusMeters, setRadiusMeters] = useState(5000);
  const [openNowOnly, setOpenNowOnly] = useState(false);
  const [userLocation, setUserLocation] = useState<LatLng | null>(null);
  const [locationStatus, setLocationStatus] = useState<LocationStatus>("checking");
  const [services, setServices] = useState<NormalizedEmergencyService[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [savedSpots, setSavedSpots] = useState<SavedSafeSpot[]>([]);
  const requestIdRef = useRef(0);
  const insets = useSafeAreaInsets();

  const acquireLocation = useCallback(async () => {
    const granted = await locationService.requestPermissions();
    console.log("[NearbyHelp] Permission granted:", granted);

    if (!granted) {
      setUserLocation(null);
      setLocationStatus("denied");
      return;
    }

    const loc = await locationService.getCurrentLocation();
    console.log("[NearbyHelp] GPS result:", JSON.stringify(loc));

    if (loc?.coordinates) {
      console.log("[NearbyHelp] Coordinates:", loc.coordinates.latitude, loc.coordinates.longitude);
      setUserLocation({
        lat: loc.coordinates.latitude,
        lng: loc.coordinates.longitude,
      });
      setLocationStatus("ready");
    } else {
      console.warn("[NearbyHelp] No GPS coordinates returned");
      setUserLocation(null);
      setLocationStatus("unavailable");
    }
  }, []);

  useEffect(() => {
    acquireLocation();
    getSafeSpots().then(setSavedSpots);
  }, [acquireLocation]);

  const loadServices = useCallback(
    async (force = false) => {
      if (!userLocation) return;
      const requestId = ++requestIdRef.current;
      if (force) setRefreshing(true);
      else setLoading(true);
      setError(null);

      try {
        const result = await emergencyServicesService.search({
          latitude: userLocation.lat,
          longitude: userLocation.lng,
          radiusMeters,
          category: selectedCategory === "ALL" ? undefined : selectedCategory,
          forceRefresh: force,
        });
        if (requestId !== requestIdRef.current) return;
        setServices(result.services);
        setStale(result.stale);
      } catch (err) {
        if (requestId !== requestIdRef.current) return;
        console.warn("[NearbyHelpScreen] Failed to load services:", err);
        setServices([]);
        setStale(false);
        setError(
          "Could not reach the map data service. Check your internet connection and try again."
        );
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [userLocation, radiusMeters, selectedCategory]
  );

  // Debounced so quickly switching chips/radius does not hammer the shared Overpass service.
  useEffect(() => {
    if (locationStatus !== "ready" || !userLocation) return;
    setLoading(true);
    const timer = setTimeout(() => {
      loadServices(false);
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [locationStatus, userLocation, radiusMeters, selectedCategory, loadServices]);

  const handleCall = (phone?: string) => {
    const number = firstPhone(phone);
    if (!number) return;
    Linking.openURL(`tel:${number}`).catch((err) =>
      console.warn("[NearbyHelpScreen] Dialer error:", err)
    );
  };

  const handleDirections = (lat: number, lng: number) => {
    Linking.openURL(mapsUrl(lat, lng)).catch((err) =>
      console.warn("[NearbyHelpScreen] Map directions error:", err)
    );
  };

  const handleShare = (item: { name: string; latitude: number; longitude: number; address?: string }) => {
    const message =
      `I'm heading to ${item.name}${item.address ? ` (${item.address})` : ""}. ` +
      `Location: https://www.google.com/maps/search/?api=1&query=${item.latitude},${item.longitude}` +
      (userLocation
        ? `\nMy current location: https://www.google.com/maps/search/?api=1&query=${userLocation.lat},${userLocation.lng}`
        : "");
    Share.share({ message }).catch((err) => console.warn("[NearbyHelpScreen] Share error:", err));
  };

  const isSaved = (id: string) => savedSpots.some((s) => s.id === id);

  const toggleSafeSpot = async (item: NormalizedEmergencyService) => {
    const next = isSaved(item.id)
      ? await removeSafeSpot(item.id)
      : await addSafeSpot({
          id: item.id,
          name: item.name,
          category: item.type,
          latitude: item.latitude,
          longitude: item.longitude,
          address: item.address,
          phone: item.phone,
        });
    setSavedSpots(next);
  };

  const getCategoryIcon = (type: EmergencyServiceCategory) => {
    switch (type) {
      case "POLICE":
        return <ShieldCheck size={18} color={colors.primary} />;
      case "HOSPITAL":
        return <Hospital size={18} color={colors.emergency} />;
      case "AMBULANCE":
        return <Ambulance size={18} color={colors.emergency} />;
      case "WOMEN_SUPPORT":
        return <HeartHandshake size={18} color={colors.primary} />;
      case "NGO":
        return <Building2 size={18} color={colors.accent} />;
      case "PUBLIC_TRANSPORT":
        return <Bus size={18} color={colors.mutedForeground} />;
    }
  };

  const visibleServices = openNowOnly ? services.filter((s) => s.isOpen === true) : services;

  const safeSpotMarkers: SafeSpotMarker[] = visibleServices.map((s) => ({
    id: s.id,
    name: s.name,
    type: s.type === "POLICE" ? "police" : s.type === "HOSPITAL" ? "hospital" : "shelter",
    lat: s.latitude,
    lng: s.longitude,
    phone: s.phone,
  }));

  const needsLocation = locationStatus === "denied" || locationStatus === "unavailable";

  const locationPrompt = (
    <Card style={styles.emptyCard}>
      <LocateOff size={28} color={colors.mutedForeground} />
      <Text style={styles.emptyCardTitle}>
        {locationStatus === "denied" ? "Location is turned off" : "Can't get your location"}
      </Text>
      <Text style={styles.emptyCardSub}>
        {locationStatus === "denied"
          ? "Allow location access to find police, hospitals and support near you. The helplines above work without it."
          : "Move to an open area or turn on GPS, then try again. The helplines above work without it."}
      </Text>
      <View style={styles.serviceActionsRowPlain}>
        <Pressable
          onPress={acquireLocation}
          style={styles.actionBtnPrimary}
          accessibilityLabel="Enable location"
        >
          <Text style={styles.actionBtnPrimaryText}>Enable location</Text>
        </Pressable>
        <Pressable
          onPress={() => Linking.openSettings().catch(() => undefined)}
          style={styles.actionBtnSecondary}
          accessibilityLabel="Open settings"
        >
          <Text style={styles.actionBtnSecondaryText}>Open settings</Text>
        </Pressable>
      </View>
    </Card>
  );

  const renderServiceCard = (item: NormalizedEmergencyService) => {
    const openLabel =
      item.metadata?.openingHours === "24/7"
        ? " · Open 24/7"
        : item.isOpen === true
        ? " · Open now"
        : item.isOpen === false
        ? " · Closed now"
        : "";
    return (
      <Card key={item.id} style={styles.serviceCard}>
        <View style={styles.serviceCardTopRow}>
          <View style={styles.serviceIconCircle}>{getCategoryIcon(item.type)}</View>
          <View style={styles.serviceInfoWrap}>
            <Text style={styles.serviceName}>{item.name}</Text>
            {item.address ? (
              <Text style={styles.serviceAddress} numberOfLines={2}>
                {item.address}
              </Text>
            ) : null}
            <Text style={styles.serviceDistance}>
              {item.distanceKm.toFixed(1)} km away
              {openLabel}
            </Text>
          </View>
        </View>

        <View style={styles.serviceActionsRow}>
          <Pressable
            onPress={() => toggleSafeSpot(item)}
            style={styles.actionBtnSecondary}
            accessibilityLabel={isSaved(item.id) ? "Remove safe spot" : "Mark as safe spot"}
          >
            <Star
              size={14}
              color={isSaved(item.id) ? colors.primary : colors.foreground}
              fill={isSaved(item.id) ? colors.primary : "none"}
            />
          </Pressable>
          <Pressable
            onPress={() => handleShare(item)}
            style={styles.actionBtnSecondary}
            accessibilityLabel="Share location"
          >
            <Share2 size={14} color={colors.foreground} />
          </Pressable>
          <Pressable
            onPress={() => handleDirections(item.latitude, item.longitude)}
            style={styles.actionBtnSecondary}
            accessibilityLabel="Get Directions"
          >
            <Navigation size={14} color={colors.foreground} />
            <Text style={styles.actionBtnSecondaryText}>Directions</Text>
          </Pressable>

          {firstPhone(item.phone) ? (
            <Pressable
              onPress={() => handleCall(item.phone)}
              style={styles.actionBtnPrimary}
              accessibilityLabel="Call Service"
            >
              <PhoneCall size={14} color={colors.primaryForeground} />
              <Text style={styles.actionBtnPrimaryText}>Call</Text>
            </Pressable>
          ) : null}
        </View>
      </Card>
    );
  };

  const renderResults = () => {
    if (needsLocation) return locationPrompt;
    if (locationStatus === "checking") {
      return (
        <View style={styles.loadingIndicator}>
          <ActivityIndicator size="small" color={colors.primary} />
          <Text style={styles.loadingIndicatorText}>Getting your location...</Text>
        </View>
      );
    }
    if (error && !loading) {
      return (
        <Card style={styles.emptyCard}>
          <WifiOff size={28} color={colors.mutedForeground} />
          <Text style={styles.emptyCardTitle}>Couldn't load nearby help</Text>
          <Text style={styles.emptyCardSub}>{error}</Text>
          <Pressable
            onPress={() => loadServices(true)}
            style={styles.actionBtnPrimary}
            accessibilityLabel="Retry"
          >
            <Text style={styles.actionBtnPrimaryText}>Try again</Text>
          </Pressable>
        </Card>
      );
    }
    if (visibleServices.length === 0 && !loading) {
      return (
        <Card style={styles.emptyCard}>
          <MapPin size={28} color={colors.mutedForeground} />
          <Text style={styles.emptyCardTitle}>No services found</Text>
          <Text style={styles.emptyCardSub}>
            {openNowOnly
              ? "Nothing confirmed open right now. Turn off \"Open now\" or widen the search radius."
              : "OpenStreetMap has nothing listed within this radius. Try a wider radius or call a helpline above."}
          </Text>
        </Card>
      );
    }
    return <View style={styles.servicesList}>{visibleServices.map(renderServiceCard)}</View>;
  };

  return (
    <View style={styles.screen}>
      <View style={{ paddingTop: insets.top }}>
        <NavBar
          title="Nearby help"
          onBack={onBack}
          action={
            <Pressable
              onPress={() => setView(view === "map" ? "list" : "map")}
              accessibilityLabel="Toggle view"
              style={styles.toggleBtn}
            >
              {view === "map" ? (
                <List size={18} color={colors.foreground} />
              ) : (
                <MapIcon size={18} color={colors.foreground} />
              )}
            </Pressable>
          }
        />
      </View>
      <View style={styles.filtersRow}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filtersScroll}>
          {CATEGORY_CHIPS.map((f) => (
            <Chip
              key={f.id}
              active={selectedCategory === f.id}
              onPress={() => setSelectedCategory(f.id)}
            >
              {f.label}
            </Chip>
          ))}
        </ScrollView>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={[styles.filtersScroll, { marginTop: 8 }]}
        >
          {RADIUS_OPTIONS.map((r) => (
            <Chip
              key={r.meters}
              active={radiusMeters === r.meters}
              onPress={() => setRadiusMeters(r.meters)}
            >
              {r.label}
            </Chip>
          ))}
          <Chip active={openNowOnly} onPress={() => setOpenNowOnly(!openNowOnly)}>
            Open now
          </Chip>
        </ScrollView>
      </View>

      {view === "map" ? (
        <View style={styles.mapContainer}>
          {userLocation && locationStatus === "ready" ? (
            <LiveTrackingMapView
              userLocation={userLocation}
              safeSpots={safeSpotMarkers}
              isFullScreen={true}
            />
          ) : (
            <View style={styles.mapPlaceholder}>{needsLocation ? locationPrompt : null}</View>
          )}
          {visibleServices[0] && locationStatus === "ready" && (
            <Card style={styles.mapBottomCard}>
              <View style={styles.placeIconWrap}>{getCategoryIcon(visibleServices[0].type)}</View>
              <View style={styles.placeTextWrap}>
                <Text style={styles.placeTitle} numberOfLines={1}>
                  {visibleServices[0].name}
                </Text>
                <Text style={styles.placeDetail}>
                  {visibleServices[0].distanceKm.toFixed(1)} km · {visibleServices[0].address || "OpenStreetMap listing"}
                </Text>
              </View>
              <Pressable
                onPress={() => handleDirections(visibleServices[0].latitude, visibleServices[0].longitude)}
                style={styles.mapNavCircle}
                accessibilityLabel="Get directions"
              >
                <Navigation size={18} color={colors.primaryForeground} />
              </Pressable>
            </Card>
          )}
        </View>
      ) : (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => (locationStatus === "ready" ? loadServices(true) : acquireLocation())}
            />
          }
        >
          <Text style={styles.sectionHeading}>DIRECT HELPLINES</Text>
          <View style={styles.hotlinesGrid}>
            {INDIA_HELPLINES.map((h) => (
              <Card key={h.id} style={styles.hotlineCard}>
                <Text style={styles.hotlineLabel} numberOfLines={2}>
                  {h.label}
                </Text>
                <Text style={styles.hotlineNumber}>{h.number}</Text>
                <Text style={styles.hotlineTag} numberOfLines={2}>
                  {h.tag}
                </Text>
                <Pressable
                  onPress={() => handleCall(h.number)}
                  style={styles.callHotlineBtn}
                  accessibilityLabel={`Call ${h.label} ${h.number}`}
                >
                  <PhoneCall size={14} color={colors.emergencyForeground} />
                  <Text style={styles.callHotlineBtnText}>Call {h.number}</Text>
                </Pressable>
              </Card>
            ))}
          </View>

          {savedSpots.length > 0 ? (
            <>
              <Text style={styles.sectionHeading}>MY SAFE SPOTS</Text>
              <View style={styles.servicesList}>
                {savedSpots.map((spot) => (
                  <Card key={spot.id} style={styles.serviceCard}>
                    <Text style={styles.serviceName}>{spot.name}</Text>
                    {spot.address ? <Text style={styles.serviceAddress}>{spot.address}</Text> : null}
                    <View style={styles.serviceActionsRow}>
                      <Pressable
                        onPress={async () => setSavedSpots(await removeSafeSpot(spot.id))}
                        style={styles.actionBtnSecondary}
                        accessibilityLabel={`Remove safe spot ${spot.name}`}
                      >
                        <Text style={styles.actionBtnSecondaryText}>Remove</Text>
                      </Pressable>
                      <Pressable
                        onPress={() => handleDirections(spot.latitude, spot.longitude)}
                        style={styles.actionBtnSecondary}
                        accessibilityLabel={`Directions to ${spot.name}`}
                      >
                        <Navigation size={14} color={colors.foreground} />
                        <Text style={styles.actionBtnSecondaryText}>Directions</Text>
                      </Pressable>
                    </View>
                  </Card>
                ))}
              </View>
            </>
          ) : null}

          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionHeading}>
              NEARBY LOCATIONS{!loading && !needsLocation && !error ? ` (${visibleServices.length})` : ""}
            </Text>
            {loading && locationStatus === "ready" && (
              <View style={styles.loadingIndicator}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={styles.loadingIndicatorText}>Finding nearby help...</Text>
              </View>
            )}
          </View>

          {stale && !error ? (
            <Text style={styles.staleNote}>
              You appear to be offline. Showing your last saved results, which may be out of date.
            </Text>
          ) : null}

          {renderResults()}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  toggleBtn: {
    width: 36,
    height: 36,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  filtersRow: { paddingVertical: 10 },
  filtersScroll: { paddingHorizontal: 20, gap: 8 },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 20, paddingBottom: 32 },
  sectionHeading: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.mutedForeground,
    letterSpacing: 0.5,
    marginBottom: 8,
    marginTop: 12,
  },
  sectionHeaderRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 12,
    marginBottom: 8,
  },
  hotlinesGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
    marginBottom: 12,
  },
  hotlineCard: {
    width: "48%",
    flexGrow: 1,
    padding: 12,
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 6,
    minHeight: 130,
  },

  hotlineHeader: {
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 2,
  },

  hotlineLabel: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: "600",
    color: colors.mutedForeground,
  },

  hotlineNumber: {
    fontSize: 20,
    lineHeight: 24,
    fontWeight: "800",
    color: colors.emergency,
  },

  hotlineTag: {
    fontSize: 10,
    lineHeight: 14,
    color: colors.mutedForeground,
    marginVertical: 2,
  },

  callHotlineBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    backgroundColor: colors.emergency,
    paddingVertical: 8,
    borderRadius: radii.sm,
    marginTop: "auto",
  },

  callHotlineBtnText: {
    fontSize: 11,
    fontWeight: "700",
    color: colors.emergencyForeground,
  },
  servicesList: { gap: 10 },
  serviceCard: {
    padding: 14,
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 10,
  },

  serviceCardTopRow: {
    flexDirection: "row",
    gap: 12,
    alignItems: "flex-start",
  },
  serviceIconCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: `${colors.primary}15`,
    alignItems: "center",
    justifyContent: "center",
  },
  serviceInfoWrap: { flex: 1 },
  serviceName: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "700",
    color: colors.foreground,
  },

  serviceAddress: {
    fontSize: 12,
    lineHeight: 16,
    color: colors.mutedForeground,
    marginTop: 2,
  },

  serviceDistance: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "600",
    color: colors.primary,
    marginTop: 3,
  },

  serviceActionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: 8,
  },
  actionBtnSecondary: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },

  actionBtnSecondaryText: {
    fontSize: 12,
    fontWeight: "600",
    color: colors.foreground,
  },

  actionBtnPrimary: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radii.md,
    backgroundColor: colors.primary,
  },
  actionBtnPrimaryText: { fontSize: 12, fontWeight: "600", color: colors.primaryForeground },
    emptyCard: {
      paddingVertical: 28,
      paddingHorizontal: 24,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 8,
    },

    emptyCardTitle: {
      fontSize: 15,
      fontWeight: "700",
      color: colors.foreground,
      textAlign: "center",
    },

    emptyCardSub: {
      fontSize: 12,
      lineHeight: 18,
      color: colors.mutedForeground,
      textAlign: "center",
      maxWidth: 300,
    },
  mapContainer: { flex: 1, position: "relative" },
  mapPlaceholder: { flex: 1, padding: 20, justifyContent: "center" },
  serviceActionsRowPlain: { flexDirection: "row", gap: 8, marginTop: 6 },
  staleNote: { fontSize: 12, lineHeight: 17, color: colors.mutedForeground, marginBottom: 8 },
  mapBottomCard: {
    position: "absolute",
    bottom: 24,
    left: 20,
    right: 20,
    flexDirection: "row",
    alignItems: "center",
    padding: 14,
    borderRadius: radii.xl,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 12,
  },
  placeIconWrap: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: `${colors.primary}15`,
    alignItems: "center",
    justifyContent: "center",
  },
  placeTextWrap: { flex: 1 },
  placeTitle: { fontSize: 15, fontWeight: "700", color: colors.foreground },
  placeDetail: { fontSize: 12, color: colors.mutedForeground, marginTop: 2 },
  mapNavCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
    loadingIndicator: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },

    loadingIndicatorText: {
      fontSize: 11,
      color: colors.mutedForeground,
    },
});
