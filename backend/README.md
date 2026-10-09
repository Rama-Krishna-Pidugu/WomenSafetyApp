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
