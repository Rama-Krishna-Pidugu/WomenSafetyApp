"""Destination search (geocoding) for Safe Journey, via the public Photon (OSM) geocoder."""
import time
from typing import Any, Dict, List, Optional

import httpx

from app.core.logging import logger

PHOTON_URL = "https://photon.komoot.io/api/"
TIMEOUT_S = 6.0
CACHE_TTL_S = 300.0
_cache: Dict[str, Any] = {}


async def _fetch(params: Dict[str, Any]) -> Dict[str, Any]:
    """The only network call (mocked in tests)."""
    async with httpx.AsyncClient(timeout=TIMEOUT_S, headers={"User-Agent": "WomenSafetyApp/1.0 (place-search)"}) as client:
        resp = await client.get(PHOTON_URL, params=params)
        resp.raise_for_status()
        return resp.json()


def _label(props: Dict[str, Any]) -> str:
    parts = [props.get("street"), props.get("district") or props.get("locality"), props.get("city"), props.get("state")]
    seen: List[str] = []
    for p in parts:
        if p and p not in seen and p != props.get("name"):
            seen.append(p)
    return ", ".join(seen)


def parse_features(data: Dict[str, Any], limit: int) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for feat in data.get("features") or []:
        coords = ((feat.get("geometry") or {}).get("coordinates")) or []
        props = feat.get("properties") or {}
        if len(coords) < 2:
            continue
        lng, lat = coords[0], coords[1]
        if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
            continue
        name = props.get("name") or props.get("street") or ""
        if not name:
            continue
        out.append({
            "id": str(props.get("osm_id") or f"{lat:.5f},{lng:.5f}"),
            "name": name,
            "address": _label(props),
            "lat": float(lat),
            "lng": float(lng),
        })
        if len(out) >= limit:
            break
    return out


async def search_places(query: str, lat: Optional[float] = None, lng: Optional[float] = None, limit: int = 8) -> List[Dict[str, Any]]:
    q = (query or "").strip()
    if len(q) < 2:
        return []
    key = f"{q.lower()}|{round(lat, 2) if lat is not None else ''}|{round(lng, 2) if lng is not None else ''}|{limit}"
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_TTL_S:
        return hit[1]
    params: Dict[str, Any] = {"q": q, "limit": limit, "lang": "en"}
    if lat is not None and lng is not None:
        params["lat"] = lat
        params["lon"] = lng
    try:
        results = parse_features(await _fetch(params), limit)
    except Exception as err:  # noqa: BLE001
        logger.warning(f"Place search failed ({type(err).__name__})")
        return []
    if len(_cache) > 256:
        _cache.clear()
    _cache[key] = (time.monotonic(), results)
    return results
