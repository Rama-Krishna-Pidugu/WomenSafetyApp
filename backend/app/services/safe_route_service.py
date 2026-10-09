"""Real safe-route suggestions.

Routes come from public OSRM routing instances (real OSM road geometry, no
straight-line placeholders). Each route is then scored for personal-safety
using live OpenStreetMap facility data around the corridor:

  * coverage of police / hospital / pharmacy / ATM / fire station / shelter
    facilities within 150 m of the path,
  * detour ratio (predictable, direct paths are easier to follow),
  * relative length against the other alternatives.
"""

import asyncio
import math
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Tuple

import httpx

from app.core.logging import logger
from app.services.places_service import find_along_area, haversine_m

OSRM_ENDPOINTS: Tuple[str, ...] = (
    "https://routing.openstreetmap.de/routed-foot/route/v1/foot",
    "https://router.project-osrm.org/route/v1/driving",
)
OSRM_TIMEOUT_S = 10.0
POI_RADIUS_M = 150.0
MAX_ROUTE_POINTS = 110
MAX_CORRIDOR_POIS = 150

SCORE_KINDS: Tuple[str, ...] = (
    "police",
    "hospital",
    "shelter",
    "pharmacy",
    "fire_station",
    "atm",
)


def _decode_points(geometry: Dict[str, Any]) -> List[Tuple[float, float]]:
    coordinates = geometry.get("coordinates") or []
    return [(float(pair[1]), float(pair[0])) for pair in coordinates if len(pair) >= 2]


def _decimate(points: List[Tuple[float, float]], max_points: int = MAX_ROUTE_POINTS) -> List[Tuple[float, float]]:
    if len(points) <= max_points:
        return points
    step = math.ceil(len(points) / max_points)
    sampled = points[::step]
    if sampled[-1] != points[-1]:
        sampled.append(points[-1])
    return sampled


def _point_segment_m(
    p_lat: float,
    p_lng: float,
    a_lat: float,
    a_lng: float,
    b_lat: float,
    b_lng: float,
) -> float:
    lat_scale = 111320.0
    lng_scale = 111320.0 * math.cos(math.radians((a_lat + b_lat) / 2))
    px = (p_lng - a_lng) * lng_scale
    py = (p_lat - a_lat) * lat_scale
    bx = (b_lng - a_lng) * lng_scale
    by = (b_lat - a_lat) * lat_scale
    segment_len_sq = bx * bx + by * by
    if segment_len_sq == 0:
        return math.hypot(px, py)
    t = max(0.0, min(1.0, (px * bx + py * by) / segment_len_sq))
    return math.hypot(px - t * bx, py - t * by)


def _distance_to_polyline_m(lat: float, lng: float, points: Sequence[Tuple[float, float]]) -> float:
    if not points:
        return float("inf")
    if len(points) == 1:
        return haversine_m(lat, lng, points[0][0], points[0][1])
    best = float("inf")
    for index in range(len(points) - 1):
        a_lat, a_lng = points[index]
        b_lat, b_lng = points[index + 1]
        distance = _point_segment_m(lat, lng, a_lat, a_lng, b_lat, b_lng)
        if distance < best:
            best = distance
    return best


async def _fetch_routes(
    origin_lat: float, origin_lng: float, dest_lat: float, dest_lng: float
) -> Tuple[List[Dict[str, Any]], str]:
    coordinates = f"{origin_lng},{origin_lat};{dest_lng},{dest_lat}"
    params = {
        "alternatives": "true",
        "overview": "full",
        "geometries": "geojson",
        "steps": "false",
    }
    async with httpx.AsyncClient(timeout=httpx.Timeout(OSRM_TIMEOUT_S), follow_redirects=True) as client:
        for endpoint in OSRM_ENDPOINTS:
            try:
                response = await client.get(
                    f"{endpoint}/{coordinates}",
                    params=params,
                    headers={"User-Agent": "WomenSafetyApp/1.0 (safe-routes)"},
                )
                if response.status_code != 200:
                    logger.warning("[SafeRoute] OSRM %s -> HTTP %s", endpoint, response.status_code)
                    continue
                payload = response.json()
                if payload.get("code") != "Ok":
                    logger.warning("[SafeRoute] OSRM %s -> code %s", endpoint, payload.get("code"))
                    continue
                routes = payload.get("routes") or []
                if routes:
                    return routes, endpoint.split("/")[2]
            except Exception as exc:  # noqa: BLE001
                logger.warning("[SafeRoute] OSRM %s failed: %s", endpoint, exc)
    return [], ""


async def _corridor_pois(
    min_lat: float, min_lng: float, max_lat: float, max_lng: float
) -> Optional[List[Dict[str, Any]]]:
    """Facilities inside the route bbox, or ``None`` when data is unavailable."""
    try:
        pois = await find_along_area(
            min_lat, min_lng, max_lat, max_lng, kinds=SCORE_KINDS, per_kind=35
        )
        if pois is None:
            return None
        return pois[:MAX_CORRIDOR_POIS]
    except Exception as exc:  # noqa: BLE001
        logger.warning("[SafeRoute] corridor POI lookup failed: %s", exc)
        return None


