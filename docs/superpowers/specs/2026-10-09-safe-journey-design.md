# Safe Journey, Behavior Monitoring, Stable Links, Watchdog (design + API contract)

All new backend routes live under `/api/v1`, require the normal bearer token (`get_current_firebase_uid`) unless stated, are scoped to the caller, return generic 500s (log detail), 503 when Supabase is not configured. Identity key everywhere = Firebase uid (text), like `safety_incidents`.

## Principles
- Chat is informational only: it NEVER sends SMS / calls / contact notifications. Distress words in chat only show a banner `[Start SOS] [Start Safe Journey] [Call 112]`; the user must tap. A device-local log entry `CHAT_DISTRESS_DETECTED` is allowed (not shared with contacts).
- Emergencies come from voice, behaviour (Safe Journey monitoring) or the buttons. Voice distress -> SOS countdown (5 s, cancel) -> `triggerSOS('VOICE')` (full pipeline: SMS, call, live sharing, evidence).
- Every action is logged to the database (modules 17 evidence, 18 behavior, 19 incident timeline, 20 admin).
- Contacts are notified by Firebase push (FCM, via the existing Safety Circle / NotificationService path). One SMS (device-side, existing native SOS SMS module) at journey start and on escalation; the SMS link is a stable short link (below).

## Default thresholds (all overridable per journey via `thresholds`, server defaults in `JOURNEY_DEFAULTS` in config)
| key | default | meaning |
|---|---|---|
| corridor_m | 120 | max distance from planned route line before "off route" (effective = max(corridor_m, 2 x gps accuracy)) |
| off_route_hold_s | 45 | breach must persist this long |
| regress_m | 150 | net increase in distance-to-destination over `regress_window_s` while off-route => "moving away" |
| regress_window_s | 90 | |
| stationary_min | 5 | minutes stationary, > `stationary_far_m` from destination |
| stationary_far_m | 200 | |
| eta_grace_min | 10 | minutes (or 25% of planned duration, whichever larger) after ETA before overdue |
| prompt_timeout_s | 45 | "Are you OK?" prompt (stage 1) before escalating |
| sos_countdown_s | 5 | SOS countdown with cancel (stage 3 / voice) |
| min_accuracy_m | 50 | ignore fixes worse than this for deviation logic |
| ping_interval_s | 15 | app -> backend journey ping |
| watchdog_no_contact_min | 5 | backend: active journey with no ping for this long => alert contacts |
| watchdog_overdue_min | 10 | backend: now > planned_eta + this => alert contacts |
| arrival_radius_m | 60 | destination geofence |

## Escalation stages (phone-side engine)
1. Stage 1: vibrate + "Are you OK?" prompt for `prompt_timeout_s`. "I'm fine" resets; "I'm stopping here (10 min)" snoozes deviation logic.
2. Stage 2 (prompt unanswered, or >= 2 strong signals): `POST /journeys/{id}/escalate stage=2` (backend pushes to circle + logs) and device SMS to contacts with the stable link.
3. Stage 3 (still no answer after another prompt_timeout_s, or voice distress, or impact): SOS countdown -> `triggerSOS`.
Signals: off-route corridor, moving-away, sudden stop / stationary, running, device impact/fall, GPS lost, battery critical, ETA overdue.

## Tables (migration `database/schema/0009_journeys_logs.sql`, idempotent, RLS enabled no policies, revoke anon/authenticated)
- `journeys` (id text pk, user_id text, status ACTIVE|ARRIVED|CANCELLED|SOS|EXPIRED, origin_lat/lng, dest_name, dest_lat/lng, route jsonb [[lat,lng],...], planned_eta_at, started_at, ended_at, last_ping_at, last_lat/lng, last_accuracy, last_battery, thresholds jsonb, tracking_code text, incident_id text null (set when SOS), notify_contact_ids jsonb, watchdog_stage int default 0, created_at, updated_at)
- `journey_events` (id uuid, journey_id, user_id, client_event_id, event_type, severity, data jsonb, occurred_at, created_at; unique (user_id, client_event_id) where not null)
- `behavior_events` (id uuid, user_id, journey_id null, incident_id null, signal text, score numeric, severity, data jsonb, client_event_id, occurred_at, created_at; unique (user_id, client_event_id))  -- module 18
- `incident_evidence_access_log` (id uuid, evidence_id uuid, user_id, incident_id, action presign|complete|fail|list|view|download_url, ip text, user_agent text, created_at) -- module 17
- `system_logs` (id uuid, module smallint/text, level, event text, user_id null, actor text null (admin id), data jsonb, ip, created_at) -- module 20 admin/audit + app health; every admin read/write is logged here
- `tracking_links` (code text pk, user_id, session_id text, journey_id null, incident_id null, created_at, expires_at)
Timeline (module 19) stays `incident_timeline_events`; journey lifecycle also mirrors key events into it when `incident_id` exists.

