"""Per-incident hash chain over evidence rows (tamper-EVIDENCE, not tamper-proof).

chain_hash = sha256(prev_chain_hash || sha256 || size_bytes || created_at), hex, fields joined by "|".
The first link uses GENESIS as prev_chain_hash. Anyone able to write the database AND recompute every
later link can still forge a chain; this only guarantees that an edit of a stored row (hash, size,
timestamp) or removal of an earlier item is detectable by the owner.
"""
import hashlib
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

GENESIS = "0" * 64


def canon_ts(value: Any) -> str:
    """Stable timestamp text: UTC ISO-8601 with microseconds, whatever format the DB returns."""
    if isinstance(value, datetime):
        dt = value
    else:
        text = str(value or "").strip().replace("Z", "+00:00")
        try:
            dt = datetime.fromisoformat(text)
        except ValueError:
            return text
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat(timespec="microseconds")


def compute_chain_hash(prev_hash: str, sha256: str, size_bytes: int, created_at: Any) -> str:
    material = f"{prev_hash}|{str(sha256).lower()}|{int(size_bytes)}|{canon_ts(created_at)}"
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def verify_chain(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    """rows: chained evidence rows of ONE incident (any order). Reports the first broken link."""
    ordered = sorted(rows, key=lambda r: (int(r.get("chain_seq") or 0), str(r.get("id"))))
    prev = GENESIS
    expected_seq = 1
    for row in ordered:
        seq = int(row.get("chain_seq") or 0)
        problem: Optional[str] = None
        if seq != expected_seq:
            problem = "an earlier item is missing (deleted or removed)"
        elif (row.get("prev_hash") or "") != prev:
            problem = "link to the previous item does not match"
        elif compute_chain_hash(row.get("prev_hash") or "", row["sha256"], row["size_bytes"], row["created_at"]) != row.get(
            "chain_hash"
        ):
            problem = "stored hash, size or timestamp was changed"
        if problem:
            return {
                "valid": False,
                "checked": len(ordered),
                "first_broken": {"evidence_id": str(row.get("id")), "seq": seq, "reason": problem},
                "head": None,
            }
        prev = row["chain_hash"]
        expected_seq = seq + 1
    return {"valid": True, "checked": len(ordered), "first_broken": None, "head": prev if ordered else None}
