"""Tiny in-memory stand-in for the supabase-py client (table().select/insert/update/eq/order/limit)."""
import uuid
from types import SimpleNamespace

UNIQUE = {
    "safety_incidents": [("id",)],
    "incident_timeline_events": [("user_id", "client_event_id")],
    "incident_evidence": [("id",)],
}
UUID_PK = {"incident_timeline_events", "incident_locations", "incident_evidence"}


class FakeSupabase:
    def __init__(self):
        self.tables = {}

    def table(self, name):
        return _Query(self, name)


class _Query:
    def __init__(self, db, name):
        self.db, self.name = db, name
        self.rows = db.tables.setdefault(name, [])
        self._op, self._payload, self._filters = "select", None, []
        self._order, self._limit = None, None

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op, self._payload = "insert", dict(payload)
        return self

    def update(self, payload):
        self._op, self._payload = "update", dict(payload)
        return self

    def eq(self, col, val):
        self._filters.append((col, val))
        return self

    def order(self, col, desc=False):
        self._order = (col, desc)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _match(self, row):
        return all(row.get(c) == v for c, v in self._filters)

    def execute(self):
        if self._op == "insert":
            row = self._payload
            if self.name in UUID_PK:
                row.setdefault("id", str(uuid.uuid4()))
            for cols in UNIQUE.get(self.name, []):
                key = tuple(row.get(c) for c in cols)
                if None in key:
                    continue
                if any(tuple(r.get(c) for c in cols) == key for r in self.rows):
                    raise Exception("duplicate key value violates unique constraint (23505)")
            self.rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        matched = [r for r in self.rows if self._match(r)]
        if self._op == "update":
            for r in matched:
                r.update(self._payload)
            return SimpleNamespace(data=[dict(r) for r in matched])
        if self._order:
            col, desc = self._order
            matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=[dict(r) for r in matched])
