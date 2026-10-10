import { useMemo } from 'react';
import { WebView } from 'react-native-webview';
import type { RiskCell } from './riskApi';
import { RISK_COLORS } from './RiskBadge';

// Leaflet + OpenStreetMap, same WebView approach as MapPicker. Cells are drawn as coloured rectangles.
// Data is embedded as JSON with "<" escaped so report text can never close the script tag.
export function riskMapHtml(center: { lat: number; lng: number }, cells: RiskCell[]): string {
  const data = JSON.stringify({
    center,
    colors: RISK_COLORS,
    cells: cells.map((c) => ({ id: c.id, level: c.level, score: c.score, b: c.bounds })),
  }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#map{height:100%;margin:0;padding:0}</style>
</head><body><div id="map"></div><script>
  var D = ${data};
  var map = L.map('map', { zoomControl: false }).setView([D.center.lat, D.center.lng], 14);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
  L.circleMarker([D.center.lat, D.center.lng], { radius: 7, color: '#fff', weight: 2, fillColor: '#6366f1', fillOpacity: 1 }).addTo(map);
  D.cells.forEach(function(c){
    var col = D.colors[c.level];
    L.rectangle([[c.b.south, c.b.west], [c.b.north, c.b.east]], { color: col, weight: 0, fillColor: col, fillOpacity: 0.2 + 0.4 * (c.score / 100) })
      .on('click', function(){ if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify({ id: c.id })); })
      .addTo(map);
  });
</script></body></html>`;
}

export function RiskHeatMap({
  center,
  cells,
  onSelect,
}: {
  center: { lat: number; lng: number };
  cells: RiskCell[];
  onSelect: (id: string) => void;
}) {
  const html = useMemo(() => riskMapHtml(center, cells), [center, cells]);
  return (
    <WebView
      testID="risk-map"
      originWhitelist={['*']}
      source={{ html }}
      style={{ flex: 1 }}
      onMessage={(e: any) => {
        try {
          const m = JSON.parse(e.nativeEvent.data);
          if (typeof m.id === 'string') onSelect(m.id);
        } catch {
          /* ignore */
        }
      }}
    />
  );
}
