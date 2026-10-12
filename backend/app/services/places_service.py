"""Live nearby-places lookups sourced from OpenStreetMap.

Data sources (in priority order):
  1. Overpass API mirrors (precise amenity tags, radius search)
  2. Photon geocoder keyword search near the coordinates (fast fallback)

No fixture/mock coordinates are ever returned: when every upstream source
fails the caller receives an empty list and ``source="unavailable"``.
"""

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

import httpx

from app.core.logging import logger

OVERPASS_MIRRORS: Tuple[str, ...] = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
)
PHOTON_URL = "https://photon.komoot.io/api/"
# overpass-api.de answers an uncached 8km/6-kind query in ~10s and a cached
# one in ~4s; anything shorter times the primary mirror out on a cold cache.
OVERPASS_TIMEOUT_S = 10.0
PHOTON_TIMEOUT_S = 6.0
PHOTON_EARLY_STOP = 3
# Photon keyword search is a weak fallback (streets and company names sneak
# in), so only hand the answer over early when it covers several facility
# kinds; a thin result waits for the precise Overpass data instead.
PHOTON_MIN_PLACES = 4
PHOTON_MIN_KINDS = 3
TOTAL_BUDGET_S = 12.0
COOLDOWN_S = 60.0
CACHE_TTL_S = 60.0
MAX_KINDS = 10

# kind -> OSM tag filters matched by Overpass
KIND_TAGS: Dict[str, Tuple[Tuple[str, str], ...]] = {
    "police": (("amenity", "police"),),
    "hospital": (("amenity", "hospital"), ("amenity", "clinic"), ("amenity", "doctors")),
    "shelter": (("amenity", "shelter"), ("emergency", "shelter"), ("social_facility", "shelter")),
    "pharmacy": (("amenity", "pharmacy"),),
    "fire_station": (("amenity", "fire_station"),),
    "atm": (("amenity", "atm"),),
    "store": (("shop", "convenience"), ("shop", "supermarket")),
    # Nearby Help categories
    "ambulance": (("emergency", "ambulance_station"), ("amenity", "ambulance_station")),
    "women_support": (
        ("social_facility:for", "woman"),
        ("social_facility:for", "women"),
        ("social_facility:for", "girl"),
    ),
    "ngo": (("office", "ngo"), ("amenity", "community_centre"), ("amenity", "social_facility")),
    "transport": (("railway", "station"), ("railway", "halt"), ("public_transport", "station"), ("highway", "bus_stop")),
}

# Overpass returns elements in arbitrary order; keep at most this many per kind
# so dense amenities (ATMs) cannot crowd out police stations and hospitals.
PER_KIND_CAPS: Dict[str, int] = {
    "police": 4,
    "hospital": 4,
    "shelter": 4,
    "pharmacy": 3,
    "fire_station": 3,
    "atm": 2,
    "store": 2,
    "ambulance": 4,
    "women_support": 6,
    "ngo": 6,
    "transport": 6,
}

DEFAULT_KINDS: Tuple[str, ...] = (
    "police",
    "hospital",
    "shelter",
    "pharmacy",
    "fire_station",
    "atm",
)

KIND_LABELS: Dict[str, str] = {
    "police": "Police Station",
    "hospital": "Hospital",
    "shelter": "Safe Shelter",
    "pharmacy": "Pharmacy",
    "fire_station": "Fire Station",
    "atm": "ATM",
    "store": "24/7 Store",
    "ambulance": "Ambulance Station",
    "women_support": "Women's Help & Support Center",
    "ngo": "Community Support NGO",
    "transport": "Transit Station",
}

# kind -> search keywords for the Photon fallback, and OSM values Photon must
# report for the hit to be accepted (keeps the "real data only" guarantee).
PHOTON_TERMS: Dict[str, str] = {
    "police": "police station",
    "hospital": "hospital",
    "shelter": "shelter",
    "pharmacy": "pharmacy",
    "fire_station": "fire station",
    "atm": "ATM",
    "store": "convenience store",
}
PHOTON_ALLOWED_VALUES: Dict[str, frozenset] = {
    "police": frozenset({"police"}),
    "hospital": frozenset({"hospital", "clinic", "doctors"}),
    "shelter": frozenset({"shelter"}),
    "pharmacy": frozenset({"pharmacy"}),
    "fire_station": frozenset({"fire_station"}),
    "atm": frozenset({"atm"}),
    "store": frozenset({"convenience", "supermarket"}),
}

