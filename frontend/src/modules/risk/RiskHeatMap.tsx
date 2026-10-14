import { useMemo } from 'react';
import { WebView } from 'react-native-webview';
import type { RiskCell, SimulatedRiskZone } from './riskApi';
import { RISK_COLORS } from './RiskBadge';
import { OSM_REFERER_BASE_URL } from '../../constants/map.constants';

export function riskMapHtml(
  center: { lat: number; lng: number },
  cells: RiskCell[],
  selectedPoint?: { lat: number; lng: number } | null,
  simulatedZones?: SimulatedRiskZone[],
  showSimulated = true
): string {
  const data = JSON.stringify({
    center,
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
      signals: c.signals,
    })),
    simulatedZones: (simulatedZones || []).map((z) => ({
      id: z.id,
      name: z.region_name,
      level: z.risk_level,
      score: z.risk_score,
      center_lat: z.center_lat,
      center_lng: z.center_lng,
      b: z.bounds,
      total: z.total_incidents,
      dominant: z.dominant_crime_type,
    })),
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <style>
    html, body, #map { height: 100%; margin: 0; padding: 0; background: #0f172a; position: relative; }
    .custom-popup .leaflet-popup-content-wrapper {
      background: #1e293b;
      color: #f8fafc;
      border-radius: 8px;
      padding: 4px;
    }
    .custom-popup .leaflet-popup-tip { background: #1e293b; }
    .sim-banner {
      position: absolute;
      top: 10px;
      left: 50%;
      transform: translateX(-50%);
      background: #b91c1c;
      color: #ffffff;
      padding: 6px 14px;
      border-radius: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.5px;
      z-index: 1000;
      box-shadow: 0 2px 8px rgba(0,0,0,0.35);
      pointer-events: none;
      text-align: center;
      max-width: 90%;
      white-space: nowrap;
    }
  </style>
</head>
<body>
  <div id="map"></div>
  <script>
    var D = ${data};
    var map = L.map('map', { zoomControl: true }).setView([D.center.lat, D.center.lng], 13);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap'
    }).addTo(map);

    // Persistent disclaimer banner if simulation overlay is present
    if (D.showSimulated && D.simulatedZones && D.simulatedZones.length > 0) {
      var banner = document.createElement('div');
      banner.className = 'sim-banner';
      banner.innerText = 'SIMULATION DATA — NOT VERIFIED CRIME STATISTICS';
      document.body.appendChild(banner);
    }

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

    // Render Real Verified Risk Cells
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

    // Render Simulated Benchmark Zones (Dashed Border Overlay)
    if (D.showSimulated && D.simulatedZones) {
      D.simulatedZones.forEach(function(z) {
        var col = D.colors[z.level] || '#f59e0b';
        var rect = L.rectangle([[z.b.south, z.b.west], [z.b.north, z.b.east]], {
          color: col,
          weight: 2,
          dashArray: '8, 8',
          fillColor: col,
          fillOpacity: 0.16
        }).addTo(map);

        rect.bindTooltip("[SIMULATION BENCHMARK] " + z.name + " (" + z.dominant + ")", {
          permanent: false,
          direction: 'top'
        });

        rect.on('click', function(e) {
          L.DomEvent.stopPropagation(e);
          if (window.ReactNativeWebView) {
            window.ReactNativeWebView.postMessage(JSON.stringify({
              type: 'simulated_zone',
              id: z.id,
              lat: z.center_lat,
              lng: z.center_lng
            }));
          }
        });
      });
    }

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
  simulatedZones,
  showSimulated = true,
  onSelect,
  onSelectSimulatedZone,
  onSelectLocation,
}: {
  center: { lat: number; lng: number };
  cells: RiskCell[];
  selectedPoint?: { lat: number; lng: number } | null;
  simulatedZones?: SimulatedRiskZone[];
  showSimulated?: boolean;
  onSelect: (id: string) => void;
  onSelectSimulatedZone?: (zoneId: string) => void;
  onSelectLocation?: (coords: { lat: number; lng: number }) => void;
}) {
  const html = useMemo(
    () => riskMapHtml(center, cells, selectedPoint, simulatedZones, showSimulated),
    [center, cells, selectedPoint, simulatedZones, showSimulated]
  );

  return (
    <WebView
      testID="risk-map"
      originWhitelist={['*']}
      source={{ html, baseUrl: OSM_REFERER_BASE_URL }}
      style={{ flex: 1 }}
      onMessage={(e: any) => {
        try {
          const m = JSON.parse(e.nativeEvent.data);
          if (m.type === 'location' && typeof m.lat === 'number' && typeof m.lng === 'number') {
            if (onSelectLocation) {
              onSelectLocation({ lat: m.lat, lng: m.lng });
            }
          } else if (m.type === 'simulated_zone' && typeof m.id === 'string') {
            if (onSelectSimulatedZone) {
              onSelectSimulatedZone(m.id);
            }
            if (onSelectLocation && typeof m.lat === 'number' && typeof m.lng === 'number') {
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
