# Women Safety App - Audit TODO (2026-10-09)

Branch: `audit/module-completion-fixes` (from `origin/Integration`). Source of truth for modules: `docs/Women safety App_project1.docx`.

Baseline after fixes: tsc clean, Jest 82/82 suites (315 tests), backend pytest 23/23.

## Done in this audit
- [x] NearbyHelpScreen: restored deleted `mapContainer` / `mapBottomCard` styles
- [x] HomeScreen + NearbyHelpScreen tests fixed (new labels, safe-area mock)
- [x] RootStack circular import of `App.tsx` removed (`src/utils/sentryNavigation.ts`); RootStack test no longer hangs
- [x] Android: removed duplicate `FakeCallTileService.java` (Kotlin one kept; manifest entry kept in `withFakeCallTile.js`)
- [x] Backend: `APP_SESSION_SECRET` restored in Settings (required when DEBUG off)
- [x] Backend: unsigned-JWT fallback only when DEBUG on; DEBUG now defaults False (local `.env` got `DEBUG=True`)
- [x] Backend: auth added to `/notifications/*`, `/incidents/sync`, `/incidents/history`; `/devices/deactivate` checks ownership
- [x] Backend: Safety Circle dispatch failure no longer 500s an SOS
- [x] Sentry: `/sentry-debug` DEBUG-only, hardcoded backend DSN removed, PII off (backend + frontend), sample rate 0.1

## Needs your decision
- [ ] Admin dashboard / evidence / report feed: rebuild as FastAPI endpoints (recommended) or restore Supabase edge functions
- [ ] Shake trigger: HomeScreen countdown vs RootStack `useShakeDetector` jumping straight to Sos (two listeners). Pick one behaviour
- [ ] Audio/video recording: make real (cherry-pick `ba70038`, `f55eaba`; expo-audio + CameraView) or keep as demo
- [ ] Commit the cleaned tree (Java deletion, `sentryNavigation.ts`, temp test `RootStackTmp.test.tsx` removal) - on top of or squashing `7f5b35e`

## Module gaps (docs vs code)
- [ ] 1 Auth: biometric login missing
- [ ] 2 Contacts: family grouping entity, helpline directory/defaults, priority uniqueness/reorder, phone validation
- [ ] 3 SOS: power-button 3-5x trigger missing; voice SOS never calls `triggerSOS`; wearable SOS sends 0,0 to nonexistent `/wearables/*`; backend SMS is a log-only stub; `/sos/trigger` returns hardcoded `sos-456`/danger 90 and persists nothing
- [ ] 4 GPS: route is straight-line; backend `/gps/geofence/check` unauthenticated, no prefix, hardcoded zone
- [ ] 5/18 AI: backend `/ai/analyze` always LOW and unauthenticated; two duplicate behavior engines (`modules/behavior` vs `services/behaviorAnalysisService.ts`)
- [ ] 6 Audio: `audioRecordingService.ts` uses expo-av style API on expo-audio (needs `new AudioModule.AudioRecorder`, `prepareToRecordAsync/record/stop`); no noise reduction; no real tamper-proofing
- [ ] 7 Video/photos: `photoEvidenceService.ts` fake (1x1 PNG, no camera, uploads nonexistent file)
- [ ] 8 Fake call: native `FakeCallActivity.kt:346` ignores ringtone choice; `autoPlayVoice` never read natively; ringtones hotlinked from bigsoundbank.com (bundle locally); no JS fallback in `scheduleFakeCall`
- [ ] 9 Chatbot: Gemini key in client bundle (proxy via backend); timeout log says 6s vs 3.5s actual
- [ ] 10/11 Safe route + risk zones: no safety scoring, no prediction model/backend
- [ ] 12 Reports: feed reads missing edge fn; param mismatch (`lat/lng` vs `latitude/longitude/radius_km`); no moderation; unbounded upload read, no size cap
- [ ] 14 Wearable: backend `/wearables/*` missing; `pairDevice` fakes success on error
- [ ] 15 Voice: AI model stub (confidence 0)
- [ ] 17 Evidence: backend `/evidence/upload` stub; no app-level encryption/backup/retention
- [x] 19 Timeline: Supabase-backed (SQLite/in-memory fallback removed); `clientEventId` lookup is user-scoped (unique index per user + scoped select); full timeline screen (`modules/timeline`) with summary, category filters, GPS trail, recordings link, wired from Incident Detail
- [ ] 20 Admin: contact stats + response monitoring missing; no server-side admin check in repo

