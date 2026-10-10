"""Module 2: emergency contact management (E.164 phones, duplicates, limit, priority reorder, groups,
helplines, activity log without phone numbers)."""
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import fake_supabase
from app.core.security import get_current_firebase_uid
from app.main import app
from app.services.contact_phone import InvalidPhone, normalize_phone_e164
from fake_supabase import FakeSupabase

fake_supabase.UUID_PK.add("emergency_contacts")
client = TestClient(app)
UID, USER_ID = "uid-alice", "user-alice"
BASE = "/api/v1/emergency"


@pytest.fixture
def db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("app.repositories.emergency_contact_repository.get_supabase", lambda: fake)
    monkeypatch.setattr("app.repositories.incident_repository.get_supabase", lambda: fake)
    app.dependency_overrides[get_current_firebase_uid] = lambda: UID
    with patch("app.api.v1.emergency.router.UserRepository") as users:
        users.return_value.get_by_firebase_uid.return_value = {"id": USER_ID}
        yield fake
    app.dependency_overrides.clear()


def add(name="Mom", phone="98765 43210", **extra):
    return client.post(f"{BASE}/contacts", json={"name": name, "phone": phone, **extra})


def listing(group=None):
    url = f"{BASE}/contacts/user/{USER_ID}" + (f"?group={group}" if group else "")
    return client.get(url)


@pytest.mark.parametrize("raw,expected", [
    ("98765 43210", "+919876543210"),
    ("098765-43210", "+919876543210"),
    ("919876543210", "+919876543210"),
    ("+91 (98765) 43210", "+919876543210"),
    ("0091 98765 43210", "+919876543210"),
    ("+1 415 555 2671", "+14155552671"),
])
def test_phone_normalised(raw, expected):
    assert normalize_phone_e164(raw) == expected


@pytest.mark.parametrize("raw", ["", "abc", "12345", "5876543210", "+91 12345 67890", "+0123456789", "98765x43210", "++919876543210"])
def test_phone_rejected(raw):
    with pytest.raises(InvalidPhone):
        normalize_phone_e164(raw)


def test_add_normalises_and_defaults(db):
    res = add(relationship="MOTHER")
    assert res.status_code == 201
    body = res.json()
    assert body["phone"] == "+919876543210"
    assert body["priority"] == 1
    assert body["contact_group"] == "FAMILY"


def test_invalid_phone_is_422_with_message(db):
    res = add(phone="12345")
    assert res.status_code == 422
    assert "10-digit" in res.json()["detail"]


def test_duplicate_number_rejected_even_when_formatted_differently(db):
    assert add().status_code == 201
    res = add(name="Other", phone="+91 98765-43210")
    assert res.status_code == 409
    assert "already" in res.json()["detail"]


def test_limit_of_ten(db):
    for i in range(10):
        assert add(name=f"C{i}", phone=f"9876543{i:03d}").status_code == 201
    res = add(name="Eleven", phone="9000000000")
    assert res.status_code == 409
    assert "at most 10" in res.json()["detail"]


def test_priorities_unique_and_contiguous_when_inserting_at_position(db):
    a = add("A", "9876543001").json()
    b = add("B", "9876543002").json()
    c = add("C", "9876543003", priority=1).json()
    assert c["priority"] == 1
    rows = listing().json()
    assert [(r["name"], r["priority"]) for r in rows] == [("C", 1), ("A", 2), ("B", 3)]
    assert a["id"] != b["id"]


def test_reorder_endpoint(db):
    ids = [add(n, p).json()["id"] for n, p in (("A", "9876543001"), ("B", "9876543002"), ("C", "9876543003"))]
    res = client.patch(f"{BASE}/contacts/reorder", json={"ordered_ids": [ids[2], ids[0], ids[1]]})
    assert res.status_code == 200
    assert [(r["name"], r["priority"]) for r in res.json()] == [("C", 1), ("A", 2), ("B", 3)]
    assert [r["name"] for r in listing().json()] == ["C", "A", "B"]


def test_reorder_rejects_incomplete_or_foreign_lists(db):
    a = add("A", "9876543001").json()["id"]
    add("B", "9876543002")
    assert client.patch(f"{BASE}/contacts/reorder", json={"ordered_ids": [a]}).status_code == 400
    assert client.patch(f"{BASE}/contacts/reorder", json={"ordered_ids": [a, a]}).status_code == 400
    assert client.patch(f"{BASE}/contacts/reorder", json={"ordered_ids": [a, "nope"]}).status_code == 400


