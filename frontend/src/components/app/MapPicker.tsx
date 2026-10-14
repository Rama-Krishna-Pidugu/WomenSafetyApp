import { useEffect, useState } from "react";
import { View, Text, Modal, Pressable, StyleSheet } from "react-native";
import { WebView } from "react-native-webview";
import * as Location from "expo-location";
import { X } from "lucide-react-native";
import { colors } from "../../theme/tokens";
import { AppButton } from "../ds/AppButton";
import { OSM_REFERER_BASE_URL } from "../../constants/map.constants";

// Leaflet + OpenStreetMap map. Tap (or drag the pin) to choose a point; coords post back to RN.
// `start` is null when no fix is available: the map opens on India with NO pin, so nothing can be
// "picked" until the user actually taps - a guessed city is never reported as a chosen location.
function mapHtml(start: { lat: number; lng: number } | null): string {
  const center = start ?? { lat: 20.5937, lng: 78.9629 };
  return `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#map{height:100%;margin:0;padding:0}</style>
</head><body><div id="map"></div><script>
  var map = L.map('map').setView([${center.lat}, ${center.lng}], ${start ? 16 : 5});
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
  var marker = null;
  function post(){ var ll = marker.getLatLng(); if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify({ lat: ll.lat, lng: ll.lng })); }
  function place(latlng){
    if (!marker) { marker = L.marker(latlng, { draggable: true }).addTo(map); marker.on('dragend', post); }
    else { marker.setLatLng(latlng); }
    post();
  }
  map.on('click', function(e){ place(e.latlng); });
  ${start ? `place([${start.lat}, ${start.lng}]);` : ""}
</script></body></html>`;
}

export function MapPicker({
  open,
  initial,
  onPick,
  onClose,
}: {
  open: boolean;
  initial?: { lat: number; lng: number };
  onPick: (coords: { lat: number; lng: number }) => void;
  onClose: () => void;
}) {
  const [start, setStart] = useState<{ lat: number; lng: number } | null>(initial ?? null);
  const [resolved, setResolved] = useState<boolean>(!!initial);
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(initial ?? null);

  // Open on the user's real position when the caller gave none.
  useEffect(() => {
    if (!open) return;
    if (initial) {
      setStart(initial);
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

  return (
    <Modal visible={open} animationType="slide" onRequestClose={onClose}>
      <View style={styles.container}>
        <View style={styles.header}>
          <Pressable onPress={onClose} style={styles.closeBtn} accessibilityLabel="Close map">
            <X size={20} color={colors.foreground} />
          </Pressable>
          <Text style={styles.title}>Choose location</Text>
          <View style={{ width: 36 }} />
        </View>

        {resolved ? (
        <WebView
          key={start ? `${start.lat},${start.lng}` : "none"}
          originWhitelist={["*"]}
          source={{ html: mapHtml(start), baseUrl: OSM_REFERER_BASE_URL }}
          onMessage={(e: any) => {
            try {
              const c = JSON.parse(e.nativeEvent.data);
              if (typeof c.lat === "number" && typeof c.lng === "number") setCoords(c);
            } catch {
              /* ignore */
            }
          }}
          style={styles.web}
        />
        ) : (
          <View style={styles.web} />
        )}

        <View style={styles.footer}>
          <Text style={styles.coords}>
            {coords ? `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}` : "Tap the map to drop a pin"}
          </Text>
          <AppButton size="lg" disabled={!coords} onPress={() => coords && onPick(coords)}>
            Use this location
          </AppButton>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  header: {
    height: 56,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  closeBtn: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  title: { fontSize: 16, fontWeight: "700", color: colors.foreground },
  web: { flex: 1 },
  footer: { padding: 16, gap: 10, borderTopWidth: 1, borderTopColor: colors.border },
  coords: { fontSize: 13, color: colors.mutedForeground, textAlign: "center", fontWeight: "600" },
});