## API
### Journeys
`POST /journeys` body `{id?:string(client uuid), destination:{name?:string,lat:number,lng:number}, origin:{lat,lng}, route:[[lat,lng],...] (<=2000 pts, server simplifies >2000), planned_eta_at:ISO, notify_contact_ids?:string[], thresholds?:{...overrides}}` -> 201 `{id,status:"ACTIVE",thresholds:{merged},tracking:{code,url},started_at}`. Creates journey, a tracking link, logs `JOURNEY_STARTED`, pushes `JOURNEY_STARTED` to the Safety Circle (title "<name> started a journey", body destination + ETA, data {journey_id,url}). Idempotent on `id`.
`POST /journeys/{id}/ping` body `{lat,lng,accuracy?,speed?,battery?,ts?:ISO}` -> 200 `{status,watchdog_stage}`; updates last_* ; appends `incident_locations` only if `incident_id` set; no event spam (log nothing unless battery <= 10 first time => `JOURNEY_BATTERY_LOW`).
`POST /journeys/{id}/events` body `{type,severity?,data?,occurred_at?,client_event_id?}` -> 201; stores in `journey_events` (idempotent on client_event_id). Allowed types: JOURNEY_OFF_ROUTE_DETECTED, JOURNEY_MOVING_AWAY, JOURNEY_STATIONARY, JOURNEY_CHECKIN_PROMPTED, JOURNEY_CHECKIN_OK, JOURNEY_SNOOZED, JOURNEY_GPS_LOST, JOURNEY_BATTERY_LOW, JOURNEY_ETA_OVERDUE, JOURNEY_VOICE_DISTRESS, JOURNEY_REROUTED.
`POST /journeys/{id}/escalate` body `{stage:2|3, reason:string, lat?,lng?}` -> 200 `{notified:int}`; stage 2 pushes `JOURNEY_ESCALATED` to circle ("<name> may need help: <reason>", link), stage 3 additionally records `JOURNEY_SOS_ESCALATED`; logs event.
`POST /journeys/{id}/end` body `{status:"ARRIVED"|"CANCELLED"|"SOS", lat?,lng?, incident_id?}` -> 200 journey; ARRIVED pushes `ARRIVED_SAFE` to circle; logs `JOURNEY_ENDED`; deactivates tracking link.
`GET /journeys` (mine, recent 50) / `GET /journeys/{id}` (+ `events` array).

### Behavior analysis (module 18)
`POST /behavior/events` body `{events:[{signal,score?,severity?,data?,journey_id?,incident_id?,occurred_at?,client_event_id?}]}` (<=100) -> 201 `{stored:int}`. `GET /behavior/events?journey_id=&incident_id=&limit=` (mine). Signals: RUNNING, SUDDEN_STOP, ROUTE_DEVIATION, MOVING_AWAY, STATIONARY, NIGHT_TRAVEL, IMPACT, GPS_LOST, VOICE_DISTRESS, HIGH_RISK_ZONE, plus anything matching ^[A-Z][A-Z0-9_]{1,63}$. Also keep any existing AI_WARNING mapping working.

### Stable short links (fixes "changeable URL in SMS")
Problem: the host (tunnel / API Gateway id) can change, breaking links already sent by SMS. Fix: (1) the backend builds links from env `PUBLIC_BASE_URL` (a Lambda env var, changeable without an app rebuild; ideally a custom domain), (2) SMS carries only `{PUBLIC_BASE_URL}/t/{code}`, an opaque code resolved from the DB, so even after a host change old codes keep working on the new host, (3) the app asks the backend for the link and caches the last known base URL, falling back to the env `EXPO_PUBLIC_TRACKING_BASE_URL` only when offline.
`POST /tracking/links` body `{session_id, journey_id?, incident_id?, ttl_hours?:int(default 24, max 168)}` -> 201 `{code,url,expires_at}`; idempotent per (user_id, session_id) while unexpired.
`GET /tracking/base-url` (auth) -> `{base_url}` (from PUBLIC_BASE_URL, falling back to request origin).
`GET /t/{code}` (public, no auth) -> 302 to `{base}/track.html?sessionId={session_id}`; 404 page if unknown/expired; log nothing identifying; `Cache-Control: no-store`.

### Gemini proxy (key stays server-side: env GEMINI_API_KEY, GEMINI_MODEL)
`POST /ai/chat` body `{message:string(<=2000), context?:{lat?,lng?,address?}, history?:[{role:'user'|'assistant',text}] (<=10)}` -> 200 `{reply,model,source:'gemini'|'fallback'}`. Auth required, per-user rate limit (20/min, in-memory), 10 s upstream timeout, system prompt = calm/authoritative safety assistant (the one from frontend geminiService.ts), falls back to `source:'fallback'` with a safe canned reply when the key is missing/upstream fails. Never stores message bodies; it writes a `system_logs` row (module 9) with the message length only. Key never appears in responses or logs.

