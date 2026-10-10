-- 0013_risk.sql
-- Module #11 - Risk Zone Prediction. Idempotent; apply after 0005, 0008 and 0009.
-- The risk service reads existing tables only (safety_incidents, crowd_reports, behavior_events) and
-- computes aggregates in the API; this migration only adds the spatial/time indexes it filters on.

create index if not exists safety_incidents_geo_time_idx
  on public.safety_incidents (latitude, longitude, started_at);

create index if not exists behavior_events_high_idx
  on public.behavior_events (occurred_at desc) where severity = 'HIGH';

do $$ begin
  if to_regclass('public.crowd_reports') is not null then
    create index if not exists crowd_reports_geo_time_idx
      on public.crowd_reports (lat, lng, created_at);
  end if;
end $$;
