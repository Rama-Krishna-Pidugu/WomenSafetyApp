"""POST /users/profile must not let a caller claim another account's row by typing its phone number."""
import pytest

from app.repositories.user_repository import PhoneInUseError, UserRepository
from app.schemas.user import UserCreate


class _Q:
    def __init__(self, store):
        self.store = store

    def update(self, fields):
        self.store["updated"] = fields
        return self

    def upsert(self, fields, on_conflict=None):
        self.store["upserted"] = fields
        return self

    def eq(self, *_):
        return self

    def execute(self):
        class R:
            data = [{"id": "row-1"}]
        return R()


class _Client:
    def __init__(self, store):
        self.store = store

    def table(self, _name):
        return _Q(self.store)


def _repo(monkeypatch, store, victim_phone="+919999999999"):
    repo = UserRepository()
    monkeypatch.setattr(repo, "_client", lambda: _Client(store))
    monkeypatch.setattr(repo, "get_by_identifier", lambda _p: {"id": "victim", "firebase_uid": "victim-uid", "phone": victim_phone})
    return repo


def _payload():
    return UserCreate(firebase_uid="attacker-uid", full_name="Attacker", phone="+919999999999")


def test_unverified_phone_cannot_take_over_existing_account(monkeypatch):
    store = {}
    with pytest.raises(PhoneInUseError):
        _repo(monkeypatch, store).upsert_profile(_payload(), verified_phone=None)
    assert "updated" not in store and "upserted" not in store


def test_other_verified_phone_cannot_take_over_existing_account(monkeypatch):
    store = {}
    with pytest.raises(PhoneInUseError):
        _repo(monkeypatch, store).upsert_profile(_payload(), verified_phone="+918888888888")
    assert "updated" not in store


def test_verified_owner_of_the_phone_can_relink(monkeypatch):
    store = {}
    _repo(monkeypatch, store).upsert_profile(_payload(), verified_phone="+919999999999")
    assert store["updated"]["firebase_uid"] == "attacker-uid"  # the legitimate holder re-linking after a new sign-in
