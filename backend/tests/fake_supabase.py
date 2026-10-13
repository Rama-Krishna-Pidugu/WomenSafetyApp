"""Tiny in-memory stand-in for the supabase-py client.

Supports table().select/insert/upsert/update/delete with eq/neq/in_/lt/lte/gt/gte/is_/ilike,
order (chainable), limit, range and select(count="exact").
"""
import uuid
from types import SimpleNamespace

UNIQUE = {
    "safety_incidents": [("id",)],
    "incident_timeline_events": [("user_id", "client_event_id")],
    "incident_evidence": [("id",)],
    "journeys": [("id",)],
    "journey_events": [("user_id", "client_event_id")],
    "behavior_events": [("user_id", "client_event_id")],
    "tracking_links": [("code",)],
    "simulated_risk_zones": [("id",)],
}
UUID_PK = {
    "incident_timeline_events", "incident_locations", "incident_evidence",
    "journey_events", "behavior_events", "incident_evidence_access_log", "system_logs",
    "admin_access_grants", "fake_call_logs",
}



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
        self._orders, self._limit, self._range, self._count = [], None, None, False

    def select(self, *a, count=None, **_k):
        self._op = "select"
        cols = a[0] if a and isinstance(a[0], str) else "*"
        # Like PostgREST, return only the requested plain columns (no joins/aliases/star).
        self._cols = None if ("*" in cols or "(" in cols or ":" in cols) else [c.strip() for c in cols.split(",") if c.strip()]
        self._count = bool(count)
        return self

    def insert(self, payload):
        self._op, self._payload = "insert", payload
        return self

    def upsert(self, payload, on_conflict=None, **_k):
        self._op, self._payload, self._conflict = "upsert", dict(payload), on_conflict
        return self

    def update(self, payload):
        self._op, self._payload = "update", dict(payload)
        return self

    def delete(self):
        self._op = "delete"
        return self

    def _f(self, col, op, val):
        self._filters.append((col, op, val))
        return self

    def eq(self, col, val):
        return self._f(col, "eq", val)

    def neq(self, col, val):
        return self._f(col, "neq", val)

    def in_(self, col, vals):
        return self._f(col, "in", list(vals))

    def lt(self, col, val):
        return self._f(col, "lt", val)

    def lte(self, col, val):
        return self._f(col, "lte", val)

    def gt(self, col, val):
        return self._f(col, "gt", val)

    def gte(self, col, val):
        return self._f(col, "gte", val)

    def is_(self, col, val):
        return self._f(col, "is", val)

    def ilike(self, col, val):
        return self._f(col, "ilike", val)

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    @staticmethod
    def _cmp(op, have, val):
        if op == "eq":
            return have == val
        if op == "neq":
            return have != val
        if op == "in":
            return have in val
        if op == "is":
            return have is None if val in ("null", None) else have == val
        if op == "ilike":
            needle = str(val).strip("%").lower()
            return needle in str(have or "").lower()
        if have is None:
            return False
        if op == "lt":
            return str(have) < str(val)
        if op == "lte":
            return str(have) <= str(val)
        if op == "gt":
            return str(have) > str(val)
        if op == "gte":
            return str(have) >= str(val)
        return False

    def _match(self, row):
        return all(self._cmp(op, row.get(c), v) for c, op, v in self._filters)

    def _insert_one(self, row):
        row = dict(row)
        if self.name in UUID_PK:
            row.setdefault("id", str(uuid.uuid4()))
        for cols in UNIQUE.get(self.name, []):
            key = tuple(row.get(c) for c in cols)
            if None in key:
                continue
            if any(tuple(r.get(c) for c in cols) == key for r in self.rows):
                raise Exception("duplicate key value violates unique constraint (23505)")
        self.rows.append(row)
        return dict(row)

    def execute(self):
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            return SimpleNamespace(data=[self._insert_one(r) for r in items], count=None)
        if self._op == "upsert":
            key = (self._conflict or "id").split(",")
            for r in self.rows:
                if all(r.get(k) == self._payload.get(k) for k in key):
                    r.update(self._payload)
                    return SimpleNamespace(data=[dict(r)], count=None)
            return SimpleNamespace(data=[self._insert_one(self._payload)], count=None)
        matched = [r for r in self.rows if self._match(r)]
        if self._op == "update":
            for r in matched:
                r.update(self._payload)
            return SimpleNamespace(data=[dict(r) for r in matched], count=None)
        if self._op == "delete":
            for r in matched:
                self.rows.remove(r)
            return SimpleNamespace(data=[dict(r) for r in matched], count=None)
        total = len(matched)
        for col, desc in reversed(self._orders):
            matched.sort(key=lambda r, c=col: str(r.get(c) or ""), reverse=desc)
        if self._range is not None:
            matched = matched[self._range[0] : self._range[1] + 1]
        if self._limit is not None:
            matched = matched[: self._limit]
        if getattr(self, "_cols", None):
            matched = [{c: r[c] for c in self._cols if c in r} for r in matched]
        return SimpleNamespace(data=[dict(r) for r in matched], count=total if self._count else None)
