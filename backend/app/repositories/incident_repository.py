"""Supabase (Postgres) persistence for incidents, timeline events and GPS breadcrumbs.

Tables: public.safety_incidents, public.incident_timeline_events, public.incident_locations
(see database/schema/0008_incidents_evidence.sql). There is deliberately NO local/in-memory
fallback: if Supabase is not configured the repository raises StoreNotConfigured and a database
failure propagates to the caller. Everything is scoped by the Firebase UID of the caller.
"""
import os
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from app.db.database import get_supabase
from app.schemas.incident import (
    IncidentCreate,
    IncidentLocationCreate,
    IncidentStatusUpdate,
    TimelineEventCreate,
)

INCIDENTS = "safety_incidents"
EVENTS = "incident_timeline_events"
LOCATIONS = "incident_locations"

VALID_STATUSES = {"CREATED", "ACTIVE", "ESCALATED", "CANCELLED", "RESOLVED", "CLOSED"}
TERMINAL_STATUSES = ("RESOLVED", "CLOSED", "CANCELLED")
LIVE_POSITIONS = "live_positions"


def sos_stale_minutes() -> int:
    """Minutes without any activity after which an ACTIVE incident counts as stale (default 30)."""
    try:
        return max(1, int(os.getenv("SOS_STALE_MINUTES", "30")))
    except ValueError:
        return 30


def _parse_dt(value: Any) -> Optional[datetime]:
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


class StoreNotConfigured(RuntimeError):
    """Supabase is not configured (SUPABASE_URL / SUPABASE_KEY missing)."""


def get_client():
    client = get_supabase()
    if client is None:
        raise StoreNotConfigured(
            "Supabase is not configured. Set SUPABASE_URL and SUPABASE_KEY (service_role) in .env."
        )
    return client


def _is_unique_violation(err: Exception) -> bool:
    text = str(err).lower()
    return "23505" in text or "duplicate key" in text or "already exists" in text


# Ending a live SOS needs a passed owner face check (module 5 logs FACE_SOS_STOP_VERIFIED when it passes).
# A CANCELLED within this long of the start is the accidental-trigger countdown cancel, not an SOS stop.
SOS_STOP_FACE_EVENT = "FACE_SOS_STOP_VERIFIED"
ACCIDENTAL_CANCEL_GRACE = timedelta(seconds=30)


class FaceVerificationRequired(Exception):
    """The user tried to end an SOS without a passed face check since it started."""


