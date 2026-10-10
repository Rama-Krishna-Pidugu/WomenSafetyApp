-- 0010: privacy hardening + per-user activity log.
-- Run after 0009. Service-role only: RLS on, no policies, anon/authenticated revoked.

-- ---------- per-user activity log: fast "my logs" lookups ----------
create index if not exists system_logs_user_created_idx on public.system_logs (user_id, created_at desc);

-- ---------- time-boxed, photo-only admin access ----------
-- A row is created by the system (AI escalation), never by an admin. While expires_at is in the
-- future and revoked_at is null, an admin may view PHOTOS of that one incident, and nothing else.
create table if not exists public.admin_access_grants (
  id          uuid primary key default gen_random_uuid(),
  incident_id text        not null,
  user_id     text        not null,            -- data subject (firebase uid)
  scope       text        not null default 'photos' check (scope = 'photos'),
  reason      text        not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  revoked_by  text
);
create index if not exists admin_access_grants_incident_idx on public.admin_access_grants (incident_id, expires_at desc);
create index if not exists admin_access_grants_user_idx     on public.admin_access_grants (user_id, created_at desc);

alter table public.admin_access_grants enable row level security;
revoke all on public.admin_access_grants from anon, authenticated;

-- ---------- face data: embeddings only, never readable by clients ----------
-- (Previously a development policy exposed embeddings to anonymous users.)
do $$ begin
  if to_regclass('public.trusted_faces') is not null then
    execute 'alter table public.trusted_faces enable row level security';
    execute 'drop policy if exists "Allow everything for development" on public.trusted_faces';
    execute 'revoke all on public.trusted_faces from anon, authenticated';
  end if;
end $$;
