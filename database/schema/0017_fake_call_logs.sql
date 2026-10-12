-- 0017_fake_call_logs.sql
-- Module 8: Fake Call Generator activity logs.
-- Stores simulated call lifecycle events for user activity history, debugging, and analytics.
-- All access goes through the FastAPI backend using service-role authentication.

create table if not exists public.fake_call_logs (
  id              uuid primary key default gen_random_uuid(),
  user_id         text not null,
  session_id      text not null,
  event_type      text not null,
  caller_name     text not null,
  delay_seconds   integer,
  status          text not null default 'success' check (status in ('success', 'failure')),
  error_details   text,
  metadata        jsonb not null default '{}'::jsonb,
  occurred_at     timestamptz not null default now(),
  created_at      timestamptz not null default now()
);

-- Fast lookup for user activity history (ordered newest first)
create index if not exists fake_call_logs_user_occurred_idx on public.fake_call_logs (user_id, occurred_at desc);

-- Fast lookup for correlating events within a single fake call session
create index if not exists fake_call_logs_session_idx on public.fake_call_logs (session_id);

-- Restrict direct client access: service-role only
alter table public.fake_call_logs enable row level security;
revoke all on public.fake_call_logs from anon, authenticated;
