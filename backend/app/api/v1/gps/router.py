import math
from fastapi import APIRouter
from fastapi.responses import HTMLResponse
from app.schemas.gps import (
    GeofenceCheckRequest,
    GeofenceCheckResponse,
)

router = APIRouter(prefix="/gps", tags=["GPS Module"])


def calculate_haversine_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    earth_radius_m = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lng2 - lng1)
    a = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    return 2 * earth_radius_m * math.asin(math.sqrt(a))


async def track_web_page(session_id: str) -> HTMLResponse:
    html_content = f"""<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Live Location Tracking - Aegis SOS</title>
    <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
    <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
    <style>
        body {{ margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; }}
        #header {{ background: #1e293b; padding: 16px 24px; display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #334155; }}
        .badge {{ background: #ef4444; color: white; padding: 4px 12px; border-radius: 9999px; font-size: 0.875rem; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; }}
        .pulse {{ width: 8px; height: 8px; background: white; border-radius: 50%; animation: pulse 1.5s infinite; }}
        @keyframes pulse {{ 0% {{ opacity: 1; transform: scale(1); }} 50% {{ opacity: 0.4; transform: scale(1.3); }} 100% {{ opacity: 1; transform: scale(1); }} }}
        #map {{ width: 100%; height: calc(100vh - 73px); }}
        .info-card {{ position: absolute; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 1000; background: rgba(30, 41, 59, 0.95); backdrop-filter: blur(8px); border: 1px solid #334155; border-radius: 16px; padding: 16px 24px; width: 90%; max-width: 480px; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5); }}
    </style>
</head>
<body>
    <div id="header">
        <div style="font-weight: 700; font-size: 1.125rem;">Aegis Live Safety Tracking</div>
        <div class="badge"><div class="pulse"></div> LIVE</div>
    </div>
    <div id="map"></div>
    <div class="info-card">
        <div style="font-size: 0.875rem; color: #94a3b8; margin-bottom: 4px;">Tracking Session</div>
        <div style="font-size: 1.125rem; font-weight: 600; font-family: monospace; color: #38bdf8;">{session_id}</div>
        <div style="margin-top: 12px; font-size: 0.875rem; color: #cbd5e1; display: flex; justify-content: space-between;">
            <span>Status: Active</span>
            <span>Last Updated: Just now</span>
        </div>
    </div>
    <script>
        const map = L.map('map').setView([28.6139, 77.2090], 15);
        L.tileLayer('https://{{s}}.tile.openstreetmap.org/{{z}}/{{x}}/{{y}}.png', {{
            maxZoom: 19,
            attribution: '© OpenStreetMap'
        }}).addTo(map);
        L.marker([28.6139, 77.2090]).addTo(map).bindPopup("Live Location for Session: {session_id}").openPopup();
    </script>
</body>
</html>"""
    return HTMLResponse(content=html_content)


@router.post("/geofence/check", response_model=GeofenceCheckResponse)
async def check_geofence(payload: GeofenceCheckRequest):
    dist = calculate_haversine_meters(
        payload.current_lat, payload.current_lng,
        payload.center_lat, payload.center_lng
    )
    is_inside = dist <= payload.radius_meters
    return GeofenceCheckResponse(
        is_inside=is_inside,
        distance_meters=round(dist, 1),
        zone_name="Safe Corridor Zone"
    )
