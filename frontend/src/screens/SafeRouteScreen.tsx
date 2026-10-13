import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  View,
  Text,
  Pressable,
  ScrollView,
  StyleSheet,
  Linking,
  Alert,
  Platform,
  TextInput,
  ActivityIndicator,
} from "react-native";
import {
  Clock,
  MapPin,
  Navigation,
  Search,
  ShieldCheck,
  TriangleAlert,
  Users,
  Radio,
  Square,
  MessageSquare,
  CheckCircle2,
  Sliders,
  Building2,
  Ambulance,
  Shield,
  LocateFixed,
  X,
  AlertCircle,
  RotateCcw,
  Siren,
} from "lucide-react-native";
import { colors, radii } from "../theme/tokens";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppButton } from "../components/ds/AppButton";
import { Badge } from "../components/ds/Badge";
import { NavBar } from "../components/ds/NavBar";
import { LiveTrackingMapView, LatLng, RoutePolyline, SafeSpotMarker } from "../components/app/LiveTrackingMapView";
import { GeofenceSettingsModal, GeofenceConfig } from "../components/app/GeofenceSettingsModal";
import { MapPicker } from "../components/app/MapPicker";
import { locationService } from "../modules/location/services/locationService";
import {
  safeRouteService,
  NearbySafePlace,
  PlacesSource,
  SafePlaceKind,
  SafeRouteOption,
} from "../modules/location/services/safeRouteService";
import {
  searchDestinations,
  getRecentDestinations,
  rememberDestination,
  reverseGeocodeOsm,
} from "../modules/safetyMode/services/placeSearchService";
import type { JourneyDestination } from "../modules/safetyMode/types/journey.types";
import { contactStorageService } from "../services/contactStorageService";
import { sendSilentSms } from "../services/sosNativeService";
import { startLiveLocationSharing, stopLiveLocationSharing } from "../services/liveLocationSharing";
import { generateTrackingSessionId, getShareUrl } from "../services/trackingLinkService";

export type SafeRouteState = "search" | "results" | "loading" | "navigating";

const RISK_TONE = {
  low: { label: "Low risk", tone: "success" as const },
  medium: { label: "Some risk", tone: "warning" as const },
  high: { label: "High risk", tone: "emergency" as const },
};

const KIND_LABELS: Record<SafePlaceKind, string> = {
  police: "Police Station",
  hospital: "Hospital",
  shelter: "Safe Shelter",
  pharmacy: "Pharmacy",
  fire_station: "Fire Station",
  atm: "ATM",
  store: "24/7 Store",
};

type RouteView = {
  id: string;
  label: string;
  detail: string;
  risk?: "low" | "medium" | "high";
  time: string;
  distance: string;
  points: Array<[number, number]>;
  score?: number;
};

export async function openGoogleMapsDirections(
  dest: { lat: number; lng: number; name?: string },
  origin?: { lat: number; lng: number }
): Promise<void> {
  const destCoords = `${dest.lat},${dest.lng}`;
  const originParam = origin ? `&origin=${origin.lat},${origin.lng}` : "";
  const universalUrl = `https://www.google.com/maps/dir/?api=1${originParam}&destination=${destCoords}&travelmode=driving`;

  if (Platform.OS === "android") {
    const androidIntent = `google.navigation:q=${destCoords}&mode=d`;
    try {
      const canOpenIntent = await Linking.canOpenURL(androidIntent);
      if (canOpenIntent) {
        await Linking.openURL(androidIntent);
        return;
      }
    } catch {
      // Fall through to universal URL
    }
  }

  try {
    const canOpen = await Linking.canOpenURL(universalUrl);
    if (canOpen) {
      await Linking.openURL(universalUrl);
    } else {
      await Linking.openURL(`https://maps.google.com/?daddr=${destCoords}`);
    }
  } catch {
    Alert.alert("Could not open Google Maps", "Please verify Google Maps or a supported web browser is installed.");
  }
}

