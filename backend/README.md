# Aegis Women Safety App - Backend

Unified FastAPI Backend Server integrated with Supabase for FCM tokens, push notifications, emergency contacts, and SOS incidents.

## Directory Structure

```
backend/
├── app/
│   ├── main.py               # FastAPI entrypoint & router inclusion
│   ├── database.py           # Supabase DB connection client
│   ├── schemas/              # Pydantic data schemas
│   └── routers/              # API Route Handlers
├── database/                 # SQL schemas & migration scripts
├── tests/                    # Backend automated tests
├── .env                      # Local environment configuration
├── requirements.txt          # Python dependencies
└── README.md
```

## Setup & Running locally

1. **Install Dependencies**:
   ```bash
   pip install -r requirements.txt
   ```

2. **Run Server**:
   ```bash
   uvicorn app.main:app --reload --port 8000 --host 0.0.0.0
   ```

3. **API Documentation**:
   Once running, access Swagger interactive API docs at `http://localhost:8000/docs`.

## Incident event log

Incidents, timeline events, GPS breadcrumbs and evidence metadata are stored in Supabase Postgres
(`database/schema/0008_incidents_evidence.sql`: `safety_incidents`, `incident_timeline_events`,
`incident_locations`, `incident_evidence`). There is no local/in-memory fallback: the API returns
`503` when Supabase is not configured and a generic `500` on database errors.

Events are appended with `POST /api/v1/incidents/{id}/timeline` (idempotent per user and
`clientEventId`) or `POST /api/v1/emergency/incidents/sync`. The backend accepts any
`UPPER_SNAKE_CASE` event type; the SOS / evidence pipeline uses:

`SOS_TRIGGERED`, `SOS_ACTIVATED`, `SOS_CANCELLED`, `LIVE_SHARING_STARTED`, `LIVE_SHARING_STOPPED`,
`CONTACTS_NOTIFIED`, `SMS_SENT`, `CALL_INITIATED`, `AUDIO_RECORDING_STARTED`,
`AUDIO_RECORDING_STOPPED`, `AUDIO_UPLOADED`, `VIDEO_RECORDING_STARTED`, `VIDEO_RECORDING_STOPPED`,
`VIDEO_UPLOADED`, `PHOTO_CAPTURED`, `EVIDENCE_UPLOAD_FAILED`.

`INCIDENT_CREATED` and `INCIDENT_<STATUS>` are written by the server on create / status change.
`/emergency/sos/trigger` writes `SOS_TRIGGERED` then `SOS_ACTIVATED`; `/evidence/{id}/complete`
writes `AUDIO_UPLOADED` / `VIDEO_UPLOADED` / `PHOTO_CAPTURED` (metadata `uploaded: true`) and
`/evidence/{id}/fail` writes `EVIDENCE_UPLOAD_FAILED`.

### Evidence (S3)

Set `S3_BUCKET` (and optionally `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
`S3_PRESIGN_EXPIRES_SECONDS`, default 900; without keys the boto3 credential chain / IAM role is
used). Endpoints (all authenticated and user-scoped): `POST /evidence/presign`,
`POST /evidence/{id}/complete`, `POST /evidence/{id}/fail`, `GET /evidence?incident_id=`,
`GET /evidence/{id}`. Without `S3_BUCKET` they return `503`. The bucket needs no public access;
uploads are SSE-S3 (AES256) and checksum-pinned (`x-amz-checksum-sha256`).

## Safe Journey, behaviour monitoring, short links, AI chat, admin, watchdog

Design contract: `docs/superpowers/specs/2026-10-09-safe-journey-design.md`. Apply
`database/schema/0009_journeys_logs.sql` (also mirrored into `database/setup.sql`) before using these.
All routes are under `/api/v1`, bearer-auth, scoped to the caller; 503 when Supabase is not configured.

| Area | Routes |
|---|---|
| Journeys | `POST /journeys`, `GET /journeys`, `GET /journeys/{id}`, `POST /journeys/{id}/ping`, `/events`, `/escalate`, `/end` |
| Behaviour (module 18) | `POST /behavior/events`, `GET /behavior/events` |
| Short links | `POST /tracking/links`, `GET /tracking/base-url`; public `GET /t/{code}` (302 to `/track.html?sessionId=`) |
| AI chat | `POST /ai/chat` (Gemini proxy, 20 msg/min/user, 10 s timeout, canned fallback) |
| Admin (module 20) | `GET /admin/overview`, `/incidents`, `/incidents/analytics`, `/users`, `PATCH /admin/users/{id}`, `/logs`, `/hotspots`, `/health` |

### Environment variables
| Var | Purpose |
|---|---|
| `PUBLIC_BASE_URL` | Stable origin used to build `{PUBLIC_BASE_URL}/t/{code}` links. Unset = request origin honouring `X-Forwarded-Proto/Host/Port`. Set it on the API **and** the watchdog Lambda. |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Server-side Gemini key (never logged or returned) and model (default `gemini-2.0-flash`). Without a key `/ai/chat` answers with `source: "fallback"`. |
| `ADMIN_UIDS` | Comma-separated Firebase UIDs allowed on `/admin/*` (also: an active `admin_users` row with `firebase_uid`). |
| `JOURNEY_<KEY>` | Optional server-wide override of a default threshold, e.g. `JOURNEY_CORRIDOR_M=150`. Per-journey `thresholds` in the request are validated and clamped (see `JOURNEY_LIMITS` in `app/services/journey_service.py`). |

### Stable links
SMS contains only `{PUBLIC_BASE_URL}/t/{code}`. The code is resolved from `tracking_links`, so when the API host
changes, update `PUBLIC_BASE_URL` and old links keep working. Journey links use the journey id as the tracking
session id (the app must publish live location to `tracking_sessions/<journeyId>`).

### Logging
`app/services/system_log.py::log_event` (best effort, never raises) writes `system_logs` (module numbers: 1 auth,
8 tracking, 9 ai, 17 evidence, 18 behaviour, 19 journey, 20 admin, 21 watchdog). The evidence router also writes
`incident_evidence_access_log` (presign/complete/fail/list/view with IP + user agent). No PII or message bodies.

### Watchdog
`app/workers/journey_watchdog.py::run_watchdog` is run each minute by a scheduled Lambda
(`app.workers.watchdog_lambda.handler`). Deploy steps: `deployment/watchdog-lambda.md`.

### Tests
`cd backend && venv/Scripts/python.exe -m pytest tests -q -p no:cacheprovider`