def _parse_dt(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _iso(value: Any) -> Optional[str]:
    if value is None:
        return None
    return value.isoformat() if isinstance(value, datetime) else str(value)


class IncidentRepository:
    def __init__(self, db: Any = None):
        # `db` is accepted (and ignored) for backward compatibility with callers that still pass
        # a SQLAlchemy session; persistence is Supabase-only.
        pass

    def _client(self):
        return get_client()

    # ------------------------------------------------------------------ incidents
    def create_incident(self, user_id: str, data: IncidentCreate) -> Dict[str, Any]:
        client = self._client()
        incident_id = data.clientIncidentId or str(uuid.uuid4())

        existing = self._select_incident_row(incident_id)
        if existing:
            if existing["user_id"] != user_id:
                raise PermissionError("Incident ID belongs to another user")
            return self._to_incident_dict(existing)

        now = _now_iso()
        row = {
            "id": incident_id,
            "user_id": user_id,
            "trigger_type": data.triggerSource,
            "status": "ACTIVE",
            "danger_score": data.dangerScore or 0,
            "latitude": data.latitude,
            "longitude": data.longitude,
            "destination_name": data.destinationName,
            "notes": data.notes,
            "started_at": now,
            "created_at": now,
            "updated_at": now,
        }
        try:
            result = client.table(INCIDENTS).insert(row).execute()
        except Exception as err:
            if _is_unique_violation(err):  # lost a race with a concurrent create
                again = self._select_incident_row(incident_id)
                if again and again["user_id"] == user_id:
                    return self._to_incident_dict(again)
                raise PermissionError("Incident ID belongs to another user")
            raise
        created = (result.data or [row])[0]

        self.add_timeline_event(
            incident_id,
            user_id,
            TimelineEventCreate(
                clientEventId=f"incident-created-{incident_id}",
                eventType="INCIDENT_CREATED",
                source=data.triggerSource,
                severity="INFO",
                title="Incident Created",
                description=f"Safety emergency incident initiated via {data.triggerSource}.",
                metadata={
                    "triggerSource": data.triggerSource,
                    "latitude": data.latitude,
                    "longitude": data.longitude,
                },
            ),
            ensure_incident=False,
        )
        return self._to_incident_dict(created)

    def set_first_location(self, incident_id: str, user_id: str, lat: Optional[float], lon: Optional[float]) -> None:
        """Stamp the incident row with its first GPS fix when it has none (never overwrites). Best effort."""
        if lat is None or lon is None:
            return
        try:
            self._client().table(INCIDENTS).update(
                {"latitude": lat, "longitude": lon, "updated_at": _now_iso()}
            ).eq("id", incident_id).eq("user_id", user_id).is_("latitude", "null").execute()
        except Exception:  # noqa: BLE001
            pass

    def get_user_incidents(self, user_id: str) -> List[Dict[str, Any]]:
        result = (
            self._client()
            .table(INCIDENTS)
            .select("*")
            .eq("user_id", user_id)
            .order("created_at", desc=True)
            .execute()
        )
        return [self._to_incident_dict(r) for r in (result.data or [])]

    def get_incident_by_id(self, incident_id: str, user_id: str) -> Optional[Dict[str, Any]]:
        row = self._select_incident_row(incident_id)
        if not row:
            return None
        if row["user_id"] != user_id:
            raise PermissionError("Access denied to this incident")
        return self._to_incident_dict(row)

    def require_face_verified_stop(self, user_id: str, started_at: Any, current_status: Any, new_status: str) -> None:
        """Raise FaceVerificationRequired unless this status change is allowed without a face check.

        Only closing a still-live incident counts. The check passes if the owner's face was verified at any
        time since the incident started (so a close queued offline still goes through once the phone syncs).
        """
        new_status = (new_status or "").upper()
        if new_status not in TERMINAL_STATUSES or str(current_status or "").upper() in TERMINAL_STATUSES:
            return
        started = _parse_dt(started_at)
        if new_status == "CANCELLED" and started and datetime.now(timezone.utc) - started <= ACCIDENTAL_CANCEL_GRACE:
            return
        query = (
            self._client().table("system_logs").select("id")
            .eq("user_id", user_id).eq("event", SOS_STOP_FACE_EVENT)
        )
        if started:
            query = query.gte("created_at", started.isoformat())
        if not (query.limit(1).execute().data or []):
            raise FaceVerificationRequired(
                "Face verification is required to end an SOS. Verify your face, then try again."
            )

    def update_incident_status(
        self, incident_id: str, user_id: str, data: IncidentStatusUpdate
    ) -> Optional[Dict[str, Any]]:
        new_status = (data.status or "").upper()
        if new_status not in VALID_STATUSES:
            raise ValueError(f"Invalid status. Allowed: {sorted(VALID_STATUSES)}")
        row = self._select_incident_row(incident_id)
        if not row:
            return None
        if row["user_id"] != user_id:
            raise PermissionError("Access denied to update this incident")
        if new_status in TERMINAL_STATUSES and row.get("status") == new_status:
            return self._to_incident_dict(row)  # idempotent: already closed with this status
        self.require_face_verified_stop(user_id, row.get("started_at"), row.get("status"), new_status)

        now = _now_iso()
        update: Dict[str, Any] = {"status": new_status, "updated_at": now}
        if new_status in ("RESOLVED", "CLOSED", "CANCELLED"):
            update["ended_at"] = now
        if data.notes:
            update["notes"] = ((row.get("notes") or "") + f"\n{data.notes}").strip()
        result = (
            self._client()
            .table(INCIDENTS)
            .update(update)
            .eq("id", incident_id)
            .eq("user_id", user_id)
            .execute()
        )
        updated = (result.data or [{**row, **update}])[0]

        self.add_timeline_event(
            incident_id,
            user_id,
            TimelineEventCreate(
                clientEventId=f"status-{incident_id}-{new_status}-{int(datetime.now(timezone.utc).timestamp())}",
                eventType=f"INCIDENT_{new_status}",
                source="SOS",
                severity="CRITICAL" if new_status == "ACTIVE" else "INFO",
                title=f"Incident {new_status.capitalize()}",
                description=data.notes or f"Incident marked as {new_status}.",
                metadata={"newStatus": new_status},
            ),
            ensure_incident=False,
        )
        return self._to_incident_dict(updated)

    # ------------------------------------------------------------------ timeline
    def add_timeline_event(
        self,
        incident_id: str,
        user_id: str,
        data: TimelineEventCreate,
        ensure_incident: bool = True,
        auto_create_trigger: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Append an event. Idempotent per (user_id, clientEventId). Raises PermissionError when the
        incident belongs to someone else."""
        client = self._client()

        if ensure_incident:
            incident = self.get_incident_by_id(incident_id, user_id)
            if not incident:
                # First sighting of this client incident id (e.g. offline-queue replay): register it.
                self.create_incident(
                    user_id,
                    IncidentCreate(
                        clientIncidentId=incident_id,
                        triggerSource=auto_create_trigger or data.source or "MANUAL_BUTTON",
                    ),
                )

        if data.clientEventId:
            existing = self._select_event_by_client_id(user_id, data.clientEventId)
            if existing:
                return self._to_event_dict(existing)

        now = _now_iso()
        row = {
            "incident_id": incident_id,
            "user_id": user_id,
            "client_event_id": data.clientEventId,
            "event_type": data.eventType,
            "source": data.source,
            "severity": data.severity or "INFO",
            "title": data.title,
            "description": data.description,
            "metadata": data.metadata,
            "client_timestamp": _iso(data.clientTimestamp) or now,
            "server_timestamp": now,
            "created_at": now,
        }
        try:
            result = client.table(EVENTS).insert(row).execute()
        except Exception as err:
            if data.clientEventId and _is_unique_violation(err):
                existing = self._select_event_by_client_id(user_id, data.clientEventId)
                if existing:
                    return self._to_event_dict(existing)
            raise
        self._breadcrumb_from_event(incident_id, user_id, data)
        return self._to_event_dict((result.data or [row])[0])

    def _breadcrumb_from_event(self, incident_id: str, user_id: str, data: TimelineEventCreate) -> None:
        """Events that carry a GPS fix (SOS steps, evidence, ...) also feed the GPS history so the
        trail exists even when the app never posts breadcrumbs separately. Best effort."""
        meta = data.metadata or {}
        loc = meta.get("location") if isinstance(meta.get("location"), dict) else meta
        lat = loc.get("lat", loc.get("latitude"))
        lon = loc.get("lon", loc.get("lng", loc.get("longitude")))
        try:
            lat, lon = float(lat), float(lon)
        except (TypeError, ValueError):
            return
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            return
        try:
            last = (
                self._client().table(LOCATIONS).select("latitude,longitude").eq("incident_id", incident_id)
                .order("recorded_at", desc=True).limit(1).execute().data
            )
            if last and last[0].get("latitude") == lat and last[0].get("longitude") == lon:
                return
            self._client().table(LOCATIONS).insert({
                "incident_id": incident_id, "user_id": user_id, "latitude": lat, "longitude": lon,
                "recorded_at": _iso(data.clientTimestamp) or _now_iso(),
            }).execute()
        except Exception:  # noqa: BLE001 - never break the timeline write
            pass

    def get_incident_timeline(self, incident_id: str, user_id: str) -> List[Dict[str, Any]]:
        if not self.get_incident_by_id(incident_id, user_id):
            raise LookupError("Incident not found")
        result = (
            self._client()
            .table(EVENTS)
            .select("*")
            .eq("incident_id", incident_id)
            .eq("user_id", user_id)
            .order("server_timestamp", desc=False)
            .execute()
        )
        return [self._to_event_dict(e) for e in (result.data or [])]

    # ------------------------------------------------------------------ locations
    def add_location_track(
        self, incident_id: str, user_id: str, data: IncidentLocationCreate
    ) -> Dict[str, Any]:
        incident = self.get_incident_by_id(incident_id, user_id)
        if not incident:
            raise LookupError("Incident not found")
        if incident.get("latitude") is None or incident.get("longitude") is None:
            self.set_first_location(incident_id, user_id, data.latitude, data.longitude)
        row = {
            "incident_id": incident_id,
            "user_id": user_id,
            "latitude": data.latitude,
            "longitude": data.longitude,
            "accuracy": data.accuracy,
            "speed": data.speed,
            "heading": data.heading,
            "recorded_at": _iso(data.timestamp) or _now_iso(),
        }
        result = self._client().table(LOCATIONS).insert(row).execute()
        return self._to_location_dict((result.data or [row])[0])

    def get_incident_locations(
        self,
        incident_id: str,
        user_id: Optional[str],
        limit: Optional[int] = None,
        offset: int = 0,
        newest_first: bool = False,
    ) -> List[Dict[str, Any]]:
        """GPS trail, oldest first by default. `user_id=None` is the system/admin path (caller must
        already have authorised access); otherwise ownership is enforced."""
        if user_id is not None and not self.get_incident_by_id(incident_id, user_id):
            raise LookupError("Incident not found")
        q = self._client().table(LOCATIONS).select("*").eq("incident_id", incident_id)
        if user_id is not None:
            q = q.eq("user_id", user_id)
        q = q.order("recorded_at", desc=newest_first)
        if limit is not None:
            q = q.range(offset, offset + limit - 1)
        return [self._to_location_dict(r) for r in (q.execute().data or [])]

    def location_stats(self, incident_id: str) -> Dict[str, Any]:
        """Point count and first/last timestamps of the GPS trail (no coordinates)."""
        base = lambda: self._client().table(LOCATIONS).select("recorded_at", count="exact").eq("incident_id", incident_id)  # noqa: E731
        first = base().order("recorded_at", desc=False).limit(1).execute()
        last = base().order("recorded_at", desc=True).limit(1).execute()
        rows_first, rows_last = first.data or [], last.data or []
        return {
            "count": int(first.count if first.count is not None else len(rows_first)),
            "first_at": rows_first[0]["recorded_at"] if rows_first else None,
            "last_at": rows_last[0]["recorded_at"] if rows_last else None,
        }

    # ------------------------------------------------------------------ stale cleanup
    def _last_activity(self, row: Dict[str, Any]) -> Optional[datetime]:
        """Latest of the incident's own update, its newest timeline event, GPS breadcrumb and live position."""
        client = self._client()
        incident_id = row["id"]
        stamps = [_parse_dt(row.get("updated_at")), _parse_dt(row.get("started_at")), _parse_dt(row.get("created_at"))]
        probes = (
            (EVENTS, "incident_id", "server_timestamp"),
            (LOCATIONS, "incident_id", "recorded_at"),
            (LIVE_POSITIONS, "session_id", "updated_at"),
        )
        for table, key, col in probes:
            try:
                data = client.table(table).select(col).eq(key, incident_id).order(col, desc=True).limit(1).execute().data
            except Exception:  # noqa: BLE001 - a missing table must not block the cleanup
                continue
            if data:
                stamps.append(_parse_dt(data[0].get(col)))
        stamps = [s for s in stamps if s]
        return max(stamps) if stamps else None

    def close_stale_incidents(self, max_age_minutes: Optional[int] = None, now: Optional[datetime] = None) -> List[str]:
        """Close ACTIVE incidents with no activity (incident update, timeline, GPS, live position) for
        `max_age_minutes` (default SOS_STALE_MINUTES = 30). Returns the closed incident ids."""
        minutes = max_age_minutes if max_age_minutes is not None else sos_stale_minutes()
        now = now or datetime.now(timezone.utc)
        cutoff = now - timedelta(minutes=minutes)
        rows = self._client().table(INCIDENTS).select("*").eq("status", "ACTIVE").execute().data or []
        closed: List[str] = []
        for row in rows:
            last = self._last_activity(row)
            if last is not None and last > cutoff:
                continue
            ts = now.isoformat()
            self._client().table(INCIDENTS).update(
                {"status": "CLOSED", "ended_at": ts, "updated_at": ts}
            ).eq("id", row["id"]).eq("status", "ACTIVE").execute()
            try:
                self.add_timeline_event(
                    row["id"], row["user_id"],
                    TimelineEventCreate(
                        clientEventId=f"auto-close-{row['id']}",
                        eventType="INCIDENT_CLOSED", source="SYSTEM", severity="INFO",
                        title="Incident auto-closed",
                        description=f"No activity for {minutes} minutes; closed automatically.",
                        metadata={"newStatus": "CLOSED", "autoClosed": True},
                    ),
                    ensure_incident=False,
                )
            except Exception:  # noqa: BLE001
                pass
            closed.append(row["id"])
        return closed

    # ------------------------------------------------------------------ system / admin reads
    def get_incident_any(self, incident_id: str) -> Optional[Dict[str, Any]]:
        """Unscoped lookup for the admin path; the caller is responsible for authorisation."""
        row = self._select_incident_row(incident_id)
        return self._to_incident_dict(row) if row else None

    def get_timeline_any(self, incident_id: str) -> List[Dict[str, Any]]:
        result = (
            self._client().table(EVENTS).select("*").eq("incident_id", incident_id)
            .order("server_timestamp", desc=False).execute()
        )
        return [self._to_event_dict(e) for e in (result.data or [])]

    # ------------------------------------------------------------------ helpers
    def _select_incident_row(self, incident_id: str) -> Optional[Dict[str, Any]]:
        result = self._client().table(INCIDENTS).select("*").eq("id", incident_id).limit(1).execute()
        return result.data[0] if result.data else None

    def _select_event_by_client_id(self, user_id: str, client_event_id: str) -> Optional[Dict[str, Any]]:
        # Scoped by user_id: a clientEventId of another user must never match.
        result = (
            self._client()
            .table(EVENTS)
            .select("*")
            .eq("user_id", user_id)
            .eq("client_event_id", client_event_id)
            .limit(1)
            .execute()
        )
        return result.data[0] if result.data else None

    @staticmethod
    def _to_incident_dict(row: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "clientIncidentId": row["id"],
            "userId": row["user_id"],
            "triggerSource": row.get("trigger_type"),
            "status": row.get("status"),
            "dangerScore": row.get("danger_score") or 0,
            "latitude": row.get("latitude"),
            "longitude": row.get("longitude"),
            "destinationName": row.get("destination_name"),
            "notes": row.get("notes"),
            "startedAt": row.get("started_at"),
            "endedAt": row.get("ended_at"),
            "createdAt": row.get("created_at") or row.get("started_at"),
        }

    @staticmethod
    def _to_event_dict(row: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": str(row["id"]),
            "clientEventId": row.get("client_event_id"),
            "incidentId": row["incident_id"],
            "userId": row["user_id"],
            "eventType": row["event_type"],
            "source": row.get("source") or "SOS",
            "severity": row.get("severity") or "INFO",
            "title": row.get("title"),
            "description": row.get("description"),
            "metadata": row.get("metadata"),
            "clientTimestamp": row.get("client_timestamp"),
            "serverTimestamp": row.get("server_timestamp") or row.get("created_at"),
            "createdAt": row.get("created_at") or row.get("server_timestamp"),
        }

    @staticmethod
    def _to_location_dict(row: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": str(row["id"]),
            "incidentId": row["incident_id"],
            "userId": row["user_id"],
            "latitude": row["latitude"],
            "longitude": row["longitude"],
            "accuracy": row.get("accuracy"),
            "speed": row.get("speed"),
            "heading": row.get("heading"),
            "timestamp": row.get("recorded_at") or row.get("created_at"),
        }