_cache: Dict[str, Tuple[float, Any]] = {}
_overpass_cooldown_until = 0.0
_photon_cooldown_until = 0.0


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    radius = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lon2 - lon1)
    a = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    return radius * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def _cache_get(key: str) -> Optional[Any]:
    entry = _cache.get(key)
    if not entry:
        return None
    ts, value = entry
    if time.monotonic() - ts > CACHE_TTL_S:
        _cache.pop(key, None)
        return None
    return value


def _cache_put(key: str, value: Any) -> None:
    if len(_cache) > 256:
        _cache.clear()
    _cache[key] = (time.monotonic(), value)


def _normalise_kinds(kinds: Optional[Sequence[str]]) -> List[str]:
    requested = [k for k in (kinds or DEFAULT_KINDS) if k in KIND_TAGS]
    if not requested:
        requested = list(DEFAULT_KINDS)
    return requested[:MAX_KINDS]


def _overpass_ql(kinds: Sequence[str], lat: float, lng: float, radius_m: int, per_kind: int = 40) -> str:
    """One `out` block per kind, so a dense kind (bus stops, ATMs) cannot crowd out police stations."""
    blocks: List[str] = []
    for i, kind in enumerate(kinds):
        clauses = ""
        for key, value in KIND_TAGS[kind]:
            clauses += f'node["{key}"="{value}"](around:{radius_m},{lat},{lng});'
            clauses += f'way["{key}"="{value}"](around:{radius_m},{lat},{lng});'
        blocks.append(f"({clauses})->.k{i};.k{i} out center {per_kind};")
    return "[out:json][timeout:10];" + "".join(blocks)


async def _first_success(
    client: httpx.AsyncClient, ql: str, mirrors: Sequence[str], wave_timeout: float
) -> Tuple[Optional[List[Dict[str, Any]]], str]:
    """Race the given mirrors, keep the first parseable 200 response."""
    headers = {"User-Agent": "WomenSafetyApp/1.0 (safe-places)"}
    tasks: Dict[asyncio.Task, str] = {
        asyncio.create_task(client.get(mirror, params={"data": ql}, headers=headers)): mirror
        for mirror in mirrors
    }
    pending = set(tasks)
    try:
        while pending:
            done, pending = await asyncio.wait(
                pending, return_when=asyncio.FIRST_COMPLETED, timeout=wave_timeout
            )
            if not done:
                break  # wave deadline reached with only slow/erroring mirrors left
            for task in done:
                mirror = tasks[task]
                try:
                    response = task.result()
                except Exception as exc:  # noqa: BLE001 - upstream failures are expected
                    logger.warning("[PlacesService] Overpass %s failed: %s", mirror, exc)
                    continue
                if response.status_code != 200:
                    logger.warning("[PlacesService] Overpass %s -> HTTP %s", mirror, response.status_code)
                    continue
                try:
                    payload = response.json()
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[PlacesService] Overpass %s bad payload: %s", mirror, exc)
                    continue
                elements = payload.get("elements")
                if isinstance(elements, list):
                    return elements, mirror
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        # Retrieve every result so failed mirror requests never log as
        # "Task exception was never retrieved".
        await asyncio.gather(*tasks, return_exceptions=True)
    return None, ""


async def _overpass_fetch(ql: str) -> Tuple[Optional[List[Dict[str, Any]]], str]:
    """Query Overpass mirrors (all at once, then a second wave on retry).

    The primary mirror answers intermittently (504/timeouts under load), so a
    single attempt is not enough; running each wave concurrently keeps the
    latency bounded instead of summing every timeout.
    """
    global _overpass_cooldown_until
    if time.monotonic() < _overpass_cooldown_until:
        return None, ""

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(OVERPASS_TIMEOUT_S), follow_redirects=True) as client:
            for attempt, mirrors in enumerate((OVERPASS_MIRRORS, OVERPASS_MIRRORS[:2])):
                elements, mirror = await _first_success(client, ql, mirrors, OVERPASS_TIMEOUT_S)
                if elements is not None:
                    return elements, mirror
                if attempt == 0:
                    await asyncio.sleep(1.0)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[PlacesService] Overpass query path failed: %s", exc)

    _overpass_cooldown_until = time.monotonic() + COOLDOWN_S
    return None, ""