## Security / backend bugs still open
- [ ] `firebase-database-rules.json`: `tracking_sessions` world-readable, unauthenticated create/overwrite -> require auth + owner binding + unguessable ids
- [ ] `/auth/login`: rate limit; generic 401 (account enumeration); `user_repository` loads all users for phone suffix match
- [ ] `/auth/set-password` returns fake `access_token="password_updated_ok"`
- [ ] CORS `*` with credentials
- [ ] 500 responses leak `str(err)` (safety_circle, face, users, reports, emergency)
- [ ] Face upload validation too loose (OR of content-type/magic/extension) - require magic bytes
- [ ] Safety Circle: allow-list `event_type`; FCM targeting by fuzzy phone match (needs contact acceptance); `/events` hardcodes COMPLETED
- [ ] Unauthenticated stubs: `/ai`, `/gps`, `/guardians`, `/evidence` - add auth or remove
- [ ] Delete dead `backend/app/routers/{emergency,notifications}.py`
- [ ] `backend/.gitignore` ignores `.env.example`
- [ ] Restrict Firebase API key in `frontend/google-services.json` (GCP console)
- [ ] `locationService.ts` silently falls back to a fixed default location (Vijayawada) on permission denial
- [ ] Hardcoded frontend Sentry DSN default in `App.tsx`; verbose console.log of URLs in `apiClient.ts`/`apiConfig.ts`; hardcoded prod URL `api.aegissafety.app`

## Frontend wiring
- [ ] `apiEndpoints.ts` dead/wrong routes: `/ai/query`, `/ai/emergency`, `/emergency/alert`, `/emergency/presigned-url`, `/emergency/history`, `/user/*`, `/gps/nearby`, `/notification/send` (backend is `/notifications/send`)
- [ ] Two base-URL mechanisms; `.env.example` ports 8001 vs 8000
- [ ] `app.json:69` stray `expo-av` plugin entry (not in package.json) - verify
- [ ] Delete dead `custom-android-files/SafetyPackage.kt` + copy-list entry; make `withSafetyFeatures.js` fail loudly when `PackageList(this).packages.apply {` match is missing

## Database / schema
- [ ] `crowd_reports` defined twice incompatibly (`database/schema/0005` vs `backend/database/crowd_reports_migration.sql`)
- [ ] Missing DDL: `trusted_faces`, `incident_events`, `admin_users` (+enum), `incident_timeline_events`, `incident_locations`
- [ ] Enable RLS on `users`, `emergency_contacts`, `devices`, `safety_events`, `notification_preferences`, `live_location_sessions`, `notifications`, `sos_incidents`
- [ ] Alembic: versions 001-003 cover only device_tokens/notification_logs; rebuild baseline; export `SafetyEvent` in `models/__init__.py`; `event_metadata` vs `metadata` column drift
- [ ] `0007_safety_circle.sql` depends on tables not created by `database/schema/*` / `setup.sql`; fresh install fails
- [ ] Incidents in SQLite (ephemeral on Lambda) vs Supabase uuid ids - pick one store

## Branches
- [ ] Delete merged: `main` (fast-forward when ready), `feature/nearby-services`, `feat/crowd-sourced-incident-reporting`, `feature/SOS`, `feature/SOS(sms)`, `featureSOS(sms)`, `feature/frontend-screens-permissionConfig`, `fix-live-emergency-contacts`
- [ ] Cherry-pick: `ba70038` (audio recording), `f55eaba` (expo-audio migration), `1678aef` (fake-call deep link)
- [ ] Check `efcdfa1` (reports API on `fastapi-backend-only`) exists in Integration
- [ ] Do NOT merge: `jayasri-fakecallgen`, `SOSsmsService`, `face-verification`, `ai-repo/*` (unrelated history; maybe cherry-pick FCM token work `recover-fcm-work` and health-check fix `9ded8ab`)

## Before testing on device
- [ ] Set `APP_SESSION_SECRET` in `backend/.env`; `DEBUG=True` wherever Firebase credentials are absent
- [ ] `pip install -r backend/requirements.txt` in the venv (sentry-sdk was missing)

---
## Update (second pass, same day)

