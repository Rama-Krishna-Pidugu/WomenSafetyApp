import React, { useEffect, useRef } from "react";
import { View, StyleSheet, ActivityIndicator } from "react-native";
import { WebView } from "react-native-webview";
import { colors } from "../../theme/tokens";

export interface LatLng {
  lat: number;
  lng: number;
}

export interface RoutePolyline {
  id: string;
  points: Array<[number, number]>; // [lat, lng]
  color?: string;
  isPrimary?: boolean;
}

export interface SafeSpotMarker {
  id: string;
  name: string;
  type: "police" | "hospital" | "shelter" | "pharmacy" | "atm" | "fire_station" | "store";
  lat: number;
  lng: number;
}

interface LiveTrackingMapViewProps {
  userLocation: LatLng;
  destination?: LatLng;
  routes?: RoutePolyline[];
  safeSpots?: SafeSpotMarker[];
  geofenceRadiusMeters?: number;
  showGeofence?: boolean;
  isFamilyView?: boolean;
  height?: number | string;
}

export function LiveTrackingMapView({
  userLocation,
  destination,
  routes = [],
  safeSpots = [],
  geofenceRadiusMeters = 500,
  showGeofence = false,
  isFamilyView = false,
  height = 280,
}: LiveTrackingMapViewProps) {
  const webViewRef = useRef<any>(null);

  // Generate Leaflet OpenStreetMap HTML bundle
  const generateMapHtml = () => {
    const destJson = destination ? JSON.stringify(destination) : "null";
    const routesJson = JSON.stringify(routes);
    const safeSpotsJson = JSON.stringify(safeSpots);
    const primaryColor = isFamilyView ? "#10B981" : colors.primary;

    return `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <style>
    html, body, #map { height: 100%; width: 100%; margin: 0; padding: 0; background: #0f172a; }
    .user-pulse-marker {
      width: 24px;
      height: 24px;
      background-color: #2563EB;
      border: 3.5px solid #ffffff;
      border-radius: 50%;
      box-shadow: 0 0 16px #2563EB;
      animation: pulse 1.8s infinite;
    }
    @keyframes pulse {
      0% { transform: scale(0.92); box-shadow: 0 0 0 0 rgba(37, 99, 235, 0.8); }
      70% { transform: scale(1.18); box-shadow: 0 0 0 18px rgba(37, 99, 235, 0); }
      100% { transform: scale(0.92); box-shadow: 0 0 0 0 rgba(37, 99, 235, 0); }
    }
    .dest-marker {
      background: #10B981;
      border: 2px solid white;
      border-radius: 50%;
      width: 18px;
      height: 18px;
      box-shadow: 0 2px 6px rgba(0,0,0,0.3);
    }
    .map-badge {
      position: absolute;
      top: 10px;
      left: 10px;
      z-index: 1000;
      background: rgba(15, 23, 42, 0.85);
      backdrop-filter: blur(4px);
      border: 1px solid #334155;
      border-radius: 12px;
      padding: 5px 10px;
      color: #38bdf8;
      font-size: 11px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 5px;
    }
    .blue-dot-icon {
      width: 10px;
      height: 10px;
      background: #2563eb;
      border: 1.5px solid #fff;
      border-radius: 50%;
      display: inline-block;
    }
  </style>
</head>
<body>
  <div class="map-badge"><span class="blue-dot-icon"></span> My Current Location</div>
  <div id="map"></div>
  <script>
    var map = L.map('map', { zoomControl: false }).setView([${userLocation.lat}, ${userLocation.lng}], 15);
    
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap contributors'
    }).addTo(map);

    // Blue Accuracy Aura Circle around User Location
    var userAccuracyCircle = L.circle([${userLocation.lat}, ${userLocation.lng}], {
      color: '#2563EB',
      fillColor: '#3B82F6',
      fillOpacity: 0.15,
      weight: 1.5,
      radius: 120
    }).addTo(map);

    // Custom Blue Dot Pulse Icon for User Location
    var userIcon = L.divIcon({
      className: 'user-pulse-marker',
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });

    var userMarker = L.marker([${userLocation.lat}, ${userLocation.lng}], { icon: userIcon }).addTo(map);
    userMarker.bindPopup("<b>${isFamilyView ? "Family Member" : "📍 My Current Location"}</b><br>Live GPS Active (4s sync)");

    var destMarker = null;
    var destination = ${destJson};
    if (destination) {
      var destIcon = L.divIcon({
        className: 'dest-marker',
        iconSize: [18, 18],
        iconAnchor: [9, 9]
      });
      destMarker = L.marker([destination.lat, destination.lng], { icon: destIcon }).addTo(map);
      destMarker.bindPopup("<b>Destination</b>");
    }

    var geofenceCircle = null;
    if (${showGeofence}) {
      geofenceCircle = L.circle([${userLocation.lat}, ${userLocation.lng}], {
        color: '#3B82F6',
        fillColor: '#3B82F6',
        fillOpacity: 0.18,
        weight: 2.5,
        radius: ${geofenceRadiusMeters}
      }).addTo(map);
    }

    // Draw route polylines
    var polylines = [];
    var routesData = ${routesJson};
    if (routesData && routesData.length > 0) {
      routesData.forEach(function(r) {
        var pl = L.polyline(r.points, {
          color: r.color || (r.isPrimary ? '#6366F1' : '#94A3B8'),
          weight: r.isPrimary ? 5 : 3,
          dashArray: r.isPrimary ? null : '6, 8',
          opacity: r.isPrimary ? 0.9 : 0.6
        }).addTo(map);
        polylines.push(pl);
      });
    }

    // Draw safe spots markers (Police, Hospital, Shelter, Pharmacy, ...)
    var safeSpotsData = ${safeSpotsJson};
    if (safeSpotsData && safeSpotsData.length > 0) {
      var spotColors = {
        police: '#3B82F6',
        hospital: '#EF4444',
        shelter: '#8B5CF6',
        pharmacy: '#10B981',
        atm: '#F59E0B',
        fire_station: '#F97316',
        store: '#06B6D4'
      };
      var spotLabels = {
        police: 'Police Station',
        hospital: 'Hospital',
        shelter: 'Safe Shelter',
        pharmacy: 'Pharmacy',
        atm: 'ATM',
        fire_station: 'Fire Station',
        store: '24/7 Store'
      };
      safeSpotsData.forEach(function(spot) {
        var bgColor = spotColors[spot.type] || '#8B5CF6';
        var iconHtml = '<div style="background:' + bgColor + ';width:16px;height:16px;border-radius:50%;border:2px solid white;box-shadow:0 2px 4px rgba(0,0,0,0.3)"></div>';
        var spotIcon = L.divIcon({ className: '', html: iconHtml, iconSize: [16, 16], iconAnchor: [8, 8] });
        var label = spotLabels[spot.type] || spot.type;
        L.marker([spot.lat, spot.lng], { icon: spotIcon }).addTo(map).bindPopup("<b>" + spot.name + "</b><br>" + label);
      });
    }

    // Function called via WebView message to update live position without page reload
    window.updateUserLocation = function(lat, lng) {
      var newPos = [lat, lng];
      userMarker.setLatLng(newPos);
      if (userAccuracyCircle) {
        userAccuracyCircle.setLatLng(newPos);
      }
      map.panTo(newPos, { animate: true, duration: 1.0 });
      if (geofenceCircle) {
        geofenceCircle.setLatLng(newPos);
      }
    };
  </script>
</body>
</html>`;
  };

  // Push location updates seamlessly into Leaflet JS engine
  useEffect(() => {
    if (webViewRef.current && userLocation) {
      const js = `if (window.updateUserLocation) { window.updateUserLocation(${userLocation.lat}, ${userLocation.lng}); } true;`;
      webViewRef.current.injectJavaScript(js);
    }
  }, [userLocation.lat, userLocation.lng]);

  return (
    <View style={[styles.container, { height: height as any }]}>
      <WebView
        ref={webViewRef}
        originWhitelist={["*"]}
        source={{ html: generateMapHtml() }}
        style={styles.webView}
        scrollEnabled={false}
        renderLoading={() => (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        )}
        startInLoadingState={true}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: "100%",
    borderRadius: 16,
    overflow: "hidden",
    backgroundColor: "#0f172a",
    borderWidth: 1,
    borderColor: colors.border,
  },
  webView: {
    flex: 1,
    backgroundColor: "transparent",
  },
  loadingContainer: {
    ...StyleSheet.absoluteFill as any,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#0f172a",
  },
});