export function SafeRouteScreen({
  state: initialState = "results",
  onBack,
  onStartNavigation: externalStartNav,
  onOpenFamilyTracking,
}: {
  state?: SafeRouteState;
  onBack?: () => void;
  onStartNavigation?: () => void;
  onOpenFamilyTracking?: (params: {
    sessionId: string;
    destinationName?: string;
    destinationLat?: number;
    destinationLng?: number;
  }) => void;
}) {
  const insets = useSafeAreaInsets();
  const [screenState, setScreenState] = useState<SafeRouteState>(initialState);
  const [pickedRouteId, setPickedRouteId] = useState<string | null>(null);
  const initialLoc = locationService.getLastKnownLocation?.()?.coordinates;
  const [userLocation, setUserLocation] = useState<LatLng>(
    initialLoc ? { lat: initialLoc.latitude, lng: initialLoc.longitude } : { lat: 12.9716, lng: 77.5946 }
  );
  const [hasGpsFix, setHasGpsFix] = useState<boolean>(!!initialLoc);
  // No destination is fabricated by default — this screen has no prop for a caller to pass
  // one in yet, so until real destination search exists, it stays null and the UI shows a
  // destination-agnostic live-sharing view instead of pretending the user picked somewhere.
  const [destination, setDestination] = useState<LatLng | null>(null);
  const [destinationName, setDestinationName] = useState<string | null>(null);
  const [distanceKm, setDistanceKm] = useState<number | null>(null);
  const [etaMinutes, setEtaMinutes] = useState<number | null>(null);
  const [isInsideGeofence, setIsInsideGeofence] = useState<boolean>(true);
  const [trackingSessionId, setTrackingSessionId] = useState<string | null>(null);

  // Safety & Geofence Settings State
  const [showGeofenceModal, setShowGeofenceModal] = useState(false);
  const [geofenceConfig, setGeofenceConfig] = useState<GeofenceConfig>({
    radiusMeters: 600,
    autoSendSms: true,
    voiceAlerts: true,
    showPolice: true,
    showHospitals: true,
    showShelters: true,
  });

  const [userAddress, setUserAddress] = useState<string>("");
  // Live OpenStreetMap facilities around the user (backend-proxied, device Overpass fallback)
  const [livePlaces, setLivePlaces] = useState<NearbySafePlace[]>([]);
  const [placesSource, setPlacesSource] = useState<PlacesSource | "loading">("loading");
  // Real OSRM road routes ranked by safety score; null while unavailable
  const [realRoutes, setRealRoutes] = useState<SafeRouteOption[] | null>(null);
  const [routesStatus, setRoutesStatus] = useState<"idle" | "loading" | "live" | "offline">("idle");
  const [selectedRefId, setSelectedRefId] = useState<string | null>(null);

  // Destination search & OpenStreetMap picker state
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<JourneyDestination[]>([]);
  const [recentDestinations, setRecentDestinations] = useState<JourneyDestination[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const searchRequestIdRef = useRef(0);

  // Load recent destinations when search screen is active
  useEffect(() => {
    if (screenState === "search") {
      let isAlive = true;
      getRecentDestinations()
        .then((items) => {
          if (isAlive) setRecentDestinations(items);
        })
        .catch(() => undefined);
      return () => {
        isAlive = false;
      };
    }
  }, [screenState]);

  // Debounced search query
  const performSearch = useCallback(async (q: string) => {
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      setSearchResults([]);
      setHasSearched(false);
      setIsSearching(false);
      setSearchError(null);
      return;
    }
    const reqId = ++searchRequestIdRef.current;
    setIsSearching(true);
    setSearchError(null);
    try {
      const near = hasGpsFix ? { lat: userLocation.lat, lng: userLocation.lng } : undefined;
      const results = await searchDestinations(trimmed, near);
      if (reqId !== searchRequestIdRef.current || !isMountedRef.current) return;
      setSearchResults(results);
      setHasSearched(true);
    } catch (err: any) {
      if (reqId !== searchRequestIdRef.current || !isMountedRef.current) return;
      setSearchError(err?.message || "Could not search destinations. Please check your network.");
      setSearchResults([]);
    } finally {
      if (reqId === searchRequestIdRef.current && isMountedRef.current) {
        setIsSearching(false);
      }
    }
  }, [hasGpsFix, userLocation.lat, userLocation.lng]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchResults([]);
      setHasSearched(false);
      setIsSearching(false);
      setSearchError(null);
      return;
    }
    setIsSearching(true);
    const reqId = ++searchRequestIdRef.current;
    const timer = setTimeout(async () => {
      try {
        const near = hasGpsFix ? { lat: userLocation.lat, lng: userLocation.lng } : undefined;
        const results = await searchDestinations(q, near);
        if (reqId !== searchRequestIdRef.current || !isMountedRef.current) return;
        setSearchResults(results);
        setHasSearched(true);
        setSearchError(null);
      } catch (err: any) {
        if (reqId !== searchRequestIdRef.current || !isMountedRef.current) return;
        setSearchError(err?.message || "Could not search destinations. Please check your network.");
        setSearchResults([]);
      } finally {
        if (reqId === searchRequestIdRef.current && isMountedRef.current) {
          setIsSearching(false);
        }
      }
    }, 400);

    return () => {
      clearTimeout(timer);
    };
  }, [searchQuery, hasGpsFix, userLocation.lat, userLocation.lng]);

  const handleSelectDestination = (dest: JourneyDestination) => {
    if (typeof dest.lat === "number" && typeof dest.lng === "number") {
      setDestination({ lat: dest.lat, lng: dest.lng });
      setDestinationName(dest.name);
      void rememberDestination(dest);
      setScreenState("results");
    }
  };

  const handleMapPick = (coords: { lat: number; lng: number }) => {
    setShowMapPicker(false);
    const initialName = `Map Pin (${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)})`;
    const customPlace: JourneyDestination = {
      id: `osm-${coords.lat.toFixed(5)}-${coords.lng.toFixed(5)}`,
      name: initialName,
      address: "Chosen on OpenStreetMap",
      lat: coords.lat,
      lng: coords.lng,
    };
    handleSelectDestination(customPlace);
    void reverseGeocodeOsm(coords.lat, coords.lng).then((res) => {
      if (res?.name) {
        setDestinationName(res.name);
        void rememberDestination({
          ...customPlace,
          name: res.name,
          address: res.address || customPlace.address,
        });
      }
    });
  };

  const userLocationRef = useRef(userLocation);
  userLocationRef.current = userLocation;
  const isMountedRef = useRef(true);
  const placesFetchRef = useRef({ lat: Number.NaN, lng: Number.NaN, at: 0 });
  const routesFetchRef = useRef({ lat: Number.NaN, lng: Number.NaN, destLat: Number.NaN, destLng: Number.NaN });

  // Real service results only - no fabricated fallback pins. An empty list here
  // honestly means "nothing found nearby yet".
  const allSafeSpots: SafeSpotMarker[] = React.useMemo(
    () =>
      livePlaces.map((place) => ({
        id: place.id,
        name: place.name,
        type: place.kind,
        lat: place.lat,
        lng: place.lng,
      })),
    [livePlaces]
  );

  const activeSafeSpots = allSafeSpots.filter((spot) => {
    if (spot.type === "police") return geofenceConfig.showPolice;
    if (spot.type === "hospital") return geofenceConfig.showHospitals;
    // shelter, pharmacy, fire station, ATM and 24/7 store all sit under the "safe spots" toggle
    return geofenceConfig.showShelters;
  });

  // Nearest verified police station / hospital, selectable as a routing target when the
  // user has not chosen a destination.
  const referencePoints = React.useMemo(() => {
    const pick = (kind: SafePlaceKind) => livePlaces.find((p) => p.kind === kind);
    return [pick("police"), pick("hospital")].filter(Boolean) as NearbySafePlace[];
  }, [livePlaces]);

  const target = React.useMemo(() => {
    if (destination) {
      return { lat: destination.lat, lng: destination.lng, name: destinationName || "Your destination" };
    }
    const ref = referencePoints.find((p) => p.id === selectedRefId) ?? referencePoints[0];
    return ref ? { lat: ref.lat, lng: ref.lng, name: ref.name } : null;
  }, [destination, destinationName, referencePoints, selectedRefId]);
  const targetLat = target?.lat;
  const targetLng = target?.lng;
  const targetName = target?.name;

  // Real ranked road routes when available; otherwise one clearly-labelled straight line.
  const displayRoutes = React.useMemo<RouteView[]>(() => {
    if (!target) return [];
    if (realRoutes && realRoutes.length > 0) {
      return realRoutes.map((route) => ({
        id: route.id,
        label: route.label,
        detail: route.detail,
        risk: route.risk,
        time: `${Math.max(1, Math.round(route.durationS / 60))} min`,
        distance: `${(route.distanceM / 1000).toFixed(1)} km`,
        points: route.points,
        score: route.score,
      }));
    }
    const distKm = locationService.calculateDistanceKm(userLocation.lat, userLocation.lng, target.lat, target.lng);
    return [
      {
        id: "direct",
        label: target.name,
        detail: "Straight-line path - live road routing unavailable, actual route may differ",
        time: `~${locationService.calculateETA(distKm, 15)} min`,
        distance: `${distKm.toFixed(1)} km`,
        points: [[userLocation.lat, userLocation.lng], [target.lat, target.lng]] as Array<[number, number]>,
      },
    ];
  }, [realRoutes, target, userLocation]);

  useEffect(() => {
    if (displayRoutes.length === 0) {
      setPickedRouteId(null);
    } else if (!displayRoutes.some((r) => r.id === pickedRouteId)) {
      setPickedRouteId(displayRoutes[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayRoutes]);

  const loadPlaces = useCallback(async () => {
    const coords = userLocationRef.current;
    placesFetchRef.current = { lat: coords.lat, lng: coords.lng, at: Date.now() };
    try {
      const result = await safeRouteService.fetchNearbySafePlaces({ latitude: coords.lat, longitude: coords.lng });
      if (!isMountedRef.current) return;
      setLivePlaces(result.places);
      setPlacesSource(result.places.length > 0 ? result.source : "unavailable");
    } catch {
      if (isMountedRef.current) setPlacesSource("unavailable");
    }
  }, []);

  // Load nearby safe places on mount, refresh every 45s
  useEffect(() => {
    isMountedRef.current = true;
    loadPlaces();
    const timer = setInterval(loadPlaces, 45000);
    return () => {
      isMountedRef.current = false;
      clearInterval(timer);
    };
  }, [loadPlaces]);

  // Refresh early once the user has moved to a new neighbourhood
  useEffect(() => {
    const last = placesFetchRef.current;
    if (!Number.isFinite(last.lat)) return;
    const movedKm = locationService.calculateDistanceKm(userLocation.lat, userLocation.lng, last.lat, last.lng);
    if (movedKm >= 0.3 && Date.now() - last.at > 20000) {
      loadPlaces();
    }
  }, [userLocation.lat, userLocation.lng, loadPlaces]);

  // The name can change after a map pick (reverse geocode). Keep it out of the effect deps below:
  // a rename must not cancel the in-flight route fetch (the effect would then skip refetching).
  const targetNameRef = useRef(targetName);
  targetNameRef.current = targetName;

  // Fetch ranked real road routes to the current target
  useEffect(() => {
    if (targetLat == null || targetLng == null) {
      setRealRoutes(null);
      setRoutesStatus("idle");
      return;
    }
    const last = routesFetchRef.current;
    const targetChanged = last.destLat !== targetLat || last.destLng !== targetLng;
    const movedKm = Number.isFinite(last.lat)
      ? locationService.calculateDistanceKm(userLocation.lat, userLocation.lng, last.lat, last.lng)
      : 1;
    if (!targetChanged && movedKm < 0.15) return;

    routesFetchRef.current = { lat: userLocation.lat, lng: userLocation.lng, destLat: targetLat, destLng: targetLng };
    if (targetChanged) setRealRoutes(null);
    let cancelled = false;
    setRoutesStatus("loading");
    const timer = setTimeout(async () => {
      let routes: SafeRouteOption[] = [];
      try {
        const result = await safeRouteService.fetchSafeRoutes({
          origin: { latitude: userLocation.lat, longitude: userLocation.lng },
          destination: { latitude: targetLat, longitude: targetLng },
          destinationName: targetNameRef.current,
        });
        routes = result?.routes ?? [];
      } catch {
        routes = [];
      }
      if (cancelled || !isMountedRef.current) return;
      setRealRoutes(routes.length > 0 ? routes : null);
      setRoutesStatus(routes.length > 0 ? "live" : "offline");
    }, 700);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [userLocation.lat, userLocation.lng, targetLat, targetLng]);

  // Subscribe to live GPS tracking updates (4-5s interval)
  useEffect(() => {
    let isMounted = true;

    locationService.getCurrentLocation().then(async (loc) => {
      if (loc && isMounted) {
        const coords = { lat: loc.coordinates.latitude, lng: loc.coordinates.longitude };
        setUserLocation(coords);
        setHasGpsFix(true);
        if (loc.address?.formattedAddress) {
          setUserAddress(loc.address.formattedAddress);
        }
      }
    });

    locationService.startLocationTracking(async (loc) => {
      if (!isMounted) return;
      const newPos = {
        lat: loc.coordinates.latitude,
        lng: loc.coordinates.longitude,
      };
      setUserLocation(newPos);
      setHasGpsFix(true);
      if (loc.address?.formattedAddress) {
        setUserAddress(loc.address.formattedAddress);
      }

      // Distance/ETA/geofence only mean something relative to a real, chosen destination.
      if (destination) {
        const remDist = locationService.calculateDistanceKm(newPos.lat, newPos.lng, destination.lat, destination.lng);
        setDistanceKm(remDist);
        setEtaMinutes(locationService.calculateETA(remDist, 15));

        const inside = locationService.isInsideGeofence(
          newPos.lat,
          newPos.lng,
          destination.lat,
          destination.lng,
          geofenceConfig.radiusMeters
        );
        setIsInsideGeofence(inside);
      }
    });

    return () => {
      isMounted = false;
      locationService.stopLocationTracking();
    };
  }, [destination, trackingSessionId]);

  const [smsSentStatus, setSmsSentStatus] = useState<string | null>(null);
  const [isStartingNav, setIsStartingNav] = useState(false);
  const [navStartupError, setNavStartupError] = useState<string | null>(null);
  const isStartingNavRef = useRef(false);

  const handleStartNavigation = async () => {
    if (isStartingNavRef.current) return;
    try {
      isStartingNavRef.current = true;
      setIsStartingNav(true);
      setNavStartupError(null);

      const sessionId = generateTrackingSessionId();
      setTrackingSessionId(sessionId);
      const startedUrl = await startLiveLocationSharing(sessionId);

      setScreenState("navigating");
      if (externalStartNav) externalStartNav();

      const targetDest = destination ? { lat: destination.lat, lng: destination.lng, name: destinationName || "Destination" } : target ? { lat: target.lat, lng: target.lng, name: target.name } : null;
      if (targetDest) {
        void openGoogleMapsDirections(targetDest, hasGpsFix ? userLocation : undefined);
      }

      if (!geofenceConfig.autoSendSms) {
        setSmsSentStatus("Live tracking active. Auto-SMS is turned off in Zone Settings.");
        return;
      }

      try {
        const contacts = await contactStorageService.getStoredEmergencyContacts();
        const trackingUrl = startedUrl;
        const destinationClause = destinationName ? ` to ${destinationName}` : "";
        const smsMessage = `🛡️ Aegis Safety Live Tracking: I have started sharing my live location${destinationClause}. Track my real-time location live on map: ${trackingUrl}`;

        if (contacts && contacts.length > 0) {
          const phoneNumbers = contacts.map((c) => c.phone).filter(Boolean);
          if (phoneNumbers.length > 0) {
            const sent = await sendSilentSms(phoneNumbers, smsMessage);
            if (sent) {
              setSmsSentStatus(`Live tracking link sent via SMS to ${phoneNumbers.length} emergency contact(s)!`);
            } else {
              const firstPhone = phoneNumbers[0];
              const smsUrl = `sms:${firstPhone}${Platform.OS === 'ios' ? '&' : '?'}body=${encodeURIComponent(smsMessage)}`;
              Linking.canOpenURL(smsUrl).then((supported) => {
                if (supported) Linking.openURL(smsUrl);
              });
              setSmsSentStatus(`Live tracking SMS prepared for ${contacts[0].name} (${firstPhone})`);
            }
          }
        } else {
          setSmsSentStatus(`Live tracking link generated: ${trackingUrl}`);
        }
      } catch (err) {
        setSmsSentStatus("Live tracking active.");
      }
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : "Failed to start safe navigation. Please check network and GPS.";
      setNavStartupError(msg);
      Alert.alert("Navigation Startup Error", msg, [
        { text: "Cancel", style: "cancel" },
        { text: "Retry", onPress: () => void handleStartNavigation() },
      ]);
    } finally {
      setIsStartingNav(false);
      isStartingNavRef.current = false;
    }
  };

  const handleEndNavigation = async () => {
    if (trackingSessionId) {
      await stopLiveLocationSharing(trackingSessionId);
    }
    setScreenState("results");
  };

  const handleSelectPlace = (place: { name: string; lat: number; lng: number }) => {
    setDestination({ lat: place.lat, lng: place.lng });
    setDestinationName(place.name);
    setScreenState("results");
  };

  const routePolylines: RoutePolyline[] = displayRoutes.map((r) => ({
    id: r.id,
    points: r.points,
    isPrimary: r.id === pickedRouteId,
    color: r.id === pickedRouteId ? colors.primary : "#94A3B8",
  }));

  if (screenState === "search") {
    const list = searchQuery.trim().length >= 2 ? searchResults : recentDestinations;
    return (
      <View style={styles.screen}>
        <NavBar
          title="Safe route search"
          onBack={() => {
            if (initialState === "search") {
              onBack?.();
            } else {
              setScreenState("results");
            }
          }}
        />
        <View style={styles.searchContainer}>
          <View style={styles.searchBar}>
            <Search size={18} color={colors.mutedForeground} />
            <TextInput
              testID="safe-route-search-input"
              style={styles.searchInput}
              placeholder="Search destination or address"
              placeholderTextColor={colors.mutedForeground}
              value={searchQuery}
              onChangeText={setSearchQuery}
              autoFocus={true}
              autoCorrect={false}
              returnKeyType="search"
            />
            {searchQuery.length > 0 && (
              <Pressable
                testID="btn-clear-search-query"
                onPress={() => {
                  setSearchQuery("");
                  setSearchResults([]);
                  setHasSearched(false);
                  setSearchError(null);
                }}
                hitSlop={8}
              >
                <X size={16} color={colors.mutedForeground} />
              </Pressable>
            )}
          </View>

          <Pressable
            testID="btn-safe-route-pick-osm"
            style={styles.osmPickBtn}
            onPress={() => setShowMapPicker(true)}
          >
            <MapPin size={16} color={colors.primary} />
            <Text style={styles.osmPickBtnText}>Pick destination on OpenStreetMap</Text>
          </Pressable>

          {searchError && (
            <View style={styles.searchErrorBox} testID="search-error-box">
              <AlertCircle size={16} color={colors.emergency} />
              <Text style={styles.searchErrorText}>{searchError}</Text>
              <Pressable
                testID="btn-retry-search"
                style={styles.searchRetryBtn}
                onPress={() => void performSearch(searchQuery)}
              >
                <RotateCcw size={12} color="#fff" />
                <Text style={styles.searchRetryBtnText}>Retry</Text>
              </Pressable>
            </View>
          )}

          <ScrollView
            style={styles.searchResultsScroll}
            contentContainerStyle={styles.searchResultsContent}
            keyboardShouldPersistTaps="handled"
          >
            <Text style={styles.sectionHeaderTitle}>
              {searchQuery.trim().length >= 2 ? "Search Results" : "Recent & Saved Places"}
            </Text>

            {isSearching && (
              <View style={styles.searchingRow} testID="searching-indicator">
                <ActivityIndicator size="small" color={colors.primary} />
                <Text style={styles.searchingText}>Searching OpenStreetMap...</Text>
              </View>
            )}

            {!isSearching && hasSearched && searchResults.length === 0 && !searchError && (
              <View style={styles.emptyPlacesBox} testID="no-results-box">
                <MapPin size={22} color={colors.mutedForeground} />
                <Text style={styles.emptyPlacesTitle}>No destinations found</Text>
                <Text style={styles.emptyPlacesSub}>
                  No places found for &quot;{searchQuery}&quot;. Try a different area or tap the button above to pick on OpenStreetMap.
                </Text>
              </View>
            )}

            {!isSearching && !hasSearched && recentDestinations.length === 0 && searchQuery.trim().length < 2 && (
              <View style={styles.emptyPlacesBox}>
                <MapPin size={22} color={colors.mutedForeground} />
                <Text style={styles.emptyPlacesTitle}>Search any location</Text>
                <Text style={styles.emptyPlacesSub}>
                  Type a destination, street, or landmark, or drop a pin on OpenStreetMap.
                </Text>
              </View>
            )}

            <View style={styles.placesList}>
              {list.map((place) => {
                const distKm =
                  hasGpsFix && typeof place.lat === "number" && typeof place.lng === "number"
                    ? locationService.calculateDistanceKm(userLocation.lat, userLocation.lng, place.lat, place.lng)
                    : null;
                return (
                  <Pressable
                    key={`${place.id || place.name}-${place.lat}-${place.lng}`}
                    testID={`destination-item-${place.id || place.name}`}
                    style={styles.placeCard}
                    onPress={() => handleSelectDestination(place)}
                  >
                    <View style={styles.placeIcon}>
                      <MapPin size={18} color={colors.primary} />
                    </View>
                    <View style={styles.placeTextWrap}>
                      <Text style={styles.placeName} numberOfLines={1}>
                        {place.name}
                      </Text>
                      {place.address ? (
                        <Text style={styles.placeDetail} numberOfLines={2}>
                          {place.address}
                        </Text>
                      ) : null}
                    </View>
                    {distKm != null && (
                      <Text style={styles.placeDistText}>
                        {distKm < 1 ? `${Math.round(distKm * 1000)} m` : `${distKm.toFixed(1)} km`}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        </View>

        <MapPicker
          open={showMapPicker}
          initial={hasGpsFix ? { lat: userLocation.lat, lng: userLocation.lng } : undefined}
          onPick={handleMapPick}
          onClose={() => setShowMapPicker(false)}
        />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <NavBar
        title={screenState === "navigating" ? "Live GPS Navigation" : "Safe route suggestions"}
        onBack={onBack}
      />

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        {/* Live Location Status Banner */}
        <View style={styles.myLocationCard}>
          <View style={styles.myLocHeader}>
            <View style={styles.myLocDotRow}>
              <Radio size={15} color="#10B981" />
              <Text style={styles.myLocTitle}>MY LOCATION TRACKING ACTIVE</Text>
            </View>
            <Badge tone="success">4s Auto-Sync</Badge>
          </View>
          <Text style={styles.myLocAddress} numberOfLines={1}>
            📍 {userAddress || (hasGpsFix ? "Location acquired" : "Acquiring GPS signal…")}
          </Text>
          <Text style={styles.myLocCoords}>
            {hasGpsFix
              ? `GPS Coordinates: ${userLocation.lat.toFixed(5)}, ${userLocation.lng.toFixed(5)}`
              : "Waiting for a real GPS fix…"}
          </Text>
        </View>

        {/* Destination Selection & Search Entry */}
        {destination ? (
          <View style={styles.destinationCard} testID="active-destination-card">
            <View style={styles.destinationHeader}>
              <View style={styles.destinationInfo}>
                <View style={styles.destDotRow}>
                  <MapPin size={15} color={colors.primary} />
                  <Text style={styles.destHeaderTitle}>CHOSEN DESTINATION</Text>
                </View>
                <Text style={styles.destName} numberOfLines={1}>
                  {destinationName}
                </Text>
                <Text style={styles.destCoords}>
                  GPS: {destination.lat.toFixed(5)}, {destination.lng.toFixed(5)}
                </Text>
              </View>
              <View style={styles.destActions}>
                <Pressable
                  testID="btn-change-destination"
                  style={styles.destChangeBtn}
                  onPress={() => setScreenState("search")}
                >
                  <Text style={styles.destChangeText}>Change</Text>
                </Pressable>
                <Pressable
                  testID="btn-clear-destination"
                  style={styles.destClearBtn}
                  onPress={() => {
                    setDestination(null);
                    setDestinationName(null);
                  }}
                  accessibilityLabel="Clear destination"
                >
                  <X size={16} color={colors.mutedForeground} />
                </Pressable>
              </View>
            </View>
          </View>
        ) : (
          <View style={styles.searchEntryRow}>
            <Pressable
              testID="btn-open-search"
              style={styles.searchEntryBar}
              onPress={() => setScreenState("search")}
            >
              <Search size={16} color={colors.mutedForeground} />
              <Text style={styles.searchEntryPlaceholder}>Search destination or address...</Text>
            </Pressable>
            <Pressable
              testID="btn-open-map-picker"
              style={styles.mapPickIconBtn}
              onPress={() => setShowMapPicker(true)}
              accessibilityLabel="Pick on OpenStreetMap"
            >
              <MapPin size={18} color={colors.primary} />
            </Pressable>
          </View>
        )}

        {/* Map Header Controls */}
        <View style={styles.mapHeaderRow}>
          <Text style={styles.mapHeaderTitle}>OpenStreetMap Live Safety View</Text>
          <Pressable style={styles.settingsPillBtn} onPress={() => setShowGeofenceModal(true)}>
            <Sliders size={14} color={colors.primary} />
            <Text style={styles.settingsPillText}>Zone Settings ({geofenceConfig.radiusMeters}m)</Text>
          </Pressable>
        </View>

        {/* Real-time OpenStreetMap Component */}
        <View style={styles.mapWrap}>
          <LiveTrackingMapView
            userLocation={userLocation}
            destination={destination ?? undefined}
            routes={routePolylines}
            safeSpots={activeSafeSpots}
            showGeofence={true}
            geofenceRadiusMeters={geofenceConfig.radiusMeters}
            height={280}
          />
        </View>

        {/* OpenStreetMap Safe Haven Filter Chips */}
        <View style={styles.chipsRow}>
          <Pressable
            style={[styles.safeChip, geofenceConfig.showPolice && styles.safeChipActivePolice]}
            onPress={() => setGeofenceConfig((c) => ({ ...c, showPolice: !c.showPolice }))}
          >
            <Building2 size={13} color={geofenceConfig.showPolice ? "#3B82F6" : colors.mutedForeground} />
            <Text style={[styles.chipText, geofenceConfig.showPolice && { color: "#3B82F6" }]}>
              Police {placesSource === "loading" ? "(...)" : `(${allSafeSpots.filter((s) => s.type === "police").length})`}
            </Text>
          </Pressable>

          <Pressable
            style={[styles.safeChip, geofenceConfig.showHospitals && styles.safeChipActiveHospital]}
            onPress={() => setGeofenceConfig((c) => ({ ...c, showHospitals: !c.showHospitals }))}
          >
            <Ambulance size={13} color={geofenceConfig.showHospitals ? "#EF4444" : colors.mutedForeground} />
            <Text style={[styles.chipText, geofenceConfig.showHospitals && { color: "#EF4444" }]}>
              Hospitals {placesSource === "loading" ? "(...)" : `(${allSafeSpots.filter((s) => s.type === "hospital").length})`}
            </Text>
          </Pressable>

          <Pressable
            style={[styles.safeChip, geofenceConfig.showShelters && { borderColor: "#8B5CF6", backgroundColor: "rgba(139, 92, 246, 0.15)" }]}
            onPress={() => setGeofenceConfig((c) => ({ ...c, showShelters: !c.showShelters }))}
          >
            <Shield size={13} color={geofenceConfig.showShelters ? "#8B5CF6" : colors.mutedForeground} />
            <Text style={[styles.chipText, geofenceConfig.showShelters && { color: "#8B5CF6" }]}>
              Safe spots {placesSource === "loading" ? "(...)" : `(${allSafeSpots.filter((s) => s.type !== "police" && s.type !== "hospital").length})`}
            </Text>
          </Pressable>
        </View>

        {/* Live Navigation Status Banner when active */}
        {screenState === "navigating" && (
          <View style={styles.liveNavCard}>
            <View style={styles.liveHeaderRow}>
              <View style={styles.liveBadge}>
                <Radio size={14} color="#10B981" />
                <Text style={styles.liveBadgeText}>LIVE GPS TRACKING</Text>
              </View>
              <Badge tone="success">4s Auto-Sync</Badge>
            </View>

            {destination ? (
              <View style={styles.statsRow}>
                <View style={styles.statBox}>
                  <Text style={styles.statVal}>{etaMinutes != null ? `${etaMinutes} min` : "—"}</Text>
                  <Text style={styles.statSub}>ETA</Text>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.statBox}>
                  <Text style={styles.statVal}>{distanceKm != null ? `${distanceKm.toFixed(1)} km` : "—"}</Text>
                  <Text style={styles.statSub}>Distance</Text>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.statBox}>
                  <Text style={styles.statVal} numberOfLines={1}>{destinationName}</Text>
                  <Text style={styles.statSub}>Destination</Text>
                </View>
              </View>
            ) : (
              <Text style={styles.noDestinationNote}>
                No destination set — sharing your live location only.
              </Text>
            )}

            {smsSentStatus && (
              <View style={styles.smsStatusPill}>
                <CheckCircle2 size={16} color="#10B981" />
                <Text style={styles.smsStatusText}>{smsSentStatus}</Text>
              </View>
            )}

            {destination && !isInsideGeofence && (
              <View style={styles.geofenceWarning}>
                <TriangleAlert size={16} color="#F59E0B" />
                <Text style={styles.geofenceText}>
                  Off-route warning: You are outside the designated safe corridor buffer!
                </Text>
              </View>
            )}
          </View>
        )}

        {/* Suggested routes: live places + ranked real road routes from the backend. */}
        {screenState !== "navigating" && (
          <>
            <Text style={styles.routesTitle}>Nearby safe reference points</Text>
            {referencePoints.length === 0 ? (
              <View style={styles.emptyPlacesBox}>
                {placesSource === "loading" ? (
                  <>
                    <ActivityIndicator size="small" color={colors.primary} />
                    <Text style={styles.emptyPlacesTitle}>Looking for nearby safe places...</Text>
                    <Text style={styles.emptyPlacesSub}>
                      Scanning OpenStreetMap around your current location for verified police stations, hospitals, and safe havens.
                    </Text>
                  </>
                ) : placesSource === "unavailable" ? (
                  <>
                    <AlertCircle size={22} color={colors.mutedForeground} />
                    <Text style={styles.emptyPlacesTitle}>Network or GPS unavailable</Text>
                    <Text style={styles.emptyPlacesSub}>
                      Could not reach OpenStreetMap services. Tap below to retry scanning, or search a destination above.
                    </Text>
                    <Pressable style={styles.retryPlacesBtn} onPress={loadPlaces}>
                      <RotateCcw size={14} color={colors.primary} />
                      <Text style={styles.retryPlacesText}>Retry Scan</Text>
                    </Pressable>
                  </>
                ) : (
                  <>
                    <MapPin size={22} color={colors.mutedForeground} />
                    <Text style={styles.emptyPlacesTitle}>No verified safe places within 6 km</Text>
                    <Text style={styles.emptyPlacesSub}>
                      No registered police stations or hospitals found in your immediate area on OpenStreetMap. You can search any destination above to view safe routes.
                    </Text>
                  </>
                )}
              </View>
            ) : (
              <View style={styles.routesList}>
                {referencePoints.map((p) => {
                  const active = !destination && target?.lat === p.lat && target?.lng === p.lng;
                  return (
                    <Pressable
                      key={p.id}
                      onPress={() => {
                        setDestination(null);
                        setDestinationName(null);
                        setSelectedRefId(p.id);
                      }}
                      style={[styles.routeCard, active && styles.routeCardActive]}
                    >
                      <View style={styles.routeHeader}>
                        <Text style={styles.routeLabel}>{p.name}</Text>
                        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                          <Badge tone="brand">{KIND_LABELS[p.kind]}</Badge>
                          <Pressable
                            onPress={(e) => {
                              e.stopPropagation();
                              void openGoogleMapsDirections(p, hasGpsFix ? userLocation : undefined);
                            }}
                            hitSlop={8}
                            style={styles.directMapsBtn}
                            accessibilityLabel={`Open directions to ${p.name} in Google Maps`}
                          >
                            <Navigation size={12} color={colors.primary} />
                            <Text style={styles.directMapsText}>Maps</Text>
                          </Pressable>
                        </View>
                      </View>
                      <Text style={styles.routeDetail}>{p.formattedDistance} from your location (OpenStreetMap)</Text>
                    </Pressable>
                  );
                })}
              </View>
            )}

            {target && (
              <>
                <Text style={[styles.routesTitle, { marginTop: 16 }]}>Safe routes to {target.name}</Text>
                {routesStatus === "loading" && (
                  <Text style={styles.noDestinationNote}>Finding the safest road routes...</Text>
                )}
                <View style={styles.routesList}>
                  {displayRoutes.map((r) => {
                    const active = pickedRouteId === r.id;
                    const risk = r.risk ? RISK_TONE[r.risk] : null;
                    return (
                      <Pressable
                        key={r.id}
                        onPress={() => setPickedRouteId(r.id)}
                        style={[styles.routeCard, active && styles.routeCardActive]}
                      >
                        <View style={styles.routeHeader}>
                          <Text style={styles.routeLabel}>{r.label}</Text>
                          {risk ? <Badge tone={risk.tone}>{risk.label}</Badge> : <Badge tone="neutral">Direct route</Badge>}
                        </View>
                        <Text style={styles.routeDetail}>{r.detail}</Text>
                        <View style={styles.routeMetaRow}>
                          <View style={styles.metaItem}>
                            <Clock size={14} color={colors.mutedForeground} />
                            <Text style={styles.metaText}>{r.time}</Text>
                          </View>
                          <Text style={styles.metaText}>{r.distance}</Text>
                          {r.score != null && <Text style={styles.metaText}>Safety score {Math.round(r.score)}/100</Text>}
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            )}
          </>
        )}

        <View style={styles.disclaimerBox}>
          <ShieldCheck size={16} color="#10B981" />
          <Text style={styles.disclaimerText}>
            OpenStreetMap live GPS tracking updates position every 4 seconds automatically.
          </Text>
        </View>
      </ScrollView>

      {/* Action Footer Buttons */}
      <View style={[styles.footer, { paddingBottom: Math.max(insets?.bottom ?? 0, 16) }]}>
        {navStartupError ? (
          <View style={styles.navErrorBox} accessibilityRole="alert">
            <AlertCircle size={16} color={colors.emergency} />
            <Text style={styles.navErrorText}>{navStartupError}</Text>
            <Pressable
              onPress={() => void handleStartNavigation()}
              style={styles.navRetryBtn}
              accessibilityRole="button"
              accessibilityLabel="Retry starting safe navigation"
            >
              <RotateCcw size={13} color="#fff" />
              <Text style={styles.navRetryBtnText}>Retry</Text>
            </Pressable>
          </View>
        ) : null}

        {screenState === "navigating" ? (
          <View style={styles.buttonRow}>
            <Pressable
              style={styles.navSosBtn}
              onPress={() => {
                Alert.alert("Emergency SOS", "Trigger emergency SOS alert?", [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Trigger SOS",
                    style: "destructive",
                    onPress: () => {
                      import("../services/sosOrchestratorService").then(({ triggerSOS }) => {
                        void triggerSOS("BUTTON");
                      }).catch(() => {});
                    },
                  },
                ]);
              }}
              accessibilityRole="button"
              accessibilityLabel="Trigger emergency SOS"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Siren size={18} color="#fff" />
              <Text style={styles.navSosBtnText}>SOS</Text>
            </Pressable>

            {onOpenFamilyTracking && trackingSessionId && (
              <Pressable
                style={styles.secondaryActionBtn}
                accessibilityRole="button"
                accessibilityLabel="Family tracking live share"
                onPress={() =>
                  onOpenFamilyTracking({
                    sessionId: trackingSessionId,
                    destinationName: destinationName ?? undefined,
                    destinationLat: destination?.lat,
                    destinationLng: destination?.lng,
                  })
                }
              >
                <Users size={18} color={colors.foreground} />
                <Text style={styles.secondaryBtnText}>Family Share</Text>
              </Pressable>
            )}

            <Pressable
              style={styles.secondaryActionBtn}
              accessibilityRole="button"
              accessibilityLabel="Open directions in Google Maps"
              onPress={() => {
                const targetDest = destination ? { lat: destination.lat, lng: destination.lng, name: destinationName || "Destination" } : target ? { lat: target.lat, lng: target.lng, name: target.name } : null;
                if (targetDest) {
                  void openGoogleMapsDirections(targetDest, hasGpsFix ? userLocation : undefined);
                }
              }}
            >
              <Navigation size={18} color={colors.primary} />
              <Text style={[styles.secondaryBtnText, { color: colors.primary }]}>Maps</Text>
            </Pressable>

            <View style={{ flex: 1 }}>
              <AppButton
                variant="secondary"
                leading={<Square size={16} color={colors.foreground} />}
                onPress={handleEndNavigation}
              >
                End Navigation
              </AppButton>
            </View>
          </View>
        ) : (
          <AppButton
            leading={<Navigation size={18} color="#fff" />}
            onPress={handleStartNavigation}
            loading={isStartingNav}
            disabled={isStartingNav}
          >
            Start Safe Navigation
          </AppButton>
        )}
      </View>

      {/* Geofence & Safety Zone Settings Modal */}
      <GeofenceSettingsModal
        visible={showGeofenceModal}
        config={geofenceConfig}
        onChangeConfig={setGeofenceConfig}
        onClose={() => setShowGeofenceModal(false)}
      />

      {/* OpenStreetMap Pin Picker Modal for Results View */}
      <MapPicker
        open={showMapPicker}
        initial={hasGpsFix ? { lat: userLocation.lat, lng: userLocation.lng } : undefined}
        onPick={handleMapPick}
        onClose={() => setShowMapPicker(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  mapHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 12,
    marginBottom: 6,
  },
  mapHeaderTitle: { fontSize: 13, fontWeight: "700", color: colors.mutedForeground, letterSpacing: 0.3 },
  settingsPillBtn: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: `${colors.primary}12`,
    borderWidth: 1,
    borderColor: `${colors.primary}35`,
    borderRadius: radii.xl,
    paddingHorizontal: 10,
    paddingVertical: 5,
    gap: 6,
  },
  settingsPillText: { fontSize: 12, fontWeight: "700", color: colors.primary },
  searchContainer: { paddingHorizontal: 20, paddingTop: 12 },
  searchBar: {
    flexDirection: "row",
    alignItems: "center",
    height: 52,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    paddingHorizontal: 16,
    gap: 12,
    marginBottom: 20,
  },
  searchPlaceholder: { fontSize: 15, color: colors.mutedForeground },
  sectionHeaderTitle: { fontSize: 13, fontWeight: "700", color: colors.mutedForeground, letterSpacing: 0.5, marginBottom: 12 },
  placesList: { gap: 10 },
  placeCard: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    padding: 14,
    gap: 12,
  },
  placeIcon: {
    width: 40,
    height: 40,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
    alignItems: "center",
    justifyContent: "center",
  },
  placeTextWrap: { flex: 1 },
  placeName: { fontSize: 15, fontWeight: "600", color: colors.foreground },
  placeDetail: { fontSize: 13, color: colors.mutedForeground },
  emptyPlacesBox: {
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    padding: 24,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
  },
  emptyPlacesTitle: { fontSize: 14, fontWeight: "700", color: colors.foreground },
  emptyPlacesSub: { fontSize: 12, color: colors.mutedForeground, textAlign: "center" },
  noDestinationNote: { fontSize: 12, color: colors.mutedForeground, textAlign: "center", paddingVertical: 8 },
  myLocationCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    padding: 14,
    marginTop: 10,
    marginBottom: 8,
    gap: 4,
  },
  myLocHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  myLocDotRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  myLocTitle: { fontSize: 11, fontWeight: "800", color: "#10B981", letterSpacing: 0.5 },
  myLocAddress: { fontSize: 14, fontWeight: "700", color: colors.foreground, marginTop: 2 },
  myLocCoords: { fontSize: 11, color: colors.mutedForeground },
  chipsRow: { flexDirection: "row", gap: 8, marginBottom: 12 },
  safeChip: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    paddingHorizontal: 10,
    paddingVertical: 7,
    gap: 6,
  },
  safeChipActivePolice: { borderColor: "#3B82F6", backgroundColor: "#3B82F615" },
  safeChipActiveHospital: { borderColor: "#EF4444", backgroundColor: "#EF444415" },
  chipText: { fontSize: 12, fontWeight: "700", color: colors.mutedForeground },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 16, paddingBottom: 20 },
  mapWrap: {
    marginVertical: 8,
    borderRadius: radii.xl,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: colors.border,
  },
  liveNavCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    padding: 16,
    marginBottom: 16,
    gap: 12,
  },
  liveHeaderRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  liveBadge: { flexDirection: "row", alignItems: "center", gap: 6 },
  liveBadgeText: { fontSize: 12, fontWeight: "800", color: "#10B981", letterSpacing: 0.5 },
  statsRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-around" },
  statBox: { alignItems: "center", flex: 1 },
  statVal: { fontSize: 17, fontWeight: "800", color: colors.foreground },
  statSub: { fontSize: 12, color: colors.mutedForeground, marginTop: 2 },
  statDivider: { width: 1, height: 28, backgroundColor: colors.border },
  geofenceWarning: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#F59E0B15",
    borderWidth: 1,
    borderColor: "#F59E0B40",
    borderRadius: radii.lg,
    padding: 10,
    gap: 8,
  },
  geofenceText: { fontSize: 12, color: "#F59E0B", flex: 1, fontWeight: "600" },
  smsStatusPill: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#10B98115",
    borderWidth: 1,
    borderColor: "#10B98140",
    borderRadius: radii.lg,
    padding: 10,
    gap: 8,
  },
  smsStatusText: { fontSize: 12, color: "#10B981", flex: 1, fontWeight: "700" },
  routesTitle: { fontSize: 17, fontWeight: "700", color: colors.foreground, marginBottom: 12 },
  routesList: { gap: 12 },
  routeCard: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    padding: 16,
    gap: 8,
  },
  routeCardActive: { backgroundColor: `${colors.primary}10`, borderColor: `${colors.primary}50` },
  routeHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  routeLabel: { fontSize: 16, fontWeight: "700", color: colors.foreground },
  routeDetail: { fontSize: 13, color: colors.mutedForeground },
  routeMetaRow: { flexDirection: "row", alignItems: "center", gap: 16, marginTop: 4 },
  metaItem: { flexDirection: "row", alignItems: "center", gap: 4 },
  metaText: { fontSize: 12, color: colors.mutedForeground },
  disclaimerBox: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, marginVertical: 16 },
  disclaimerText: { fontSize: 12, color: colors.mutedForeground, textAlign: "center" },
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  buttonRow: { flexDirection: "row", gap: 10, alignItems: "center" },
  secondaryActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    paddingHorizontal: 14,
    height: 48,
    gap: 6,
  },
  secondaryBtnText: { fontSize: 14, fontWeight: "600", color: colors.foreground },
  retryPlacesBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: `${colors.primary}15`,
    borderRadius: radii.md,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginTop: 8,
  },
  retryPlacesText: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.primary,
  },
  directMapsBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: `${colors.primary}12`,
    borderWidth: 1,
    borderColor: `${colors.primary}30`,
    borderRadius: radii.md,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  directMapsText: {
    fontSize: 11,
    fontWeight: "700",
    color: colors.primary,
  },
  searchInput: { flex: 1, color: colors.foreground, fontSize: 15, padding: 0 },
  osmPickBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: `${colors.primary}12`,
    borderWidth: 1,
    borderColor: `${colors.primary}30`,
    borderRadius: radii.xl,
    paddingVertical: 10,
    paddingHorizontal: 16,
    marginBottom: 16,
    gap: 8,
  },
  osmPickBtnText: {
    fontSize: 14,
    fontWeight: "600",
    color: colors.primary,
  },
  destinationCard: {
    backgroundColor: `${colors.primary}0D`,
    borderWidth: 1,
    borderColor: `${colors.primary}35`,
    borderRadius: radii.xl,
    padding: 14,
    marginTop: 6,
    marginBottom: 10,
    gap: 4,
  },
  destinationHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  destinationInfo: {
    flex: 1,
    marginRight: 8,
  },
  destDotRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  destHeaderTitle: {
    fontSize: 11,
    fontWeight: "800",
    color: colors.primary,
    letterSpacing: 0.5,
  },
  destName: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.foreground,
    marginTop: 2,
  },
  destCoords: {
    fontSize: 11,
    color: colors.mutedForeground,
    marginTop: 1,
  },
  destActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  destChangeBtn: {
    backgroundColor: `${colors.primary}20`,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radii.md,
  },
  destChangeText: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.primary,
  },
  destClearBtn: {
    padding: 6,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  searchEntryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginTop: 6,
    marginBottom: 10,
  },
  searchEntryBar: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    height: 48,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.xl,
    paddingHorizontal: 14,
    gap: 10,
  },
  searchEntryPlaceholder: {
    fontSize: 14,
    color: colors.mutedForeground,
  },
  mapPickIconBtn: {
    width: 48,
    height: 48,
    borderRadius: radii.xl,
    backgroundColor: `${colors.primary}12`,
    borderWidth: 1,
    borderColor: `${colors.primary}30`,
    alignItems: "center",
    justifyContent: "center",
  },
  searchErrorBox: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: `${colors.emergency}15`,
    borderWidth: 1,
    borderColor: `${colors.emergency}35`,
    borderRadius: radii.lg,
    padding: 10,
    marginBottom: 12,
    gap: 8,
  },
  searchErrorText: {
    flex: 1,
    fontSize: 12,
    color: colors.emergency,
    lineHeight: 16,
  },
  searchRetryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: colors.emergency,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.md,
  },
  searchRetryBtnText: {
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
  },
  searchResultsScroll: {
    flex: 1,
  },
  searchResultsContent: {
    paddingBottom: 24,
  },
  searchingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 12,
  },
  searchingText: {
    fontSize: 13,
    color: colors.mutedForeground,
  },
  placeDistText: {
    fontSize: 12,
    fontWeight: "600",
    color: colors.mutedForeground,
  },
  navErrorBox: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: `${colors.emergency}15`,
    borderWidth: 1,
    borderColor: `${colors.emergency}35`,
    borderRadius: radii.lg,
    padding: 10,
    marginBottom: 10,
    gap: 8,
  },
  navErrorText: {
    flex: 1,
    fontSize: 12,
    color: colors.emergency,
    lineHeight: 16,
  },
  navRetryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: colors.emergency,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radii.md,
  },
  navRetryBtnText: {
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
  },
  navSosBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: colors.emergency,
    paddingHorizontal: 16,
    height: 48,
    borderRadius: 18,
  },
  navSosBtnText: {
    color: "#fff",
    fontSize: 15,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
});