### Done
- [x] Recording modules real: audio (expo-audio, 60s segments, real SHA-256), photo + video (expo-camera via `EvidenceCameraHost`, now mounted in RootStack), no more fake fallbacks
- [x] S3 evidence via backend presigned URLs: `/api/v1/evidence/presign|{id}/complete|{id}/fail|list|get` (SSE AES256 + S3-verified SHA-256 checksum); presign auto-registers an unsynced client incident id
- [x] Incident + timeline + GPS + evidence persisted in Supabase (SQLite / in-memory fallback removed). Live smoke test against the real project passed
- [x] Event log per incident: SOS_TRIGGERED, SOS_ACTIVATED, SOS_CANCELLED, LIVE_SHARING_STARTED/STOPPED, CONTACTS_NOTIFIED, SMS_SENT, CALL_INITIATED, AUDIO/VIDEO_RECORDING_STARTED/STOPPED, AUDIO/VIDEO_UPLOADED, PHOTO_CAPTURED, EVIDENCE_UPLOAD_FAILED (list in backend/README.md)
- [x] Supabase project `lyrbwupbakxyualuqqmv`: applied `incidents_evidence_0008` and `enable_rls_users_contacts_sos_incidents`
- [x] Security batch: login rate limit + generic 401, CORS from env, generic 500s, face magic-byte validation, safety-circle allow-list + exact phone match, gps/ai/guardians auth, Firebase RTDB rules (auth + ownerUid), dead routers deleted
- [x] SOSsmsService selective port: places + OSRM safe-route backend (`/api/v1/places/*`, auth required) and frontend `safeRouteService`; isSos flag and "<name> needs immediate help!" SMS. Skipped (superseded): REST tracking design, tracking URLs, SafeRouteScreen wholesale
- [x] Cherry-picks f55eaba / 1678aef: already covered by current code (expo-audio in place; Kotlin tile replaces Java)

### You must do (manual)
- [ ] Run this in Supabase (my attempt was declined): `drop policy if exists "Allow everything for development" on public.trusted_faces; revoke all on public.trusted_faces from anon, authenticated;`  - the policy exposes face embeddings to anonymous users
- [ ] Other advisor items: `spatial_ref_sys` RLS, 8 SECURITY DEFINER views (`active_incidents`, `v_admin_overview`, ...), anon-executable SECURITY DEFINER functions (`is_admin`, `handle_new_user`, `rls_auto_enable`), postgis in public, leaked-password protection
- [ ] Create the S3 bucket and give the backend IAM user `s3:PutObject`, `s3:GetObject`, `s3:ListBucket` on `evidence/*`; set `S3_BUCKET`, `AWS_REGION`, (`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` or an IAM role) in backend/.env and the deploy environment; add bucket CORS allowing PUT with headers `x-amz-server-side-encryption`, `x-amz-checksum-sha256`, `content-type`
- [ ] Set `APP_SESSION_SECRET` and `CORS_ORIGINS` (add `CORS_ORIGINS` to `.env.example` / deploy env)
- [ ] Deploy updated `firebase-database-rules.json` (`firebase deploy --only database`); verify with the emulator
- [ ] Device-test: mic/camera permissions, foreground-service recording with screen locked, 60s segment rotation, real S3 PUT + /complete

### Still open
- [ ] `/notifications/send`: any authed user can push to any FCM token they supply (restrict to own/circle tokens)
- [ ] `web/track.html` polling fallback calls non-existent `/gps/session/<id>`; port isSos banner from c6bc2d0
- [ ] `data/evidence.ts`: `getAccessLog` returns [] and `deleteEvidence` throws (no backend routes yet); `UploadEvidenceScreen` needs an `incidentId`
- [ ] Frontend never creates an SOS incident row up front (backend now lazily registers it)
- [ ] Unused SQLAlchemy models (`sos_incident`, `incident_timeline_event`, `incident_location`) and Alembic baseline
- [ ] Rate limiter is in-memory (per Lambda instance); move to a shared store for deploy
- [ ] Still open from the first list: biometric login, power-button SOS, voice SOS wiring, wearable backend, fake-call native ringtone/voice, risk-zone prediction, admin dashboard backend

- [ ] Live tracking page is now served by the backend (`/track.html`, `/track/{id}`; copy at `backend/app/static/track.html` must match `web/track.html`, enforced by a test). Redeploy the Lambda image to publish it. Deploy `database.rules.json` (public read of `tracking_sessions/<id>`) for the page to receive data.

