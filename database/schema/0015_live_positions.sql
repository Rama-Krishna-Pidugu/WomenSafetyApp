-- 0015_live_positions.sql — latest live position per tracking session (Supabase relay for the track page / admin map).
-- Identity: app user id (text). Access is through the FastAPI backend with the service-role key;
-- RLS is enabled with NO policies. Idempotent; safe to re-run.

create table if not exists public.live_positions (
  session_id  text primary key,
  user_id     text not null,
  lat         double precision not null,
  lng         double precision not null,
  accuracy    double precision,
  speed       double precision,
  heading     double precision,
  battery     int,
  active      boolean not null default true,
  is_sos      boolean not null default false,
  user_name   text,
  updated_at  timestamptz not null default now()
);

alter table public.live_positions enable row level security;

create index if not exists live_positions_user_id_idx on public.live_positions (user_id);
