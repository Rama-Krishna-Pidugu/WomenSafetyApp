from typing import Optional, List, Dict, Any

from app.db.database import get_supabase
from app.db.session import SessionLocal
from app.models.emergency_contact import EmergencyContact
from app.core.logging import logger

TABLE = "emergency_contacts"


def _contact_to_dict(c: EmergencyContact) -> Dict[str, Any]:
    return {
        "id": c.id,
        "user_id": c.user_id,
        "name": c.name,
        "phone": c.phone,
        "relationship": c.relationship,
        "priority": c.priority,
        "created_at": c.created_at.isoformat() if hasattr(c.created_at, "isoformat") else c.created_at,
    }


class EmergencyContactRepository:
    """Emergency contacts use Supabase when configured, with SQLite fallback."""

    def _client(self):
        return get_supabase()

    def list_by_user(self, user_id: str) -> List[Dict[str, Any]]:
        client = self._client()
        if client is not None:
            try:
                result = (
                    client.table(TABLE)
                    .select("*")
                    .eq("user_id", user_id)
                    .order("priority", desc=False)
                    .execute()
                )
                return result.data or []
            except Exception as err:
                logger.warning(f"Supabase list_by_user failed ({err}), falling back to SQLite.")

        db = SessionLocal()
        try:
            contacts = (
                db.query(EmergencyContact)
                .filter(EmergencyContact.user_id == user_id)
                .order_by(EmergencyContact.priority.asc())
                .all()
            )
            return [_contact_to_dict(c) for c in contacts]
        finally:
            db.close()

    def create(
        self,
        user_id: str,
        name: str,
        phone: str,
        relationship: str,
        priority: Optional[int] = None,
    ) -> Dict[str, Any]:
        client = self._client()

        if client is not None:
            try:
                if priority is None:
                    existing = client.table(TABLE).select("id").eq("user_id", user_id).execute()
                    priority = len(existing.data or []) + 1

                insert_fields = {
                    "user_id": user_id,
                    "name": name,
                    "phone": phone,
                    "relationship": relationship,
                    "priority": priority,
                }
                result = client.table(TABLE).insert(insert_fields).execute()
                logger.info(f"Emergency contact created for user_id={user_id}")
                return result.data[0] if result.data else insert_fields
            except Exception as err:
                logger.warning(f"Supabase create contact failed ({err}), falling back to SQLite.")

        db = SessionLocal()
        try:
            if priority is None:
                count = db.query(EmergencyContact).filter(EmergencyContact.user_id == user_id).count()
                priority = count + 1

            contact = EmergencyContact(
                user_id=user_id,
                name=name,
                phone=phone,
                relationship=relationship,
                priority=priority,
            )
            db.add(contact)
            db.commit()
            db.refresh(contact)
            logger.info(f"Emergency contact created in SQLite for user_id={user_id}")
            return _contact_to_dict(contact)
        finally:
            db.close()

    def update(
        self,
        contact_id: str,
        user_id: str,
        *,
        name: Optional[str] = None,
        phone: Optional[str] = None,
        relationship: Optional[str] = None,
        priority: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        client = self._client()
        if client is not None:
            try:
                updates = {
                    key: value
                    for key, value in {
                        "name": name,
                        "phone": phone,
                        "relationship": relationship,
                        "priority": priority,
                    }.items()
                    if value is not None
                }
                if not updates:
                    existing = (
                        client.table(TABLE)
                        .select("*")
                        .eq("id", contact_id)
                        .eq("user_id", user_id)
                        .execute()
                    )
                    return existing.data[0] if existing.data else None

                result = (
                    client.table(TABLE)
                    .update(updates)
                    .eq("id", contact_id)
                    .eq("user_id", user_id)
                    .execute()
                )
                if result.data:
                    logger.info(f"Emergency contact updated: {contact_id}")
                    return result.data[0]
                return None
            except Exception as err:
                logger.warning(f"Supabase update contact failed ({err}), falling back to SQLite.")

        db = SessionLocal()
        try:
            c = db.query(EmergencyContact).filter(
                EmergencyContact.id == contact_id,
                EmergencyContact.user_id == user_id
            ).first()
            if not c:
                return None
            if name is not None:
                c.name = name
            if phone is not None:
                c.phone = phone
            if relationship is not None:
                c.relationship = relationship
            if priority is not None:
                c.priority = priority
            db.commit()
            db.refresh(c)
            logger.info(f"Emergency contact updated in SQLite: {contact_id}")
            return _contact_to_dict(c)
        finally:
            db.close()

    def delete(self, contact_id: str, user_id: str) -> bool:
        client = self._client()
        if client is not None:
            try:
                result = client.table(TABLE).delete().eq("id", contact_id).eq("user_id", user_id).execute()
                deleted = bool(result.data)
                if deleted:
                    logger.info(f"Emergency contact deleted: {contact_id}")
                return deleted
            except Exception as err:
                logger.warning(f"Supabase delete contact failed ({err}), falling back to SQLite.")

        db = SessionLocal()
        try:
            c = db.query(EmergencyContact).filter(
                EmergencyContact.id == contact_id,
                EmergencyContact.user_id == user_id
            ).first()
            if c:
                db.delete(c)
                db.commit()
                logger.info(f"Emergency contact deleted in SQLite: {contact_id}")
                return True
            return False
        finally:
            db.close()
