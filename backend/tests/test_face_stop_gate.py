from datetime import datetime, timedelta, timezone

import pytest

from app.repositories.incident_repository import FaceVerificationRequired, IncidentRepository


class _Query:
    def __init__(self, rows):
        self._rows = rows
        self.since = None

    def select(self, *_a):
        return self

    def eq(self, *_a):
        return self

    def gte(self, _col, value):
        self.since = value
        return self

    def limit(self, *_a):
        return self

    def execute(self):
        class R:
            data = self._rows
        return R()


class _Client:
    def __init__(self, verified):
        self.verified = verified

    def table(self, _name):
        return _Query([{"id": 1}] if self.verified else [])


def _repo(verified):
    repo = IncidentRepository.__new__(IncidentRepository)
    repo._client = lambda: _Client(verified)
    return repo


def _ago(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat()


@pytest.mark.parametrize("status", ["RESOLVED", "CLOSED"])
def test_close_without_face_check_is_refused(status):
    with pytest.raises(FaceVerificationRequired):
        _repo(False).require_face_verified_stop("u", _ago(minutes=5), "ACTIVE", status)


def test_close_with_face_check_is_allowed():
    _repo(True).require_face_verified_stop("u", _ago(minutes=5), "ACTIVE", "RESOLVED")


def test_accidental_cancel_in_grace_window_is_allowed():
    _repo(False).require_face_verified_stop("u", _ago(seconds=5), "ACTIVE", "CANCELLED")


def test_late_cancel_needs_face_check():
    with pytest.raises(FaceVerificationRequired):
        _repo(False).require_face_verified_stop("u", _ago(minutes=2), "ACTIVE", "CANCELLED")


def test_already_closed_and_non_terminal_changes_skip_the_check():
    _repo(False).require_face_verified_stop("u", _ago(minutes=5), "RESOLVED", "RESOLVED")
    _repo(False).require_face_verified_stop("u", _ago(minutes=5), "ACTIVE", "ESCALATED")
