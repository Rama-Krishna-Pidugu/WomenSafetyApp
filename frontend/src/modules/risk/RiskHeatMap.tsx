import { useMemo } from 'react';
import { WebView } from 'react-native-webview';
import type { RiskCell } from './riskApi';
import { RISK_COLORS } from './RiskBadge';

export function riskMapHtml(
  center: { lat: number; lng: number },
  cells: RiskCell[],
  selectedPoint?: { lat: number; lng: number } | null
): string {
  const data = JSON.stringify({
    center,
    selected: selectedPoint || null,
    colors: RISK_COLORS,
    cells: cells.map((c) => ({
      id: c.id,
      level: c.level,
      score: c.score,
      lat: c.lat,
      lng: c.lng,
      b: c.bounds,
      signals: c.signals,
    })),
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <style>
    html, body, #map { height: 100%; margin: 0; padding: 0; background: #0f172a; }
    .custom-popup .leaflet-popup-content-wrapper {
      background: #1e293b;
      color: #f8fafc;
      border-radius: 8px;
      padding: 4px;
    }
    .custom-popup .leaflet-popup-tip { background: #1e293b; }
  </style>
</head>
<body>
  <div id="map"></div>
  <script>
    var D = ${data};
    var map = L.map('map', { zoomControl: true }).setView([D.center.lat, D.center.lng], 14);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap'
    }).addTo(map);

    // Current location marker (pulsing blue dot)
    L.circleMarker([D.center.lat, D.center.lng], {
      radius: 8,
      color: '#ffffff',
      weight: 2,
      fillColor: '#3b82f6',
      fillOpacity: 1
    }).bindTooltip("Your Location", { permanent: false, direction: 'top' }).addTo(map);

    // Selected point marker if different from center
    var selectedMarker = null;
    if (D.selected) {
      selectedMarker = L.circleMarker([D.selected.lat, D.selected.lng], {
        radius: 9,
        color: '#ffffff',
        weight: 3,
        fillColor: '#a855f7',
        fillOpacity: 1
      }).addTo(map);
    }

    // Render Risk Cells
    D.cells.forEach(function(c) {
      var col = D.colors[c.level] || '#22c55e';
      var rect = L.rectangle([[c.b.south, c.b.west], [c.b.north, c.b.east]], {
        color: col,
        weight: 1,
        fillColor: col,
        fillOpacity: 0.25 + 0.45 * (c.score / 100)
      }).addTo(map);

      rect.on('click', function(e) {
        L.DomEvent.stopPropagation(e);
        if (window.ReactNativeWebView) {
          window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'cell', id: c.id, lat: c.lat, lng: c.lng }));
        }
      });
    });

    // Map click handler to inspect any arbitrary point
    map.on('click', function(e) {
      if (selectedMarker) {
        map.removeLayer(selectedMarker);
      }
      selectedMarker = L.circleMarker([e.latlng.lat, e.latlng.lng], {
        radius: 9,
        color: '#ffffff',
        weight: 3,
        fillColor: '#a855f7',
        fillOpacity: 1
      }).addTo(map);

      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'location',
          lat: e.latlng.lat,
          lng: e.latlng.lng
        }));
      }
    });
  </script>
</body>
</html>`;
}

export function RiskHeatMap({
  center,
  cells,
  selectedPoint,
  onSelect,
  onSelectLocation,
}: {
  center: { lat: number; lng: number };
  cells: RiskCell[];
  selectedPoint?: { lat: number; lng: number } | null;
  onSelect: (id: string) => void;
  onSelectLocation?: (coords: { lat: number; lng: number }) => void;
}) {
  const html = useMemo(() => riskMapHtml(center, cells, selectedPoint), [center, cells, selectedPoint]);

  return (
    <WebView
      testID="risk-map"
      originWhitelist={['*']}
      source={{ html }}
      style={{ flex: 1 }}
      onMessage={(e: any) => {
        try {
          const m = JSON.parse(e.nativeEvent.data);
          if (m.type === 'location' && typeof m.lat === 'number' && typeof m.lng === 'number') {
            if (onSelectLocation) {
              onSelectLocation({ lat: m.lat, lng: m.lng });
            }
          } else if (m.type === 'cell' || typeof m.id === 'string') {
            onSelect(m.id);
            if (onSelectLocation && typeof m.lat === 'number' && typeof m.lng === 'number') {
              onSelectLocation({ lat: m.lat, lng: m.lng });
            }
          }
        } catch {
          /* ignore json parse failure */
        }
      }}
    />
  );
}