---
## Update (third pass): Safe Journey, logs, stable links, Uber-style sharing
Spec/contract: `docs/superpowers/specs/2026-10-09-safe-journey-design.md`. Verified: backend 162 tests, tsc clean, Jest 96 suites / 429 tests. Migration `0009` applied to Supabase project `lyrbwupbakxyualuqqmv` and smoke-tested live.

### Done
- [x] Chat is informational only (distress banner: Start SOS / Start Safe Journey / Call 112); voice distress -> 5 s cancellable countdown -> `triggerSOS('VOICE')`; stricter keyword matcher + confirmation gate
- [x] Safe Journey: corridor / moving-away / stationary / GPS-lost / ETA-overdue monitor, auto re-route, 3-stage escalation, one start SMS + FCM push to circle, offline queue, persisted across restarts
- [x] Backend: journeys, behavior events (M18), tracking short links `/t/{code}`, `/ai/chat` Gemini proxy (key in backend env only), admin API + `system_logs` (M20), evidence access log (M17), incident timeline (M19), watchdog worker
- [x] Uber-style share-trip UI in the app and on the public web tracking page

### You must do
- [ ] Deploy backend to Lambda; set env: `PUBLIC_BASE_URL` (stable base for SMS links, ideally a custom domain), `GEMINI_API_KEY`, `GEMINI_MODEL`, `ADMIN_UIDS`, `APP_SESSION_SECRET`, `S3_BUCKET`, `AWS_REGION`, `SUPABASE_*`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `CORS_ORIGINS`, `DEBUG` off
- [ ] Create the watchdog Lambda + EventBridge `rate(1 minute)` per `deployment/watchdog-lambda.md` (same image, `app.workers.watchdog_lambda.handler`)
- [ ] Rotate the Gemini key if it was ever in a built app (it was `EXPO_PUBLIC_*` before)
- [ ] Run the `trusted_faces` lock-down SQL (still pending, see above)

### Still open
- [ ] `frontend/src/data/admin.ts` still calls the old Supabase edge functions; repoint to `/api/v1/admin/*` (backend is ready)
- [ ] Safe Journey destinations are mock (hardcoded Bengaluru); needs a real place search
- [ ] `FamilyLiveTrackingScreen` sender mode (`role="sender"`, `sharedWith`) is not wired from RootStack
- [ ] Legacy `admin_users` rows need `firebase_uid` populated (or use `ADMIN_UIDS`)
- [ ] Device tests: foreground-service voice, SMS, vibration, overlay, corridor tuning, map WebView, dark mode
- [ ] Mobbin connector was unavailable; UI was built from the standard share-trip pattern

---
## Deployed (2026-10-10, ap-south-1, account 943553143794)
- [x] ECR `aegis-backend:local-deploy-20261010001228` (build with `docker build --platform linux/amd64 --provenance=false --sbom=false -f Dockerfile.lambda`; Docker 29's default OCI index is rejected by Lambda). Added `backend/.dockerignore`
- [x] Lambda `aegis-backend` updated to that image; env added: APP_SESSION_SECRET, GEMINI_API_KEY, GEMINI_MODEL, PUBLIC_BASE_URL, CORS_ORIGINS; DEBUG=False (kept existing Supabase / Firebase / S3 / Sentry vars)
- [x] Lambda `aegis-journey-watchdog` (same image, CMD `app.workers.watchdog_lambda.handler`, 512 MB, 55 s) + EventBridge rule `aegis-journey-watchdog-every-minute` (rate(1 minute)); verified firing
- [x] Live smoke: /health 200, /track.html 200 with security headers, protected routes 401, /sentry-debug 404
- [ ] Set `ADMIN_UIDS` (your Firebase uid) on `aegis-backend` to use /admin/*
- [ ] Rotate the Gemini key (it previously shipped in app builds) then update the Lambda env + backend/.env
- [ ] Rebuild the app (new frontend/.env values are compiled in) before device testing
- Rollback: `aws lambda update-function-code --function-name aegis-backend --region ap-south-1 --image-uri 943553143794.dkr.ecr.ap-south-1.amazonaws.com/aegis-backend:2a93ecba815b722cb19b4c0949611698515a87cc`