### Watchdog (separate scheduled Lambda; module `app/workers/journey_watchdog.py`)
`run_watchdog(now=None) -> dict` (pure, testable): select ACTIVE journeys; (a) `last_ping_at` older than `watchdog_no_contact_min` and watchdog_stage < 1 => push `JOURNEY_NO_CONTACT` to circle ("No update from <name> since <time>, last seen <lat,lng> <link>"), stage=1, log `JOURNEY_WATCHDOG_NO_CONTACT`; (b) now > planned_eta_at + overdue => push `JOURNEY_OVERDUE`, stage=2, log `JOURNEY_WATCHDOG_OVERDUE`; (c) active > 24 h => status EXPIRED. Idempotent (stage column + events). Handler `app/workers/watchdog_lambda.py::handler(event, context)` calls run_watchdog; also add EventBridge-triggered detection in `app/lambda_handler.py` is NOT wanted - keep it a separate handler. Pushes use the existing NotificationService / Safety Circle `dispatch_safety_event` with Firebase from `FIREBASE_SERVICE_ACCOUNT_JSON`. Document deploy in `deployment/watchdog-lambda.md` (same image, CMD override `app.workers.watchdog_lambda.handler`, EventBridge `rate(1 minute)`, env vars list, IAM: none beyond logs).

### Module 17/20 logging
- Evidence router writes `incident_evidence_access_log` for presign/complete/fail/list/get (incl. IP + UA).
- `app/services/system_log.py::log_event(module, event, *, user_id=None, actor=None, level='INFO', data=None, ip=None)` best-effort (never raises); used by journeys, tracking, ai chat (length only), auth login failures/successes (no phone/PII in data), evidence, admin.
- Admin API (`/admin/*`, requires admin: uid present in `admin_users` table or in env `ADMIN_UIDS`): `GET /admin/overview` {users, active_journeys, active_incidents, incidents_24h, evidence_count, notifications_24h}, `GET /admin/incidents?status=&limit=`, `GET /admin/users?limit=&q=`, `PATCH /admin/users/{id}` (status), `GET /admin/logs?module=&level=&event=&limit=&before=`, `GET /admin/hotspots`, `GET /admin/health`. Every admin call logs a `system_logs` row (actor=uid, module 20). Shapes should match what frontend/src/data/admin.ts expects (read it).

## Deviations
Backend-side deviations/clarifications from the contract above (implemented in `backend/`):
- `POST /journeys` replay of an existing id returns 200 (same body) instead of 201, and never re-notifies; an id owned by another user returns 409. `id` must match `^[A-Za-z0-9_-]{8,128}$`. `planned_eta_at` is required. Response/GET shape: `{id,status,origin{lat,lng},destination{name,lat,lng},route,planned_eta_at,started_at,ended_at,last_ping_at,last_location{lat,lng,accuracy,battery},thresholds,tracking{code,url},incident_id,notify_contact_ids,watchdog_stage}`; `GET /journeys` returns `{journeys:[...]}` without `route`; `GET /journeys/{id}` adds `events:[{id,type,severity,data,occurred_at,client_event_id}]`.
- The journey's tracking link uses the **journey id as the tracking session id**: the app must publish live location to Firebase `tracking_sessions/<journeyId>` for `/t/{code}` to show it.
- `POST /journeys/{id}/end` with status `SOS` does NOT deactivate the tracking link (it may already be texted to contacts); ARRIVED/CANCELLED do.
- `POST /journeys/{id}/escalate` de-duplicates the same stage within 60 s (returns `{notified:0,deduplicated:true}`). `ping` returns `{status,watchdog_stage,ts}` and re-arms `watchdog_stage` 1 -> 0 when the phone reconnects after a NO_CONTACT alert. `battery` is a percent 0-100. Journeys are created with `last_ping_at = started_at` so silence is measured from the start.
- Unknown threshold keys or non-numeric values -> 422; numeric values are clamped to `JOURNEY_LIMITS` (journey_service.py). Server-wide env overrides: `JOURNEY_<KEY>`.
- Behaviour events: `journey_id` must belong to the caller (404 otherwise); `GET /behavior/events` returns `{events:[...]}`.
- Admin: response shapes follow `frontend/src/data/admin.ts` (`{overview}`/`{users}`/`{health}`/`{hotspots}`; `/admin/overview` also returns the flat keys of the contract plus those the dashboard uses). Extra `GET /admin/incidents/analytics`. Users come from `public.users` (`status` = `is_active`); `PATCH /admin/users/{id}` only accepts `status: active|suspended` (`is_admin` -> 422; admins are defined by `ADMIN_UIDS` or `admin_users.firebase_uid`, a column added by migration 0009 when `admin_users` exists). `/admin/logs` returns `{logs,next_before}`.
- `/ai/analyze` (hardcoded stub, previously not mounted) was removed from the router; only `/ai/chat` is mounted.
- system_logs module numbers: 1 auth, 8 tracking, 9 ai, 17 evidence, 18 behaviour, 19 journey, 20 admin, 21 watchdog.
