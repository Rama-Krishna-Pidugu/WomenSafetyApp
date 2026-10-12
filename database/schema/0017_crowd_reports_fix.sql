-- 0017_crowd_reports_fix.sql
-- Reconciles public.crowd_reports with what the FastAPI code actually reads/writes
-- (backend/app/repositories/incident_report_repository.py). NOT applied automatically: review, then run
-- in the Supabase SQL editor. Idempotent and safe to re-run on any of the three historical shapes:
--   * 0005_crowd_reports.sql      : lat/lng NOT NULL, enum report_type/report_status (lowercase), FK -> profiles
--   * backend/database/crowd_reports_migration.sql : latitude/longitude, varchar uppercase, FK -> users
--   * backend/database/schema.sql : latitude/longitude, photo_url, enum report_status_enum, no address/media
--
-- Target shape (what the code writes):
--   user_id uuid -> public.users(id); report_type text (UPPERCASE: HARASSMENT, THEFT, ASSAULT, STALKING,
--   SUSPICIOUS_PERSON, UNSAFE_LOCATION); latitude/longitude double precision; address text; media jsonb
--   [{url,type:'PHOTO'|'VIDEO'}]; status text PENDING | APPROVED | REJECTED (legacy REVIEWED/RESOLVED = approved).
--   lat/lng stay available as GENERATED columns (risk_zone_service / threat_service read lat,lng).
--
-- NOTE: backend/app/services/risk_zone_service.py compares status to lowercase 'reviewed'/'resolved';
-- statuses are uppercase here (as the API has always written them) - that service needs
-- `.upper()` / the APPROVED value to get its "reviewed" boost.

create extension if not exists "pgcrypto";

create table if not exists public.crowd_reports (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null,
  report_type text not null,
  description text,
  latitude    double precision not null,
  longitude   double precision not null,
  address     text,
  media       jsonb not null default '[]'::jsonb,
  status      text not null default 'PENDING',
  created_at  timestamptz not null default now()
);

-- Columns the code writes that an older shape may lack.
alter table public.crowd_reports add column if not exists latitude   double precision;
alter table public.crowd_reports add column if not exists longitude  double precision;
alter table public.crowd_reports add column if not exists address    text;
alter table public.crowd_reports add column if not exists media      jsonb not null default '[]'::jsonb;
alter table public.crowd_reports add column if not exists description text;
-- Moderation audit (admin approve/reject).
alter table public.crowd_reports add column if not exists reviewed_by     text;
alter table public.crowd_reports add column if not exists reviewed_at     timestamptz;
alter table public.crowd_reports add column if not exists review_reason   text;

do $$
declare
  lat_kind text;
begin
  -- 0005 shape: plain lat/lng columns -> copy into latitude/longitude, then replace with generated aliases.
  select a.attgenerated::text into lat_kind
    from pg_attribute a
   where a.attrelid = 'public.crowd_reports'::regclass and a.attname = 'lat' and not a.attisdropped;
  if found and lat_kind <> 's' then
    update public.crowd_reports set latitude = coalesce(latitude, lat), longitude = coalesce(longitude, lng)
     where latitude is null or longitude is null;
    alter table public.crowd_reports drop column lat;   -- also drops crowd_reports_location_idx (lat,lng)
    alter table public.crowd_reports drop column lng;
  end if;

  -- Legacy rows without coordinates cannot be shown or mapped: remove before making them NOT NULL.
  delete from public.crowd_reports where latitude is null or longitude is null;
  alter table public.crowd_reports alter column latitude  set not null;
  alter table public.crowd_reports alter column longitude set not null;

  if not exists (select 1 from pg_attribute where attrelid = 'public.crowd_reports'::regclass
                  and attname = 'lat' and not attisdropped) then
    alter table public.crowd_reports add column lat double precision generated always as (latitude)  stored;
    alter table public.crowd_reports add column lng double precision generated always as (longitude) stored;
  end if;

  -- Enum columns (0005 / schema.sql) -> uppercase text, so the API's string values always insert.
  if (select data_type from information_schema.columns
       where table_schema = 'public' and table_name = 'crowd_reports' and column_name = 'report_type') = 'USER-DEFINED' then
    alter table public.crowd_reports alter column report_type type text using upper(report_type::text);
  end if;
  if (select data_type from information_schema.columns
       where table_schema = 'public' and table_name = 'crowd_reports' and column_name = 'status') = 'USER-DEFINED' then
    alter table public.crowd_reports alter column status drop default;
    alter table public.crowd_reports alter column status type text using upper(status::text);
  end if;
  update public.crowd_reports set report_type = upper(report_type), status = upper(status);
end $$;

alter table public.crowd_reports alter column status set default 'PENDING';
alter table public.crowd_reports alter column status set not null;
alter table public.crowd_reports alter column report_type set not null;

-- FK: the backend stores users.id (not profiles.id). NOT VALID so pre-existing orphans do not block the fix.
alter table public.crowd_reports drop constraint if exists crowd_reports_user_id_fkey;
alter table public.crowd_reports
  add constraint crowd_reports_user_id_fkey foreign key (user_id) references public.users (id)
  on delete cascade not valid;

alter table public.crowd_reports drop constraint if exists crowd_reports_report_type_check;
alter table public.crowd_reports
  add constraint crowd_reports_report_type_check check (
    report_type in ('HARASSMENT','THEFT','ASSAULT','STALKING','SUSPICIOUS_PERSON','UNSAFE_LOCATION'));

alter table public.crowd_reports drop constraint if exists crowd_reports_status_check;
alter table public.crowd_reports
  add constraint crowd_reports_status_check check (
    status in ('PENDING','APPROVED','REJECTED','REVIEWED','RESOLVED'));

create index if not exists crowd_reports_latlng_idx     on public.crowd_reports (latitude, longitude);
create index if not exists crowd_reports_geo_time_idx   on public.crowd_reports (lat, lng, created_at);
create index if not exists crowd_reports_created_at_idx on public.crowd_reports (created_at desc);
create index if not exists crowd_reports_status_idx     on public.crowd_reports (status, created_at desc);
create index if not exists crowd_reports_user_idx       on public.crowd_reports (user_id, created_at desc);

-- Access is through the FastAPI backend (service_role). Remove the auth.uid()-based policies that
-- referenced profiles; with RLS on and no policies, only the service role can read/write.
alter table public.crowd_reports enable row level security;
drop policy if exists crowd_reports_read on public.crowd_reports;
drop policy if exists crowd_reports_owner_insert on public.crowd_reports;

-- Storage: the bucket stays public (feed images), but object paths are now random
-- (<random>/<uuid>.<ext>) instead of <users.id>/..., so URLs no longer reveal the reporter.
insert into storage.buckets (id, name, public) values ('crowd-report-media', 'crowd-report-media', true)
on conflict (id) do nothing;
-- The old write policy required the first path segment to equal auth.uid(); uploads go through the
-- service role, so drop it rather than leave a policy that cannot match the new path layout.
drop policy if exists crowd_report_media_write on storage.objects;