def _score_route(
    route: Dict[str, Any],
    poi_count: Optional[int],
    straight_m: float,
    shortest_m: float,
) -> Tuple[float, str, List[str]]:
    distance_m = float(route.get("distance_m") or route.get("distance") or 0.0)
    detour = distance_m / straight_m if straight_m > 0 else 1.0
    # Start below 100 so facility bonuses and geometry penalties can actually
    # tell alternatives apart instead of every route clamping to the ceiling.
    score = 85.0
    reasons: List[str] = []

    if poi_count is None:
        reasons.append("Live facility feed unavailable - geometry only")
    elif poi_count > 0:
        score += min(15.0, poi_count * 3.0)
        reasons.append(f"{poi_count} safe facilities within {int(POI_RADIUS_M)} m of this path")
    else:
        score -= 15.0
        reasons.append(f"No verified safe facilities within {int(POI_RADIUS_M)} m")

    if detour > 1.15:
        penalty = min(25.0, (detour - 1.15) * 60.0)
        score -= penalty
        reasons.append(f"Indirect path ({detour:.2f}x longer than straight line)")
    else:
        reasons.append(f"Direct path (detour {detour:.2f}x)")

    if shortest_m > 0 and distance_m > shortest_m:
        length_penalty = min(15.0, (distance_m - shortest_m) / 100.0)
        score -= length_penalty

    score = max(0.0, min(100.0, score))
    if score >= 75:
        risk = "low"
    elif score >= 55:
        risk = "medium"
    else:
        risk = "high"
    return round(score, 1), risk, reasons


async def get_safe_routes(
    origin_lat: float,
    origin_lng: float,
    dest_lat: float,
    dest_lng: float,
    max_routes: int = 3,
    destination_name: Optional[str] = None,
) -> Dict[str, Any]:
    straight_m = haversine_m(origin_lat, origin_lng, dest_lat, dest_lng)
    if straight_m < 50:
        return {
            "source": "unavailable",
            "fetched_at": datetime.now(timezone.utc).isoformat(),
            "straight_distance_m": round(straight_m),
            "routes": [],
            "note": "destination too close for routing",
        }

    # Facility lookup and routing are independent: run them together so the
    # slow Overpass call never adds to the OSRM latency.
    pad = 0.004 + (straight_m / 111320.0) * 0.3
    poi_task = asyncio.create_task(
        _corridor_pois(
            min(origin_lat, dest_lat) - pad,
            min(origin_lng, dest_lng) - pad,
            max(origin_lat, dest_lat) + pad,
            max(origin_lng, dest_lng) + pad,
        )
    )
    try:
        raw_routes, host = await _fetch_routes(origin_lat, origin_lng, dest_lat, dest_lng)
    except asyncio.CancelledError:
        poi_task.cancel()
        raise
    if not raw_routes:
        poi_task.cancel()
        return {
            "source": "unavailable",
            "fetched_at": datetime.now(timezone.utc).isoformat(),
            "straight_distance_m": round(straight_m),
            "routes": [],
            "note": "routing upstream unavailable",
        }

    prepared: List[Dict[str, Any]] = []
    for raw in raw_routes:
        points = _decode_points(raw.get("geometry") or {})
        if len(points) < 2:
            continue
        prepared.append(
            {
                "distance_m": float(raw.get("distance") or 0.0),
                "duration_s": float(raw.get("duration") or 0.0),
                "points": points,
            }
        )
    if not prepared:
        poi_task.cancel()
        return {
            "source": "unavailable",
            "fetched_at": datetime.now(timezone.utc).isoformat(),
            "straight_distance_m": round(straight_m),
            "routes": [],
            "note": "routing returned no usable geometry",
        }

    try:
        pois = await poi_task
    except asyncio.CancelledError:
        poi_task.cancel()
        raise
    except Exception as exc:  # noqa: BLE001
        logger.warning("[SafeRoute] corridor POI lookup failed: %s", exc)
        pois = None
    shortest_m = min(route["distance_m"] for route in prepared)

    scored: List[Dict[str, Any]] = []
    for route in prepared:
        nearby_count: Optional[int] = None
        if pois is not None:
            nearby_count = sum(
                1
                for poi in pois
                if _distance_to_polyline_m(poi["lat"], poi["lng"], route["points"]) <= POI_RADIUS_M
            )
        score, risk, reasons = _score_route(route, nearby_count, straight_m, shortest_m)
        points = _decimate(route["points"])
        scored.append(
            {
                "distance_m": round(route["distance_m"]),
                "duration_s": round(route["duration_s"]),
                "score": score,
                "risk": risk,
                "reasons": reasons,
                "poi_count": nearby_count if nearby_count is not None else 0,
                "detour_ratio": round(route["distance_m"] / straight_m, 2) if straight_m else 1.0,
                "points": [[round(lat, 6), round(lng, 6)] for lat, lng in points],
            }
        )

    scored.sort(key=lambda item: (-item["score"], item["distance_m"]))
    labels = []
    for index, route in enumerate(scored[:max_routes]):
        if index == 0:
            label = f"Safest route to {destination_name}" if destination_name else "Safest route"
        else:
            label = f"Alternate route {index + 1}"
        route_id = f"rt{index + 1}"
        route["id"] = route_id
        route["label"] = label
        route["detail"] = " · ".join(route["reasons"][:2])
        labels.append(route_id)

    return {
        "source": f"osrm:{host}",
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "straight_distance_m": round(straight_m),
        "poi_source_count": len(pois) if pois is not None else None,
        "routes": scored[:max_routes],
    }