def test_reorder_rolls_back_on_failure(db, monkeypatch):
    ids = [add(n, p).json()["id"] for n, p in (("A", "9876543001"), ("B", "9876543002"))]
    from app.repositories import emergency_contact_repository as mod

    real = mod.EmergencyContactRepository._client
    calls = {"n": 0}

    class Flaky:
        def __init__(self, inner):
            self.inner = inner

        def table(self, name):
            q = self.inner.table(name)
            orig = q.execute

            def execute():
                if q._op == "update":
                    calls["n"] += 1
                    if calls["n"] == 3:
                        raise Exception("boom")
                return orig()

            q.execute = execute
            return q

    monkeypatch.setattr(mod.EmergencyContactRepository, "_client", lambda self: Flaky(real(self)))
    res = client.patch(f"{BASE}/contacts/reorder", json={"ordered_ids": [ids[1], ids[0]]})
    assert res.status_code == 500
    monkeypatch.setattr(mod.EmergencyContactRepository, "_client", real)
    assert [(r["name"], r["priority"]) for r in listing().json()] == [("A", 1), ("B", 2)]


def test_update_priority_moves_and_keeps_unique(db):
    ids = [add(n, p).json()["id"] for n, p in (("A", "9876543001"), ("B", "9876543002"), ("C", "9876543003"))]
    res = client.patch(f"{BASE}/contacts/{ids[2]}", json={"priority": 1})
    assert res.status_code == 200 and res.json()["priority"] == 1
    assert [(r["name"], r["priority"]) for r in listing().json()] == [("C", 1), ("A", 2), ("B", 3)]


def test_update_phone_validated_and_duplicate_checked(db):
    a = add("A", "9876543001").json()["id"]
    add("B", "9876543002")
    assert client.patch(f"{BASE}/contacts/{a}", json={"phone": "abc"}).status_code == 422
    assert client.patch(f"{BASE}/contacts/{a}", json={"phone": "9876543002"}).status_code == 409
    ok = client.patch(f"{BASE}/contacts/{a}", json={"phone": "98765 43001", "name": "Aa"})
    assert ok.status_code == 200 and ok.json()["name"] == "Aa"


def test_delete_compacts_priorities(db):
    ids = [add(n, p).json()["id"] for n, p in (("A", "9876543001"), ("B", "9876543002"), ("C", "9876543003"))]
    assert client.delete(f"{BASE}/contacts/{ids[0]}").json() == {"deleted": True}
    assert [(r["name"], r["priority"]) for r in listing().json()] == [("B", 1), ("C", 2)]
    assert client.delete(f"{BASE}/contacts/{ids[0]}").status_code == 404


def test_groups_and_filter(db):
    add("Mom", "9876543001", relationship="MOTHER")
    add("Pal", "9876543002", relationship="FRIEND")
    add("Boss", "9876543003", relationship="OTHER", contact_group="COLLEAGUES")
    assert {r["name"] for r in listing("FAMILY").json()} == {"Mom"}
    assert {r["name"] for r in listing("colleagues").json()} == {"Boss"}
    assert listing("OTHER").json() == []
    assert listing("ENEMIES").status_code == 422
    assert add("X", "9876543009", contact_group="NOPE").status_code == 422


def test_other_users_contacts_forbidden(db):
    res = client.get(f"{BASE}/contacts/user/someone-else")
    assert res.status_code == 403


def test_helplines_static_directory():
    res = client.get(f"{BASE}/helplines")
    assert res.status_code == 200
    numbers = {h["number"] for h in res.json()}
    assert {"112", "100", "101", "102", "108", "1091", "181", "1098", "1930"} <= numbers


def test_changes_are_logged_without_phone_numbers(db):
    c = add("Mom", "9876543001").json()["id"]
    client.patch(f"{BASE}/contacts/{c}", json={"name": "Mum", "phone": "9876543009"})
    add("Pal", "9876543002")
    client.patch(f"{BASE}/contacts/reorder", json={"ordered_ids": [c, db.tables["emergency_contacts"][1]["id"]]})
    client.delete(f"{BASE}/contacts/{c}")
    logs = [r for r in db.tables["system_logs"] if r["module"] == 2]
    events = [r["event"] for r in logs]
    for expected in ("CONTACT_ADDED", "CONTACT_UPDATED", "CONTACTS_REORDERED", "CONTACT_DELETED"):
        assert expected in events
    assert all(r["user_id"] == UID for r in logs)
    blob = str(logs)
    assert "9876543" not in blob and "Mom" not in blob


def test_guardian_invite_adds_a_real_contact(db):
    with patch("app.api.v1.guardians.router.UserRepository") as users:
        users.return_value.get_by_firebase_uid.return_value = {"id": USER_ID}
        res = client.post("/api/v1/guardians/invite", json={
            "user_id": USER_ID, "guardian_phone": "9876543001", "guardian_name": "Dad", "relationship": "FATHER"})
    assert res.status_code == 200
    assert res.json()["guardian_phone"] == "+919876543001"
    assert listing().json()[0]["contact_group"] == "FAMILY"
