import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { WebView } from "react-native-webview";
import * as Location from "expo-location";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowLeft, LocateFixed, MapPin, Search, X } from "lucide-react-native";
import { colors, radii } from "../../theme/tokens";
import { AppButton } from "../ds/AppButton";
import { OSM_REFERER_BASE_URL } from "../../constants/map.constants";
import { reverseGeocodeOsm, searchDestinations } from "../../modules/safetyMode/services/placeSearchService";
import type { JourneyDestination } from "../../modules/safetyMode/types/journey.types";

type Coords = { lat: number; lng: number };

const DEFAULT_CENTER: Coords = { lat: 20.5937, lng: 78.9629 }; // India overview, never reported as a pick
const PIN_HEIGHT = 44;

// Full-bleed Leaflet map. The pin is a native overlay fixed at the view centre: the user pans the map
// underneath it (or taps to jump), and the centre point posts back to RN when the map settles.
// `start` is null without a fix: the map opens on India and nothing is "picked" until the user moves it.
function mapHtml(start: Coords | null): string {
  const center = start ?? DEFAULT_CENTER;
  return `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
  html,body,#map{height:100%;margin:0;padding:0;background:#e5e7eb}
  .me{width:16px;height:16px;border-radius:50%;background:#2563eb;border:3px solid #fff;box-shadow:0 0 0 6px rgba(37,99,235,.25)}
</style>
</head><body><div id="map"></div><script>
  var map = L.map('map', { zoomControl: false, attributionControl: false }).setView([${center.lat}, ${center.lng}], ${start ? 16 : 5});
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);
  L.control.attribution({ prefix: false, position: 'bottomleft' }).addAttribution('&copy; OpenStreetMap').addTo(map);
  var meMarker = null;
  function post(msg){ if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(msg)); }
  function report(moving){ var c = map.getCenter(); post({ type: 'move', lat: c.lat, lng: c.lng, moving: moving }); }
  map.on('movestart', function(){ report(true); });
  map.on('moveend', function(){ report(false); });
  map.on('click', function(e){ map.panTo(e.latlng); });
  window.flyTo = function(lat, lng, zoom){ map.flyTo([lat, lng], zoom || 17, { duration: 0.8 }); };
  window.setMe = function(lat, lng){
    var icon = L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [16, 16], iconAnchor: [8, 8] });
    if (!meMarker) meMarker = L.marker([lat, lng], { icon: icon, interactive: false }).addTo(map);
    else meMarker.setLatLng([lat, lng]);
  };
  ${start ? `window.setMe(${start.lat}, ${start.lng}); report(false);` : ""}
</script></body></html>`;
}

