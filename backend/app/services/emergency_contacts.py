"""Business rules for personal emergency contacts: E.164 phones, per-user uniqueness, a hard limit,
unique contiguous priorities with server-side reorder, groups, and the activity-log trail."""
from typing import Any, Dict, List, Optional

from app.repositories.emergency_contact_repository import EmergencyContactRepository
from app.schemas.emergency import (
    CONTACT_GROUPS,
    MAX_PERSONAL_CONTACTS,
    EmergencyContactCreate,
    EmergencyContactUpdate,
    group_for_relationship,
)
from app.services.contact_phone import InvalidPhone, normalize_phone_e164, phone_key
from app.services.system_log import MODULE_CONTACTS, log_event


class ContactError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def present(row: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(row)
    out["contact_group"] = out.get("contact_group") or group_for_relationship(out.get("relationship"))
    return out


def _ordered(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return sorted(rows, key=lambda r: (r.get("priority") or 0, str(r.get("created_at") or "")))


def _check_phone(raw: str) -> str:
    try:
        return normalize_phone_e164(raw)
    except InvalidPhone as err:
        raise ContactError(422, str(err))


def _ensure_not_duplicate(rows: List[Dict[str, Any]], phone: str, exclude_id: Optional[str] = None) -> None:
    key = phone_key(phone)
    if any(r["id"] != exclude_id and phone_key(r.get("phone")) == key for r in rows):
        raise ContactError(409, "You already have a contact with this phone number")


def _log(uid: str, event: str, **data: Any) -> None:
    log_event(MODULE_CONTACTS, event, user_id=uid, actor=uid, data=data)


class EmergencyContactService:
    def __init__(self, repo: Optional[EmergencyContactRepository] = None):
        self.repo = repo or EmergencyContactRepository()

    def list(self, user_id: str, group: Optional[str] = None) -> List[Dict[str, Any]]:
        if group is not None:
            group = group.strip().upper()
            if group not in CONTACT_GROUPS:
                raise ContactError(422, f"Group must be one of {', '.join(CONTACT_GROUPS)}")
        rows = [present(r) for r in _ordered(self.repo.list_by_user(user_id))]
        return [r for r in rows if group is None or r["contact_group"] == group]

    def add(self, user_id: str, uid: str, p: EmergencyContactCreate) -> Dict[str, Any]:
        rows = self.repo.list_by_user(user_id)
        if len(rows) >= MAX_PERSONAL_CONTACTS:
            raise ContactError(
                409, f"You can save at most {MAX_PERSONAL_CONTACTS} emergency contacts. Remove one to add another"
            )
        phone = _check_phone(p.phone)
        _ensure_not_duplicate(rows, phone)
        group = p.contact_group or group_for_relationship(p.relationship)
        created = self.repo.create(
            user_id=user_id, name=p.name, phone=phone, relationship=p.relationship,
            priority=len(rows) + 1, is_active=p.is_active, notification_enabled=p.notification_enabled,
            live_location_enabled=p.live_location_enabled, sms_enabled=p.sms_enabled, contact_group=group,
        )
        if p.priority is not None and p.priority <= len(rows):
            order = [r["id"] for r in _ordered(rows)]
            order.insert(p.priority - 1, created["id"])
            self.repo.set_priorities(user_id, order)
            created["priority"] = p.priority
        _log(uid, "CONTACT_ADDED", group=group, total=len(rows) + 1)
        return present(created)

    def update(self, user_id: str, uid: str, contact_id: str, p: EmergencyContactUpdate) -> Dict[str, Any]:
        rows = _ordered(self.repo.list_by_user(user_id))
        current = next((r for r in rows if r["id"] == contact_id), None)
        if current is None:
            raise ContactError(404, "Contact not found")
        phone = None
        if p.phone is not None:
            phone = _check_phone(p.phone)
            _ensure_not_duplicate(rows, phone, exclude_id=contact_id)
        group = p.contact_group
        if group is None and p.relationship is not None and not current.get("contact_group"):
            group = group_for_relationship(p.relationship)
        updated = self.repo.update(
            contact_id, user_id, name=p.name.strip() if p.name else None, phone=phone,
            relationship=p.relationship, is_active=p.is_active, notification_enabled=p.notification_enabled,
            live_location_enabled=p.live_location_enabled, sms_enabled=p.sms_enabled, contact_group=group,
        )
        if updated is None:
            raise ContactError(404, "Contact not found")
        if p.priority is not None:
            order = [r["id"] for r in rows if r["id"] != contact_id]
            order.insert(min(p.priority, len(rows)) - 1, contact_id)
            self.repo.set_priorities(user_id, order)
            updated["priority"] = order.index(contact_id) + 1
        fields = [
            k for k in ("name", "phone", "relationship", "contact_group", "priority", "is_active",
                        "notification_enabled", "live_location_enabled", "sms_enabled")
            if getattr(p, k) is not None
        ]
        _log(uid, "CONTACT_UPDATED", fields=fields)
        return present(updated)

    def delete(self, user_id: str, uid: str, contact_id: str) -> None:
        rows = _ordered(self.repo.list_by_user(user_id))
        if not self.repo.delete(contact_id, user_id):
            raise ContactError(404, "Contact not found")
        remaining = [r for r in rows if r["id"] != contact_id]
        if any(r.get("priority") != i + 1 for i, r in enumerate(remaining)):
            self.repo.set_priorities(user_id, [r["id"] for r in remaining])
        _log(uid, "CONTACT_DELETED", total=len(remaining))

    def reorder(self, user_id: str, uid: str, ordered_ids: List[str]) -> List[Dict[str, Any]]:
        rows = self.repo.list_by_user(user_id)
        if len(set(ordered_ids)) != len(ordered_ids):
            raise ContactError(400, "Each contact can appear only once in the new order")
        if set(ordered_ids) != {r["id"] for r in rows}:
            raise ContactError(400, "The new order must list every one of your contacts exactly once")
        self.repo.set_priorities(user_id, ordered_ids)
        _log(uid, "CONTACTS_REORDERED", total=len(ordered_ids))
        return self.list(user_id)
