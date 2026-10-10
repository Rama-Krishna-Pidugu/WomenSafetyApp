-- 0012_geofences.sql — user-defined geofences (module 4, Live GPS Tracking). Idempotent; safe to re-run.
-- Identity: Firebase UID (text), like safety_incidents. Access is through the FastAPI backend with the
-- Supabase service-role key; RLS is enabled with NO policies and anon/authenticated are revoked.

create table if not exists public.geofences (
  id             uuid primary key default gen_random_uuid(),
  user_id        text not null,
  name           text not null check (char_length(name) between 1 and 100),
  center_lat     double precision not null check (center_lat between -90 and 90),
  center_lng     double precision not null check (center_lng between -180 and 180),
  radius_meters  double precision not null check (radius_meters between 20 and 50000),
  notify_enter   boolean not null default true,
  notify_exit    boolean not null default true,
  notify_circle  boolean not null default false,   -- also alert the Safety Circle on EXIT
  active         boolean not null default true,
  last_inside    boolean,                           -- last evaluated state (null = never evaluated)
  last_evaluated_at timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index if not exists geofences_user_idx on public.geofences (user_id, active);

alter table public.geofences enable row level security;
revoke all on public.geofences from anon, authenticated;