export function MapPicker({
  open,
  initial,
  onPick,
  onClose,
  confirmLabel = "Confirm destination",
}: {
  open: boolean;
  initial?: Coords;
  onPick: (coords: Coords) => void;
  onClose: () => void;
  confirmLabel?: string;
}) {
  const insets = useSafeAreaInsets();
  const webRef = useRef<WebView>(null);
  const [start, setStart] = useState<Coords | null>(initial ?? null);
  const [me, setMe] = useState<Coords | null>(initial ?? null);
  const [resolved, setResolved] = useState<boolean>(!!initial);
  const [coords, setCoords] = useState<Coords | null>(initial ?? null);
  const [moving, setMoving] = useState(false);
  const [placeName, setPlaceName] = useState<string | null>(null);
  const [placeAddress, setPlaceAddress] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);

  const [query, setQuery] = useState("");
  const [results, setResults] = useState<JourneyDestination[]>([]);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);

  // Open on the user's real position when the caller gave none.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setResults([]);
    setSearched(false);
    if (initial) {
      setStart(initial);
      setMe(initial);
      setCoords(initial);
      setResolved(true);
      return;
    }
    let cancelled = false;
    setResolved(false);
    (async () => {
      try {
        const perm = await Location.requestForegroundPermissionsAsync();
        if (perm.status === "granted") {
          const pos =
            (await Location.getLastKnownPositionAsync({ maxAge: 60_000, requiredAccuracy: 200 })) ??
            (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
          if (!cancelled && pos) {
            const here = { lat: pos.coords.latitude, lng: pos.coords.longitude };
            setStart(here);
            setMe(here);
            setCoords(here);
          }
        }
      } catch {
        /* no fix: the map opens unpinned */
      }
      if (!cancelled) setResolved(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, initial?.lat, initial?.lng]);

  // Search the place name while typing.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      setSearched(false);
      setSearching(false);
      return;
    }
    setSearching(true);
    let alive = true;
    const t = setTimeout(() => {
      void searchDestinations(q, me ?? undefined)
        .then((r) => {
          if (!alive) return;
          setResults(r);
          setSearched(true);
        })
        .catch(() => alive && setResults([]))
        .finally(() => alive && setSearching(false));
    }, 400);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, me?.lat, me?.lng]);

  // Name the spot under the pin once the map settles (debounced: Nominatim allows ~1 request/second).
  useEffect(() => {
    if (!open || !coords || moving) return;
    let alive = true;
    setNaming(true);
    const t = setTimeout(() => {
      void reverseGeocodeOsm(coords.lat, coords.lng)
        .then((res) => {
          if (!alive) return;
          setPlaceName(res?.name ?? null);
          setPlaceAddress(res?.address ?? null);
        })
        .catch(() => alive && (setPlaceName(null), setPlaceAddress(null)))
        .finally(() => alive && setNaming(false));
    }, 700);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [open, coords?.lat, coords?.lng, moving]);

  const html = useMemo(() => mapHtml(start), [start?.lat, start?.lng]);

  const flyTo = useCallback((c: Coords, zoom = 17) => {
    webRef.current?.injectJavaScript(`window.flyTo(${c.lat}, ${c.lng}, ${zoom}); true;`);
  }, []);

  const pickSearchResult = (p: JourneyDestination) => {
    Keyboard.dismiss();
    setQuery("");
    setResults([]);
    setSearched(false);
    if (typeof p.lat === "number" && typeof p.lng === "number") {
      setCoords({ lat: p.lat, lng: p.lng });
      setPlaceName(p.name);
      setPlaceAddress(p.address ?? null);
      flyTo({ lat: p.lat, lng: p.lng });
    }
  };

  const showResults = query.trim().length >= 2;
  const sheetTitle = placeName || (coords ? "Dropped pin" : "Move the map to choose");
  const sheetSub = coords
    ? placeAddress || `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`
    : "Search above or drag the map under the pin";

  return (
    <Modal visible={open} animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.container}>
        {open && Platform.OS === "android" ? <StatusBar translucent backgroundColor="transparent" /> : null}

        {resolved ? (
          <WebView
            ref={webRef}
            key={start ? `${start.lat},${start.lng}` : "none"}
            originWhitelist={["*"]}
            source={{ html, baseUrl: OSM_REFERER_BASE_URL }}
            onMessage={(e: any) => {
              try {
                const m = JSON.parse(e.nativeEvent.data);
                if (m?.type === "move" && typeof m.lat === "number" && typeof m.lng === "number") {
                  setMoving(!!m.moving);
                  if (!m.moving) setCoords({ lat: m.lat, lng: m.lng });
                }
              } catch {
                /* ignore */
              }
            }}
            style={styles.web}
          />
        ) : (
          <View style={[styles.web, styles.centered]}>
            <ActivityIndicator color={colors.primary} />
          </View>
        )}

        {/* Centre pin: its tip sits exactly on the map centre. */}
        {resolved ? (
          <View pointerEvents="none" style={styles.pinWrap}>
            <View style={[styles.pin, moving && styles.pinLifted]}>
              <MapPin size={PIN_HEIGHT} color={colors.primary} fill={colors.card} strokeWidth={2} />
            </View>
            <View style={[styles.pinShadow, moving && styles.pinShadowSmall]} />
          </View>
        ) : null}

        {/* Floating search */}
        <View style={[styles.top, { paddingTop: insets.top + 8 }]} pointerEvents="box-none">
          <View style={styles.searchRow}>
            <Pressable onPress={onClose} style={styles.roundBtn} accessibilityLabel="Close map">
              <ArrowLeft size={20} color={colors.foreground} />
            </Pressable>
            <View style={styles.searchBar}>
              <Search size={18} color={colors.mutedForeground} />
              <TextInput
                testID="map-picker-search"
                style={styles.searchInput}
                placeholder="Search a place or address"
                placeholderTextColor={colors.mutedForeground}
                value={query}
                onChangeText={setQuery}
                autoCorrect={false}
                returnKeyType="search"
              />
              {query ? (
                <Pressable onPress={() => setQuery("")} hitSlop={8} accessibilityLabel="Clear search">
                  <X size={16} color={colors.mutedForeground} />
                </Pressable>
              ) : null}
            </View>
          </View>

          {showResults ? (
            <View style={styles.results}>
              {searching ? <Text style={styles.resultNote}>Searching...</Text> : null}
              {!searching && searched && results.length === 0 ? (
                <Text style={styles.resultNote}>No places found. Try another name or add the area.</Text>
              ) : null}
              {results.slice(0, 6).map((p) => (
                <Pressable
                  key={`${p.id ?? p.name}-${p.lat}-${p.lng}`}
                  onPress={() => pickSearchResult(p)}
                  style={styles.resultItem}
                >
                  <MapPin size={16} color={colors.mutedForeground} />
                  <View style={styles.resultText}>
                    <Text style={styles.resultTitle} numberOfLines={1}>
                      {p.name}
                    </Text>
                    {p.address ? (
                      <Text style={styles.resultSub} numberOfLines={1}>
                        {p.address}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>

        {/* Locate me */}
        {me && resolved ? (
          <Pressable
            onPress={() => flyTo(me)}
            style={[styles.roundBtn, styles.locateBtn]}
            accessibilityLabel="Centre on my location"
          >
            <LocateFixed size={20} color={colors.primary} />
          </Pressable>
        ) : null}

        {/* Bottom sheet */}
        <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 12) + 4 }]}>
          <View style={styles.sheetHandle} />
          <View style={styles.sheetRow}>
            <View style={styles.sheetIcon}>
              <MapPin size={18} color={colors.primary} />
            </View>
            <View style={styles.sheetText}>
              <Text style={styles.sheetTitle} numberOfLines={1}>
                {moving ? "Moving..." : sheetTitle}
              </Text>
              <Text style={styles.sheetSub} numberOfLines={2}>
                {naming && !placeName ? "Finding address..." : sheetSub}
              </Text>
            </View>
          </View>
          <AppButton size="lg" disabled={!coords || moving} onPress={() => coords && onPick(coords)}>
            {confirmLabel}
          </AppButton>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  web: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
  centered: { alignItems: "center", justifyContent: "center" },

  pinWrap: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0, alignItems: "center", justifyContent: "center" },
  // The icon's tip is its bottom edge: shift up by its height so the tip lands on the centre.
  pin: { marginBottom: PIN_HEIGHT },
  pinLifted: { marginBottom: PIN_HEIGHT + 10 },
  pinShadow: {
    position: "absolute",
    width: 12,
    height: 5,
    borderRadius: 6,
    backgroundColor: "rgba(0,0,0,0.3)",
  },
  pinShadowSmall: { width: 8, height: 3, opacity: 0.6 },

  top: { position: "absolute", left: 0, right: 0, top: 0, paddingHorizontal: 12, gap: 8 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  roundBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.card,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  searchBar: {
    flex: 1,
    height: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    borderRadius: 22,
    backgroundColor: colors.card,
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  searchInput: { flex: 1, fontSize: 15, color: colors.foreground, paddingVertical: 0 },
  results: {
    borderRadius: radii.lg,
    backgroundColor: colors.card,
    paddingVertical: 4,
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 5,
  },
  resultNote: { paddingHorizontal: 16, paddingVertical: 12, fontSize: 13, color: colors.mutedForeground },
  resultItem: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 11 },
  resultText: { flex: 1 },
  resultTitle: { fontSize: 14, fontWeight: "600", color: colors.foreground },
  resultSub: { fontSize: 12, color: colors.mutedForeground, marginTop: 1 },

  locateBtn: { position: "absolute", right: 14, bottom: 190 },

  sheet: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 14,
    backgroundColor: colors.card,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: -3 },
    elevation: 10,
  },
  sheetHandle: { alignSelf: "center", width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border },
  sheetRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  sheetIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.muted,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetText: { flex: 1 },
  sheetTitle: { fontSize: 16, fontWeight: "700", color: colors.foreground },
  sheetSub: { fontSize: 13, color: colors.mutedForeground, marginTop: 2 },
});
