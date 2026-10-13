-- 0018_simulated_risk_zones.sql
-- Module 11: Risk Zone Prediction - Dedicated Synthetic Benchmark Layer (Option A).
-- Stores aggregated regional simulated risk zones derived from synthetic benchmark datasets.
-- Completely isolated from verified incidents, crowd reports, and user safety logs.

create table if not exists public.simulated_risk_zones (
  id                        text primary key,
  region_name               text not null,
  is_simulated              boolean not null default true check (is_simulated = true),
  source                    text not null default 'Women Safety Project (Simulated Benchmark)',
  boundary_type             text not null default 'APPROXIMATE_BOUNDING_BOX',
  is_approximate_boundary   boolean not null default true check (is_approximate_boundary = true),
  disclaimer                text not null default 'SIMULATION DATA — NOT VERIFIED CRIME STATISTICS',
  boundary_limitation_note  text not null default 'Approximate regional representation for demonstration only; not official municipal boundaries.',
  center_lat                double precision not null,
  center_lng                double precision not null,
  bounds                    jsonb not null default '{}'::jsonb,
  total_incidents           integer not null default 0,
  avg_severity              double precision not null default 0.0,
  dominant_crime_type       text,
  crime_breakdown           jsonb not null default '{}'::jsonb,
  source_breakdown          jsonb not null default '{}'::jsonb,
  mean_population_density   double precision,
  mean_socio_econ_index     double precision,
  risk_score                double precision not null default 0.0,
  risk_level                text not null default 'LOW' check (risk_level in ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now()
);

-- Fast lookup by geographic coordinates and region name
create index if not exists simulated_risk_zones_center_idx on public.simulated_risk_zones (center_lat, center_lng);
create index if not exists simulated_risk_zones_region_idx on public.simulated_risk_zones (region_name);

-- Restrict write access: service role only
alter table public.simulated_risk_zones enable row level security;
revoke all on public.simulated_risk_zones from anon, authenticated;
grant select on public.simulated_risk_zones to anon, authenticated;
