import uuid
from typing import Optional, List
from datetime import datetime
from sqlalchemy.orm import Session
from app.models.notification_log import NotificationLog
from app.db.database import get_supabase
from app.core.logging import logger

_CHANNEL_ENUM = frozenset({"PUSH", "SMS", "EMAIL"})


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(str(value))
        return True
    except (ValueError, AttributeError):
        return False


class NotificationRepository:
    def __init__(self, db: Optional[Session] = None):
        self.db = db

    def create_log(
        self,
        title: str,
        body: str,
        notification_type: str = "SOS_ALERT",
        user_id: Optional[str] = None,
        incident_id: Optional[str] = None,
        recipient_phone: Optional[str] = None,
        status: str = "SENT",
        message_id: Optional[str] = None,
        error_detail: Optional[str] = None
    ) -> NotificationLog:
        supabase = get_supabase()
        if supabase is not None:
            try:
                # public.notifications.notification_type is a delivery-channel enum (PUSH/SMS/EMAIL);
                # event names (SOS_ALERT, JOURNEY_STARTED, ...) are kept in `channel`'s sibling log row
                # below and would make the insert fail with 22P02 if written here.
                data = {
                    "message": body,
                    "notification_type": notification_type if notification_type in _CHANNEL_ENUM else "PUSH",
                    "status": status,
                    "sent_at": datetime.utcnow().isoformat(),
                }
                if user_id:
                    data["user_id"] = user_id
                # Client-generated ids ("sos_...", "journey_...") are not UUIDs; the column is uuid.
                if incident_id and _is_uuid(incident_id):
                    data["incident_id"] = incident_id
                if recipient_phone:
                    data["recipient_phone"] = recipient_phone
                supabase.table("notifications").insert(data).execute()
            except Exception as e:
                logger.error(f"Supabase notification insert failed: {e}")

        log = NotificationLog(
            user_id=user_id,
            incident_id=incident_id,
            notification_type=notification_type,
            title=title,
            body=body,
            recipient_phone=recipient_phone,
            status=status,
            message_id=message_id,
            error_detail=error_detail,
            sent_at=datetime.utcnow()
        )

        # Supabase (above) is the system of record. The local SQLite copy is best-effort only: on a
        # read-only filesystem (Lambda) it cannot open, and that must never fail the caller.
        if self.db:
            try:
                self.db.add(log)
                self.db.commit()
                self.db.refresh(log)
            except Exception as e:  # noqa: BLE001
                self.db.rollback()
                logger.warning(f"Local notification log skipped: {e}")

        return log

    def get_history(self, limit: int = 50) -> List[NotificationLog]:
        if self.db:
            return self.db.query(NotificationLog).order_by(NotificationLog.created_at.desc()).limit(limit).all()
        return []
