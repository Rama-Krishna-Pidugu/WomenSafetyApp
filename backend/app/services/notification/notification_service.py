from typing import Dict, Any, List, Optional
from sqlalchemy.orm import Session
from app.services.firebase.firebase_service import FirebaseService, MOCK_PREFIX, is_invalid_token_error
from app.repositories.notification_repository import NotificationRepository
from app.repositories.device_repository import DeviceRepository
from app.repositories.safety_event_repository import SafetyEventRepository
from app.services.safety_circle.safety_circle_service import SafetyCircleService
from app.repositories.user_repository import normalize_phone
from app.core.logging import logger
from app.services import sms_service

class NotificationService:
    def __init__(self, db: Optional[Session] = None):
        self.firebase_service = FirebaseService()
        self.notification_repo = NotificationRepository(db)
        self.device_repo = DeviceRepository()
        self.safety_event_repo = SafetyEventRepository()
        self.safety_circle_service = SafetyCircleService()
        self._db = db

    def send_notification(
        self,
        token: str,
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None,
        notification_type: str = "SOS_ALERT",
        channel_id: str = "sos-alerts",
        ttl: Optional[int] = 3600,
        priority: str = "high",
        user_id: Optional[str] = None,
        incident_id: Optional[str] = None
    ) -> Dict[str, Any]:
        data_payload = data or {}
        data_payload.setdefault("type", notification_type)

        message_id = None
        error_detail = None
        status = "SENT"

        try:
            message_id = self.firebase_service.send_fcm_message(
                token=token,
                title=title,
                body=body,
                data=data_payload,
                channel_id=channel_id,
                priority=priority,
                ttl=ttl
            )
        except Exception as e:
            status = "FAILED"
            error_detail = str(e)
            logger.error(f"Failed to dispatch notification to {token[:6]}...: {e}")
            if is_invalid_token_error(e):
                self.device_repo.remove_invalid_token(token)

        if status == "SENT" and (getattr(self.firebase_service, "is_mock", False) or str(message_id or "").startswith(MOCK_PREFIX)):
            # Firebase is not configured: nothing left the server. Never report that as SENT.
            status = "MOCK"
            error_detail = "Firebase not configured; push not delivered"
            message_id = None

        log = self.notification_repo.create_log(
            title=title,
            body=body,
            notification_type=notification_type,
            user_id=user_id,
            incident_id=incident_id,
            status=status,
            message_id=message_id,
            error_detail=error_detail
        )

        return {
            "status": status,
            "message_id": message_id,
            "log_id": log.id if log else None,
            "title": title,
            "notification_type": notification_type
        }

    def send_multicast(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None,
        notification_type: str = "SOS_ALERT",
        channel_id: str = "sos-alerts",
        ttl: Optional[int] = 3600,
        priority: str = "high",
        user_id: Optional[str] = None,
        incident_id: Optional[str] = None
    ) -> Dict[str, Any]:
        if not tokens:
            return {"status": "SKIPPED", "message": "No tokens provided", "sent_count": 0}

        data_payload = data or {}
        data_payload.setdefault("type", notification_type)

        sent_ids: List[str] = []
        status = "SENT"
        error_detail = None

        try:
            result = self.firebase_service.send_multicast_message(
                tokens=tokens,
                title=title,
                body=body,
                data=data_payload,
                channel_id=channel_id,
                priority=priority,
                ttl=ttl
            )
            sent_ids = result["message_ids"]
            if result.get("mock"):
                status = "MOCK"
                error_detail = "Firebase not configured; push not delivered"
            for invalid_token in result["invalid_tokens"]:
                self.device_repo.remove_invalid_token(invalid_token)
        except Exception as e:
            status = "FAILED"
            error_detail = str(e)

        log = self.notification_repo.create_log(
            title=title,
            body=body,
            notification_type=notification_type,
            user_id=user_id,
            incident_id=incident_id,
            status=status,
            message_id=f"multicast-{len(sent_ids)}",
            error_detail=error_detail
        )

        return {
            "status": status,
            "sent_count": len(sent_ids),
            "log_id": log.id if log else None,
            "title": title,
            "notification_type": notification_type
        }

    def send_sos_alert(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self.send_multicast(
            tokens=tokens,
            title=f"🚨 EMERGENCY SOS: {title}",
            body=body,
            data=data,
            notification_type="SOS_ALERT",
            channel_id="sos-alerts",
            priority="high",
            ttl=86400
        )

    def send_sos_alert_to_user(
        self,
        user_id: str,
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """Looks up the user's active device tokens from the database and dispatches the SOS alert to them."""
        tokens = self.device_repo.get_active_tokens(user_id)
        if not tokens:
            logger.error(f"No active device tokens found for user {user_id}; SOS alert not delivered via push")
        return self.send_sos_alert(tokens=tokens, title=title, body=body, data=data)

    def send_guardian_alert(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self.send_multicast(
            tokens=tokens,
            title=f"🛡️ GUARDIAN ALERT: {title}",
            body=body,
            data=data,
            notification_type="GUARDIAN_ALERT",
            channel_id="guardian_channel",
            priority="high",
            ttl=3600
        )

    def send_tracking_notification(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self.send_multicast(
            tokens=tokens,
            title=f"📍 Live Journey Update: {title}",
            body=body,
            data=data,
            notification_type="TRACKING",
            channel_id="tracking_channel",
            priority="high",
            ttl=1800
        )

    def send_ai_alert(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self.send_multicast(
            tokens=tokens,
            title=f"⚠️ AI Threat Warning: {title}",
            body=body,
            data=data,
            notification_type="AI_ALERT",
            channel_id="ai_alert_channel",
            priority="high",
            ttl=3600
        )

    def send_safe_arrival(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self.send_multicast(
            tokens=tokens,
            title=f"✅ Safe Arrival Confirmed: {title}",
            body=body,
            data=data,
            notification_type="SAFE_ARRIVAL",
            channel_id="general_channel",
            priority="high",
            ttl=3600
        )

    def send_low_battery_alert(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self.send_multicast(
            tokens=tokens,
            title=f"🔋 Low Battery Warning: {title}",
            body=body,
            data=data,
            notification_type="LOW_BATTERY",
            channel_id="general_channel",
            priority="high",
            ttl=1800
        )

    def send_custom_notification(
        self,
        tokens: List[str],
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None,
        notification_type: str = "CUSTOM",
        channel_id: str = "default_channel",
        priority: str = "high",
        ttl: Optional[int] = 3600
    ) -> Dict[str, Any]:
        return self.send_multicast(
            tokens=tokens,
            title=title,
            body=body,
            data=data,
            notification_type=notification_type,
            channel_id=channel_id,
            priority=priority,
            ttl=ttl
        )

    def allowed_target_tokens(self, caller_user_id: str, caller_firebase_uid: Optional[str] = None) -> set:
        """FCM tokens a caller may push to via the generic /notifications endpoints: their own devices
        and the devices of registered users in their own Safety Circle. Nothing else."""
        allowed = set(self.device_repo.get_active_tokens(caller_user_id))
        if caller_firebase_uid:
            allowed |= set(self.device_repo.get_active_tokens_for_firebase_uid(caller_firebase_uid))
        circle_user_ids = []
        for contact in self.safety_circle_service.get_active_circle(caller_user_id):
            phone = contact.get("phone")
            normalized = normalize_phone(phone) if phone else None
            matched = self.safety_circle_service.user_repo.get_by_identifier(normalized) if normalized else None
            if matched and normalize_phone(matched.get("phone")) == normalized:
                circle_user_ids.append(matched["id"])
        if circle_user_ids:
            allowed |= set(self.device_repo.get_tokens_by_user_ids(circle_user_ids))
        return allowed

    # ── Safety Circle dispatch ────────────────────────────────────────────────
    # Central entry point for "notify this user's trusted contacts about X". Resolves the
    # Safety Circle, respects per-event-type preferences, sends FCM to contacts who are
    # themselves registered app users, texts SMS-only contacts through sms_service (SNS; delivered=False
    # when no provider is configured), and logs every recipient. Existing helpers above
    # (send_sos_alert, send_guardian_alert, etc.) are unchanged and still notify the
    # *triggering user's own devices* - they are a different concept (self-notification)
    # from this (notifying the user's trusted contacts) and are left alone.
    def dispatch_safety_event(
        self,
        user_id: str,
        event_type: str,
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None,
        incident_id: Optional[str] = None,
        client_event_id: Optional[str] = None,
        severity: str = "INFO",
        sms_skip_phones: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        event = self.safety_event_repo.create_event(
            user_id=user_id,
            event_type=event_type,
            client_event_id=client_event_id,
            incident_id=incident_id,
            severity=severity,
            metadata=data,
        )
        event_id = event.get("id")

        tokens = self.safety_circle_service.resolve_fcm_tokens_for_event(user_id, event_type)
        push_result = self.send_multicast(
            tokens=tokens,
            title=title,
            body=body,
            data=data,
            notification_type=event_type,
            channel_id="sos-alerts",
            priority="high",
            user_id=user_id,
            incident_id=incident_id,
        )

        sms_recipients = self.safety_circle_service.resolve_sms_recipients_for_event(user_id, event_type)
        sms_summary = {"attempted": 0, "delivered": 0, "provider_enabled": sms_service.is_enabled()}
        if sms_recipients:
            tail = lambda p: "".join(c for c in (p or "") if c.isdigit())[-10:]  # noqa: E731
            skip = {tail(p) for p in (sms_skip_phones or [])}
            targets = [p for p in sms_recipients if tail(p) not in skip]
            if targets:
                results = sms_service.send_sms_many(targets, f"{title}\n{body}")
                sms_summary["attempted"] = len(results)
                sms_summary["delivered"] = sum(1 for r in results if r["delivered"])
                if sms_summary["delivered"] < len(results):
                    logger.warning(
                        f"Safety Circle SMS for {event_type} (user {user_id}): "
                        f"{sms_summary['delivered']}/{len(results)} accepted by provider"
                    )

        if event_id:
            self.safety_event_repo.mark_processed(event_id)

        if incident_id:
            self._append_incident_notified_event(user_id, incident_id, event_type, push_result)

        return {
            "event_id": event_id,
            "event_type": event_type,
            "push": push_result,
            "sms_stub_recipient_count": len(sms_recipients),
            "sms": sms_summary,
        }

    def send_safety_event_to_circle(
        self,
        user_id: str,
        event_type: str,
        title: str,
        body: str,
        data: Optional[Dict[str, Any]] = None,
        incident_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Convenience wrapper for call sites that don't need idempotency (no client_event_id)."""
        return self.dispatch_safety_event(
            user_id=user_id,
            event_type=event_type,
            title=title,
            body=body,
            data=data,
            incident_id=incident_id,
        )

    def _append_incident_notified_event(
        self, user_id: str, incident_id: str, event_type: str, push_result: Dict[str, Any]
    ) -> None:
        """Best-effort: append CONTACTS_NOTIFIED to the incident timeline. `user_id` here is the
        Supabase users.id; incidents are owned by the Firebase uid, so resolve that first. Never
        creates an incident and never lets a timeline failure break notification dispatch.
        """
        try:
            from app.repositories.incident_repository import IncidentRepository
            from app.repositories.user_repository import UserRepository
            from app.schemas.incident import TimelineEventCreate

            rows = (
                UserRepository()._client().table("users").select("firebase_uid").eq("id", user_id).limit(1).execute().data
            )
            firebase_uid = rows[0].get("firebase_uid") if rows else None
            if not firebase_uid:
                return

            IncidentRepository().add_timeline_event(
                incident_id=incident_id,
                user_id=firebase_uid,
                ensure_incident=False,
                data=TimelineEventCreate(
                    eventType="CONTACTS_NOTIFIED",
                    source="SAFETY_CIRCLE",
                    title="Trusted contacts notified",
                    description=f"{push_result.get('sent_count', 0)} trusted contact device(s) notified for {event_type}.",
                    metadata={"event_type": event_type, "push_result": push_result},
                ),
            )
        except Exception as err:
            logger.error(f"Could not append CONTACTS_NOTIFIED timeline event for incident {incident_id}: {err}")
