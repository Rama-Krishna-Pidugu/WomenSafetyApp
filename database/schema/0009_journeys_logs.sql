-- 0009_journeys_logs.sql
-- Safe Journey, behaviour monitoring (module 18), evidence access audit (module 17), system logs
-- (module 20) and stable tracking short links. Idempotent: safe to re-run.
--
-- Identity: Firebase UID (text), like safety_incidents. All access goes through the FastAPI backend
-- with the Supabase service-role key (bypasses RLS). RLS is enabled with NO policies and all
-- privileges are revoked from anon/authenticated.

create extension if not exists "pgcrypto";

-- ---------- journeys ----------
create table if not exists public.journeys (
  id                   text primary key,                 -- client uuid or server uuid
  user_id              text not null,
  status               text not null default 'ACTIVE'
                         check (status in ('ACTIVE','ARRIVED','CANCELLED','SOS','EXPIRED')),
  origin_lat           double precision,
  origin_lng           double precision,
  dest_name            text,
  dest_lat             double precision not null,
  dest_lng             double precision not null,
  route                jsonb not null default '[]'::jsonb,   -- [[lat,lng],...]
  planned_eta_at       timestamptz,
  started_at           timestamptz not null default now(),
  ended_at             timestamptz,
  last_ping_at         timestamptz,
  last_lat             double precision,
  last_lng             double precision,
  last_accuracy        double precision,
  last_battery         double precision,
  thresholds           jsonb not null default '{}'::jsonb,
  tracking_code        text,
  incident_id          text,
  notify_contact_ids   jsonb not null default '[]'::jsonb,
  watchdog_stage       integer not null default 0,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists journeys_user_idx        on public.journeys (user_id, created_at desc);
create index if not exists journeys_status_ping_idx on public.journeys (status, last_ping_at);

-- ---------- journey_events ----------
create table if not exists public.journey_events (
  id               uuid primary key default gen_random_uuid(),
  journey_id       text not null references public.journeys (id) on delete cascade,
  user_id          text not null,
  client_event_id  text,
  event_type       text not null,
  severity         text not null default 'INFO',
  data             jsonb,
  occurred_at      timestamptz not null default now(),
  created_at       timestamptz not null default now()
);
create index if not exists journey_events_journey_idx on public.journey_events (journey_id, occurred_at);
create unique index if not exists journey_events_user_client_event_uq
  on public.journey_events (user_id, client_event_id) where client_event_id is not null;

-- ---------- behavior_events (module 18) ----------
create table if not exists public.behavior_events (
  id               uuid primary key default gen_random_uuid(),
  user_id          text not null,
  journey_id       text,
  incident_id      text,
  signal           text not null,
  score            numeric,
  severity         text not null default 'INFO',
  data             jsonb,
  client_event_id  text,
  occurred_at      timestamptz not null default now(),
  created_at       timestamptz not null default now()
);
create index if not exists behavior_events_user_idx     on public.behavior_events (user_id, occurred_at desc);
create index if not exists behavior_events_journey_idx  on public.behavior_events (journey_id) where journey_id is not null;
create index if not exists behavior_events_incident_idx on public.behavior_events (incident_id) where incident_id is not null;
create unique index if not exists behavior_events_user_client_event_uq
  on public.behavior_events (user_id, client_event_id) where client_event_id is not null;

-- ---------- incident_evidence_access_log (module 17) ----------
create table if not exists public.incident_evidence_access_log (
  id           uuid primary key default gen_random_uuid(),
  evidence_id  uuid,                                  -- null for list
  user_id      text not null,
  incident_id  text,
  action       text not null
                 check (action in ('presign','complete','fail','list','view','download_url')),
  ip           text,
  user_agent   text,
  created_at   timestamptz not null default now()
);
create index if not exists incident_evidence_access_log_evidence_idx
  on public.incident_evidence_access_log (evidence_id, created_at desc);
create index if not exists incident_evidence_access_log_user_idx
  on public.incident_evidence_access_log (user_id, created_at desc);

-- ---------- system_logs (module 20) ----------
create table if not exists public.system_logs (
  id          uuid primary key default gen_random_uuid(),
  module      smallint not null default 0,            -- module number (9 ai, 17 evidence, 18 behavior, 20 admin ...)
  level       text not null default 'INFO',
  event       text not null,
  user_id     text,
  actor       text,                                    -- admin uid for admin actions
  data        jsonb,
  ip          text,
  created_at  timestamptz not null default now()
);
create index if not exists system_logs_module_created_idx on public.system_logs (module, created_at desc);
create index if not exists system_logs_created_idx        on public.system_logs (created_at desc);
create index if not exists system_logs_event_idx          on public.system_logs (event, created_at desc);

-- ---------- tracking_links (stable short links) ----------
create table if not exists public.tracking_links (
  code         text primary key,
  user_id      text not null,
  session_id   text not null,
  journey_id   text,
  incident_id  text,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null
);
create index if not exists tracking_links_user_session_idx on public.tracking_links (user_id, session_id);
create index if not exists tracking_links_expires_idx      on public.tracking_links (expires_at);

-- ---------- admin_users: optional Firebase UID mapping for the FastAPI admin guard ----------
-- (admin_users comes from the legacy schema; skipped silently when absent.)
do $$ begin
  if to_regclass('public.admin_users') is not null then
    alter table public.admin_users add column if not exists firebase_uid text;
  end if;
end $$;

-- ---------- RLS: enabled, no policies (service-role only) ----------
alter table public.journeys                     enable row level security;
alter table public.journey_events               enable row level security;
alter table public.behavior_events              enable row level security;
alter table public.incident_evidence_access_log enable row level security;
alter table public.system_logs                  enable row level security;
alter table public.tracking_links               enable row level security;

revoke all on public.journeys, public.journey_events, public.behavior_events,
              public.incident_evidence_access_log, public.system_logs,
              public.tracking_links from anon, authenticated;
