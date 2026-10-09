-- 0008_incidents_evidence.sql
-- Persistent incident store, incident timeline, GPS breadcrumbs and S3-backed evidence metadata.
-- Idempotent: safe to re-run. Replaces the old SQLite / in-memory incident storage of the backend.
--
-- Identity: the backend authenticates with Firebase, so these tables are keyed by the Firebase
-- UID (text) taken from the verified token. All access goes through the FastAPI backend using the
-- Supabase service-role key (which bypasses RLS). RLS is enabled with NO policies so anon /
-- authenticated PostgREST clients can read nothing.
--
-- NOTE: table names are deliberately new (safety_incidents, incident_evidence) because
-- public.sos_incidents (enum columns, uuid FK to users) and public.evidence (0002, Supabase
-- Storage + profiles FK) already exist in some projects with an incompatible shape.

create extension if not exists "pgcrypto";

-- ---------- safety_incidents ----------
create table if not exists public.safety_incidents (
  id                 text primary key,               -- client incident id or server uuid
  user_id            text not null,                  -- Firebase UID of the owner
  trigger_type       text not null default 'MANUAL_BUTTON',
  status             text not null default 'ACTIVE'
                       check (status in ('CREATED','ACTIVE','ESCALATED','CANCELLED','RESOLVED','CLOSED')),
  danger_score       integer not null default 0 check (danger_score between 0 and 100),
  latitude           double precision,
  longitude          double precision,
  destination_name   text,
  notes              text,
  started_at         timestamptz not null default now(),
  ended_at           timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists safety_incidents_user_idx
  on public.safety_incidents (user_id, created_at desc);

-- ---------- incident_timeline_events ----------
create table if not exists public.incident_timeline_events (
  id                uuid primary key default gen_random_uuid(),
  incident_id       text not null references public.safety_incidents (id) on delete cascade,
  user_id           text not null,
  client_event_id   text,                            -- client idempotency key
  event_type        text not null,
  source            text not null default 'SOS',
  severity          text not null default 'INFO',
  title             text,
  description       text,
  metadata          jsonb,
  client_timestamp  timestamptz,
  server_timestamp  timestamptz not null default now(),
  created_at        timestamptz not null default now()
);
create index if not exists incident_timeline_events_incident_idx
  on public.incident_timeline_events (incident_id, server_timestamp asc);
-- Idempotency is per user: the same client_event_id from two users never collides / leaks.
create unique index if not exists incident_timeline_events_user_client_event_uq
  on public.incident_timeline_events (user_id, client_event_id)
  where client_event_id is not null;

-- ---------- incident_locations ----------
create table if not exists public.incident_locations (
  id           uuid primary key default gen_random_uuid(),
  incident_id  text not null references public.safety_incidents (id) on delete cascade,
  user_id      text not null,
  latitude     double precision not null,
  longitude    double precision not null,
  accuracy     double precision,
  speed        double precision,
  heading      double precision,
  recorded_at  timestamptz not null default now(),
  created_at   timestamptz not null default now()
);
create index if not exists incident_locations_incident_idx
  on public.incident_locations (incident_id, recorded_at asc);

-- ---------- incident_evidence (S3 object metadata) ----------
create table if not exists public.incident_evidence (
  id            uuid primary key default gen_random_uuid(),
  user_id       text not null,
  incident_id   text not null references public.safety_incidents (id) on delete cascade,
  kind          text not null check (kind in ('audio','video','photo')),
  s3_bucket     text not null,
  object_key    text not null,
  content_type  text not null,
  file_name     text,
  size_bytes    bigint not null check (size_bytes > 0),
  sha256        text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  duration_sec  double precision,
  status        text not null default 'pending' check (status in ('pending','uploaded','failed')),
  fail_reason   text,
  created_at    timestamptz not null default now(),
  uploaded_at   timestamptz
);
create unique index if not exists incident_evidence_object_uq
  on public.incident_evidence (s3_bucket, object_key);
create index if not exists incident_evidence_user_incident_idx
  on public.incident_evidence (user_id, incident_id, created_at desc);

-- ---------- RLS: enabled, no policies (service-role only) ----------
alter table public.safety_incidents         enable row level security;
alter table public.incident_timeline_events enable row level security;
alter table public.incident_locations       enable row level security;
alter table public.incident_evidence        enable row level security;

revoke all on public.safety_incidents, public.incident_timeline_events,
              public.incident_locations, public.incident_evidence from anon, authenticated;
