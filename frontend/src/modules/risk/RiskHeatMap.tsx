import { useCallback, useEffect, useMemo, useRef } from 'react';
import { WebView } from 'react-native-webview';
import type { RiskCell, SimulatedRiskZone } from './riskApi';
import { RISK_COLORS } from './RiskBadge';
import { OSM_REFERER_BASE_URL } from '../../constants/map.constants';

type Coords = { lat: number; lng: number };

/**
 * Static map shell. It is built ONCE per mount: risk data, the selected point and the user dot are
 * pushed in afterwards through injectJavaScript, so tapping a cell or refreshing data never reloads
 * the WebView (which used to reset zoom/position and flash the whole map).
 */
export function riskMapHtml(center: Coords): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <style>
    html, body, #map { height: 100%; margin: 0; padding: 0; background: #0f172a; position: relative; }
    #map { touch-action: none; }
    .ctl { position: absolute; right: 12px; bottom: 16px; z-index: 1000; display: flex; flex-direction: column; gap: 10px; }
    .ctl button {
      width: 44px; height: 44px; border-radius: 22px; border: 0; background: #ffffff; color: #0f172a;
      font: 700 24px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 2px 8px rgba(0,0,0,0.35); -webkit-tap-highlight-color: transparent;
    }
    .ctl button:active { background: #e2e8f0; }
    .zoomgroup { display: flex; flex-direction: column; border-radius: 22px; box-shadow: 0 2px 8px rgba(0,0,0,0.35); overflow: hidden; }
    .zoomgroup button { border-radius: 0; box-shadow: none; }
    .zoomgroup button + button { border-top: 1px solid #e2e8f0; }
    .me-dot { width: 16px; height: 16px; border-radius: 50%; background: #3b82f6; border: 3px solid #fff; box-shadow: 0 0 0 6px rgba(59,130,246,.28); }
    .leaflet-tooltip { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  </style>
</head>
<body>
  <div id="map"></div>
  <div class="ctl">
    <button id="loc" aria-label="My location">&#9678;</button>
    <div class="zoomgroup">
      <button id="zin" aria-label="Zoom in">+</button>
      <button id="zout" aria-label="Zoom out">&minus;</button>
    </div>
  </div>
  <script>
    var map = L.map('map', {
      zoomControl: false,
      attributionControl: false,
      preferCanvas: true,
      zoomSnap: 0.5,
      zoomDelta: 1,
      minZoom: 4,
      maxZoom: 19,
      bounceAtZoomLimits: false,
      tapTolerance: 18,
      inertia: true,
      inertiaDeceleration: 2500,
      wheelPxPerZoomLevel: 80
    }).setView([${center.lat}, ${center.lng}], 13);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      updateWhenIdle: false,
      updateWhenZooming: false,
      keepBuffer: 4
    }).addTo(map);
    L.control.attribution({ prefix: false, position: 'bottomleft' }).addAttribution('&copy; OpenStreetMap').addTo(map);

    function post(msg) { if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(msg)); }

    var dataLayer = L.layerGroup().addTo(map);
    var meMarker = null;
    var meLatLng = null;
    var selMarker = null;

    function selIcon(latlng) {
      return L.circleMarker(latlng, { radius: 9, color: '#ffffff', weight: 3, fillColor: '#a855f7', fillOpacity: 1 });
    }

    window.setMe = function(lat, lng) {
      meLatLng = [lat, lng];
      var icon = L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] });
      if (!meMarker) meMarker = L.marker(meLatLng, { icon: icon, interactive: false, keyboard: false }).addTo(map);
      else meMarker.setLatLng(meLatLng);
    };

    window.setSelected = function(p) {
      if (selMarker) { map.removeLayer(selMarker); selMarker = null; }
      if (p) selMarker = selIcon([p.lat, p.lng]).addTo(map);
    };

    // Redraws the overlays only; the camera (centre/zoom) is never touched.
    window.render = function(D) {
      dataLayer.clearLayers();
      (D.cells || []).forEach(function(c) {
        var col = D.colors[c.level] || '#22c55e';
        var rect = L.rectangle([[c.b.south, c.b.west], [c.b.north, c.b.east]], {
          color: col, weight: 1, fillColor: col, fillOpacity: 0.25 + 0.45 * (c.score / 100)
        }).addTo(dataLayer);
        rect.on('click', function(e) {
          L.DomEvent.stopPropagation(e);
          post({ type: 'cell', id: c.id, lat: c.lat, lng: c.lng });
        });
      });
      if (D.showSimulated) {
        (D.simulatedZones || []).forEach(function(z) {
          var col = D.colors[z.level] || '#f59e0b';
          var rect = L.rectangle([[z.b.south, z.b.west], [z.b.north, z.b.east]], {
            color: col, weight: 2, dashArray: '8, 8', fillColor: col, fillOpacity: 0.16
          }).addTo(dataLayer);
          rect.bindTooltip('[SIMULATION BENCHMARK] ' + z.name + ' (' + z.dominant + ')', { permanent: false, direction: 'top' });
          rect.on('click', function(e) {
            L.DomEvent.stopPropagation(e);
            post({ type: 'simulated_zone', id: z.id, lat: z.center_lat, lng: z.center_lng });
          });
        });
      }
      window.setSelected(D.selected);
    };

    // Tap anywhere to inspect that point.
    map.on('click', function(e) {
      window.setSelected({ lat: e.latlng.lat, lng: e.latlng.lng });
      post({ type: 'location', lat: e.latlng.lat, lng: e.latlng.lng });
    });

    document.getElementById('zin').addEventListener('click', function() { map.zoomIn(); });
    document.getElementById('zout').addEventListener('click', function() { map.zoomOut(); });
    document.getElementById('loc').addEventListener('click', function() {
      if (meLatLng) map.flyTo(meLatLng, Math.max(map.getZoom(), 15), { duration: 0.7 });
    });
    // Keep the control buttons from also firing a map click.
    L.DomEvent.disableClickPropagation(document.querySelector('.ctl'));
  </script>