def _parse_overpass(
    elements: List[Dict[str, Any]], kinds: Sequence[str], lat: float, lng: float, radius_m: int
) -> List[Dict[str, Any]]:
    allowed: Dict[str, frozenset] = {k: frozenset(v for _, v in KIND_TAGS[k]) for k in kinds}
    places: List[Dict[str, Any]] = []
    for element in elements:
        tags = element.get("tags") or {}
        center = element.get("center") or {}
        point_lat = element.get("lat") if element.get("lat") is not None else center.get("lat")
        point_lng = element.get("lon") if element.get("lon") is not None else center.get("lon")
        # `is None`, not falsiness: 0.0 is a valid latitude/longitude.
        if point_lat is None or point_lng is None:
            continue

        kind = None
        for candidate in kinds:
            for key, value in KIND_TAGS[candidate]:
                if tags.get(key) == value:
                    kind = candidate
                    break
            if kind:
                break
        if not kind:
            # e.g. an extra amenity returned by a broad query - classify loosely
            for candidate, values in allowed.items():
                if any(tags.get(k) in values for k in tags):
                    kind = candidate
                    break
        if not kind:
            continue

        distance_m = haversine_m(lat, lng, point_lat, point_lng)
        if distance_m > radius_m:
            continue

        name = (
            tags.get("name")
            or tags.get("name:en")
            or tags.get("operator")
            or KIND_LABELS[kind]
        )
        address = (
            tags.get("addr:street")
            or tags.get("addr:full")
            or tags.get("addr:suburb")
            or tags.get("addr:city")
            or f"{point_lat:.4f}, {point_lng:.4f}"
        )
        phone = tags.get("phone") or tags.get("contact:phone")
        places.append(
            {
                "id": f"{kind}:{element.get('type')}:{element.get('id')}",
                "kind": kind,
                "name": name,
                "lat": float(point_lat),
                "lng": float(point_lng),
                "distance_m": round(distance_m),
                "address": address,
                "phone": phone,
                "open_24h": (tags.get("opening_hours") == "24/7") or None,
                "emergency": (tags.get("emergency") in ("yes", "designated")) or None,
                "opening_hours": tags.get("opening_hours"),
                "website": tags.get("website") or tags.get("contact:website"),
                "operator": tags.get("operator"),
                "osm_id": element.get("id"),
            }
        )
    places.sort(key=lambda item: item["distance_m"])
    return places


def _parse_photon_features(
    kind: str, features: List[Dict[str, Any]], lat: float, lng: float, radius_m: int, per_kind: int
) -> List[Dict[str, Any]]:
    places: List[Dict[str, Any]] = []
    for feature in features:
        if len(places) >= per_kind:
            break
        properties = feature.get("properties") or {}
        coordinates = (feature.get("geometry") or {}).get("coordinates") or []
        if len(coordinates) < 2:
            continue
        if properties.get("osm_value") not in PHOTON_ALLOWED_VALUES.get(kind, frozenset()):
            continue
        point_lng, point_lat = float(coordinates[0]), float(coordinates[1])
        distance_m = haversine_m(lat, lng, point_lat, point_lng)
        if distance_m > radius_m:
            continue
        name = properties.get("name") or KIND_LABELS[kind]
        locality = properties.get("street") or properties.get("district") or properties.get("city")
        places.append(
            {
                "id": f"{kind}:photon:{properties.get('osm_id') or name}",
                "kind": kind,
                "name": name,
                "lat": point_lat,
                "lng": point_lng,
                "distance_m": round(distance_m),
                "address": locality or f"{point_lat:.4f}, {point_lng:.4f}",
                "phone": None,
                "open_24h": None,
                "emergency": None,
                "osm_id": properties.get("osm_id"),
            }
        )
    return places


