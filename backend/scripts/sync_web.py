"""Build the static Vercel bundle in ``web/`` from the backend's static sources.

    python backend/scripts/sync_web.py          # write files
    python backend/scripts/sync_web.py --check  # exit 1 if anything is out of date
"""
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
STATIC = REPO / "backend" / "app" / "static"
WEB = REPO / "web"

SENTRY_DSN = "https://cebf347ac45e1f6fb8d7c549ad68b9d1@o4511977779036161.ingest.us.sentry.io/4512229384519680"
SENTRY_ENV = "production"


def expected() -> dict[Path, bytes]:
    html = (STATIC / "admin.html").read_text(encoding="utf-8")
    html = html.replace("__SENTRY_DSN__", SENTRY_DSN).replace("__SENTRY_ENV__", SENTRY_ENV)
    return {
        WEB / "admin-console" / "index.html": html.encode("utf-8"),
        WEB / "admin-console" / "admin.js": (STATIC / "admin.js").read_bytes(),
        WEB / "admin-console" / "admin.css": (STATIC / "admin.css").read_bytes(),
        WEB / "admin-console" / "admin-timeline.js": (STATIC / "admin-timeline.js").read_bytes(),
        WEB / "admin-console" / "admin-timeline.css": (STATIC / "admin-timeline.css").read_bytes(),
        WEB / "admin-console" / "admin-charts.js": (STATIC / "admin-charts.js").read_bytes(),
        WEB / "admin-console" / "admin-analytics.js": (STATIC / "admin-analytics.js").read_bytes(),
        WEB / "admin-console" / "admin-hotspots.js": (STATIC / "admin-hotspots.js").read_bytes(),
        WEB / "admin-console" / "admin-response.js": (STATIC / "admin-response.js").read_bytes(),
        WEB / "admin-console" / "admin-contacts.js": (STATIC / "admin-contacts.js").read_bytes(),
        WEB / "admin-console" / "admin-health.js": (STATIC / "admin-health.js").read_bytes(),
        # web/track.{html,css,js} are the source of truth; the backend serves byte-identical copies.
        STATIC / "track.html": (WEB / "track.html").read_bytes(),
        STATIC / "track.css": (WEB / "track.css").read_bytes(),
        STATIC / "track.js": (WEB / "track.js").read_bytes(),
    }


def drifted() -> list[Path]:
    return [p for p, data in expected().items() if not p.exists() or p.read_bytes() != data]


def main(argv: list[str]) -> int:
    if "--check" in argv:
        bad = drifted()
        for p in bad:
            print(f"out of date: {p.relative_to(REPO)}")
        return 1 if bad else 0
    for p, data in expected().items():
        if p.exists() and p.read_bytes() == data:
            continue
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        print(f"wrote {p.relative_to(REPO)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