</body>
</html>`;
}

export function RiskHeatMap({
  center,
  cells,
  selectedPoint,
  simulatedZones,
  showSimulated = true,
  onSelect,
  onSelectSimulatedZone,
  onSelectLocation,
}: {
  center: Coords;
  cells: RiskCell[];
  selectedPoint?: Coords | null;
  simulatedZones?: SimulatedRiskZone[];
  showSimulated?: boolean;
  onSelect: (id: string) => void;
  onSelectSimulatedZone?: (zoneId: string) => void;
  onSelectLocation?: (coords: Coords) => void;
}) {
  const webRef = useRef<any>(null);
  const loadedRef = useRef(false);

  // The shell is fixed to the centre the map first opened on; later centre changes only move the dot.
  const initialCenter = useRef(center).current;
  const html = useMemo(() => riskMapHtml(initialCenter), [initialCenter]);

  const dataJson = useMemo(
    () =>
      JSON.stringify({
        selected: selectedPoint || null,
        colors: RISK_COLORS,
        showSimulated,
        cells: cells.map((c) => ({
          id: c.id,
          level: c.level,
          score: c.score,
          lat: c.lat,
          lng: c.lng,
          b: c.bounds,
        })),
        simulatedZones: (simulatedZones || []).map((z) => ({
          id: z.id,
          name: z.region_name,
          level: z.risk_level,
          score: z.risk_score,
          center_lat: z.center_lat,
          center_lng: z.center_lng,
          b: z.bounds,
          dominant: z.dominant_crime_type,
        })),
      }).replace(/</g, '\\u003c'),
    [cells, selectedPoint, simulatedZones, showSimulated]
  );

  const push = useCallback(() => {
    if (!loadedRef.current) return;
    webRef.current?.injectJavaScript?.(
      `window.setMe(${center.lat}, ${center.lng}); window.render(${dataJson}); true;`
    );
  }, [center.lat, center.lng, dataJson]);

  useEffect(() => {
    push();
  }, [push]);

  return (
    <WebView
      ref={webRef}
      testID="risk-map"
      originWhitelist={['*']}
      source={{ html, baseUrl: OSM_REFERER_BASE_URL }}
      style={{ flex: 1, backgroundColor: '#0f172a' }}
      javaScriptEnabled
      domStorageEnabled
      scrollEnabled={false}
      bounces={false}
      overScrollMode="never"
      nestedScrollEnabled
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      androidLayerType="hardware"
      setBuiltInZoomControls={false}
      onLoadEnd={() => {
        loadedRef.current = true;
        push();
      }}
      onMessage={(e: any) => {
        try {
          const m = JSON.parse(e.nativeEvent.data);
          if (m.type === 'location' && typeof m.lat === 'number' && typeof m.lng === 'number') {
            onSelectLocation?.({ lat: m.lat, lng: m.lng });
          } else if (m.type === 'simulated_zone' && typeof m.id === 'string') {
            onSelectSimulatedZone?.(m.id);
            if (typeof m.lat === 'number' && typeof m.lng === 'number') {
              onSelectLocation?.({ lat: m.lat, lng: m.lng });
            }
          } else if (m.type === 'cell' || typeof m.id === 'string') {
            onSelect(m.id);
            if (typeof m.lat === 'number' && typeof m.lng === 'number') {
              onSelectLocation?.({ lat: m.lat, lng: m.lng });
            }
          }
        } catch {
          /* ignore json parse failure */
        }
      }}
    />
  );
}