async def _photon_fetch(
    kinds: Sequence[str], lat: float, lng: float, radius_m: int, per_kind: int
) -> List[Dict[str, Any]]:
    global _photon_cooldown_until
    if time.monotonic() < _photon_cooldown_until:
        return []

    headers = {"User-Agent": "WomenSafetyApp/1.0 (safe-places)"}
    semaphore = asyncio.Semaphore(3)

    async def query_kind(client: httpx.AsyncClient, kind: str) -> List[Dict[str, Any]]:
        global _photon_cooldown_until
        term = PHOTON_TERMS.get(kind)
        if not term:
            return []
        async with semaphore:
            if time.monotonic() < _photon_cooldown_until:
                return []
            try:
                response = await client.get(
                    PHOTON_URL,
                    params={"q": term, "lon": lng, "lat": lat, "limit": per_kind},
                    headers=headers,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("[PlacesService] Photon %s failed: %s", kind, exc)
                return []
            if response.status_code == 403:
                # Photon rate-limits bursts hard: back off for a full cycle.
                _photon_cooldown_until = time.monotonic() + COOLDOWN_S
                logger.warning("[PlacesService] Photon rate limited (403), cooling down")
                return []
            if response.status_code != 200:
                return []
            try:
                features = (response.json() or {}).get("features") or []
            except Exception as exc:  # noqa: BLE001
                logger.warning("[PlacesService] Photon %s bad payload: %s", kind, exc)
                return []
            return _parse_photon_features(kind, features, lat, lng, radius_m, per_kind)

    places: List[Dict[str, Any]] = []
    async with httpx.AsyncClient(timeout=httpx.Timeout(PHOTON_TIMEOUT_S), follow_redirects=True) as client:
        pending: Set[asyncio.Task] = {
            asyncio.create_task(query_kind(client, kind)) for kind in kinds
        }
        try:
            while pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    try:
                        places.extend(task.result())
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("[PlacesService] Photon task failed: %s", exc)
                # Priority kinds (police, hospital, shelter) run first; once we
                # hold enough real places stop waiting for the slower keyword
                # searches so the endpoint answers quickly.
                if len(places) >= PHOTON_EARLY_STOP:
                    break
        finally:
            for task in pending:
                task.cancel()
            if pending:
                try:
                    await asyncio.gather(*pending, return_exceptions=True)
                except asyncio.CancelledError:  # pragma: no cover - teardown only
                    pass
    places.sort(key=lambda item: item["distance_m"])
    return places


def _photon_is_rich(places: List[Dict[str, Any]]) -> bool:
    """True when a Photon fallback result covers enough facility kinds."""
    if len(places) < PHOTON_MIN_PLACES:
        return False
    return len({place["kind"] for place in places}) >= PHOTON_MIN_KINDS


async def find_nearby_places(
    lat: float,
    lng: float,
    radius_m: int = 8000,
    kinds: Optional[Sequence[str]] = None,
    limit: int = 12,
    per_kind_cap: Optional[int] = None,
) -> Dict[str, Any]:
    """Return real nearby safe facilities sorted by distance.

    ``per_kind_cap`` overrides the default per-kind cap (used by the Nearby Help screen, which
    wants a full list for each category).
    """
    selected_kinds = _normalise_kinds(kinds)
    per_kind = max(3, math.ceil(limit / max(1, len(selected_kinds))) + 2)
    cache_key = f"{round(lat, 3)}:{round(lng, 3)}:{radius_m}:{','.join(selected_kinds)}:{limit}:{per_kind_cap}"
    cached = _cache_get(cache_key)
    if cached is not None:
        return dict(cached, source="cache")

    overpass_task = asyncio.create_task(_overpass_fetch(_overpass_ql(selected_kinds, lat, lng, radius_m, per_kind_cap or 40)))
    photon_task = asyncio.create_task(_photon_fetch(selected_kinds, lat, lng, radius_m, per_kind))
    pending: Set[asyncio.Task] = {overpass_task, photon_task}
    elements: Optional[List[Dict[str, Any]]] = None
    mirror = ""
    # Mirror that answered successfully but found nothing: a valid "no facilities here", which is
    # NOT the same as "service unavailable".
    overpass_empty_mirror = ""
    photon_places: List[Dict[str, Any]] = []
    loop = asyncio.get_running_loop()
    deadline = loop.time() + TOTAL_BUDGET_S
    try:
        # First source with usable data wins: return as soon as either the
        # Overpass mirrors or Photon answers with real places instead of
        # waiting out the whole budget and then discarding a slow result.
        while pending:
            timeout = deadline - loop.time()
            if timeout <= 0:
                break
            done, pending = await asyncio.wait(
                pending, timeout=timeout, return_when=asyncio.FIRST_COMPLETED
            )
            if not done:
                break
            for task in done:
                try:
                    result = task.result()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - upstream failures are expected
                    if task is overpass_task:
                        logger.warning("[PlacesService] Overpass path failed: %s", exc)
                    else:
                        logger.warning("[PlacesService] Photon path failed: %s", exc)
                    continue
                if task is overpass_task:
                    cand_elements, cand_mirror = result
                    if cand_elements is not None:
                        if _parse_overpass(cand_elements, selected_kinds, lat, lng, radius_m):
                            elements, mirror = cand_elements, cand_mirror
                        else:
                            overpass_empty_mirror = cand_mirror
                else:
                    photon_places = result
            if elements or _photon_is_rich(photon_places):
                break
    finally:
        for task in pending:
            task.cancel()
        if pending:
            try:
                await asyncio.gather(*pending, return_exceptions=True)
            except asyncio.CancelledError:  # pragma: no cover - only during teardown
                pass

    places: List[Dict[str, Any]] = []
    source = "unavailable"
    if elements:
        places = _parse_overpass(elements, selected_kinds, lat, lng, radius_m)
        if places:
            source = f"overpass:{mirror.split('/')[2]}"
    if not places and photon_places:
        places = photon_places
        source = "photon"
    if not places and overpass_empty_mirror:
        # Overpass answered: there really are no matching facilities in range.
        source = f"overpass:{overpass_empty_mirror.split('/')[2]}"

    deduped: List[Dict[str, Any]] = []
    seen = set()
    per_kind_counts: Dict[str, int] = {}
    for place in sorted(places, key=lambda item: item["distance_m"]):
        key = (round(place["lat"], 4), round(place["lng"], 4), place["kind"])
        if key in seen:
            continue
        seen.add(key)
        kind_count = per_kind_counts.get(place["kind"], 0)
        if kind_count >= (per_kind_cap or PER_KIND_CAPS.get(place["kind"], 3)):
            continue
        per_kind_counts[place["kind"]] = kind_count + 1
        deduped.append(place)
    deduped.sort(key=lambda item: item["distance_m"])

    result = {
        "source": source,
        "kinds": selected_kinds,
        "radius_m": radius_m,
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "places": deduped[:limit],
    }
    if source != "unavailable":
        _cache_put(cache_key, result)
    return result


async def find_along_area(
    min_lat: float,
    min_lng: float,
    max_lat: float,
    max_lng: float,
    kinds: Optional[Sequence[str]] = None,
    per_kind: int = 40,
) -> Optional[List[Dict[str, Any]]]:
    """Real facilities inside a bounding box (used to score route corridors).

    Returns ``None`` when every upstream source failed, ``[]`` when the query
    succeeded but no matching facility exists in the area.
    """
    selected_kinds = _normalise_kinds(kinds)
    center_lat = (min_lat + max_lat) / 2
    center_lng = (min_lng + max_lng) / 2
    radius_m = max(200, int(haversine_m(min_lat, min_lng, max_lat, max_lng) / 2) + 150)
    cache_key = f"bbox:{round(center_lat, 3)}:{round(center_lng, 3)}:{radius_m}:{','.join(selected_kinds)}"
    cached = _cache_get(cache_key)
    if cached is not None:
        return list(cached)

    clauses: List[str] = []
    for kind in selected_kinds:
        for key, value in KIND_TAGS[kind]:
            clauses.append(f'node["{key}"="{value}"](around:{radius_m},{center_lat},{center_lng});')
    ql = "[out:json][timeout:10];(" + "".join(clauses) + f");out center {per_kind * len(selected_kinds)};"

    elements: Optional[List[Dict[str, Any]]]
    try:
        elements, _mirror = await asyncio.wait_for(_overpass_fetch(ql), timeout=TOTAL_BUDGET_S)
    except asyncio.TimeoutError:
        return None
    if elements is None:
        # Upstream failed: callers must be able to tell "no POIs" from "no data".
        return None
    places = _parse_overpass(elements, selected_kinds, center_lat, center_lng, radius_m)
    _cache_put(cache_key, places)
    return places
