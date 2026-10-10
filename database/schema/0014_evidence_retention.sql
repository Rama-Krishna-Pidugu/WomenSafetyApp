-- 0014_evidence_retention.sql
-- Modules 6 / 7 / 17: per-incident hash chain (tamper-EVIDENCE), user retention setting, wider
-- access-log actions. Idempotent: safe to re-run. Apply after 0008, 0009 and 0010.

-- ---------- hash chain columns ----------
alter table public.incident_evidence add column if not exists chain_seq  integer;
alter table public.incident_evidence add column if not exists prev_hash  text;
alter table public.incident_evidence add column if not exists chain_hash text;

-- One chain position per incident: concurrent completes cannot fork the chain.
create unique index if not exists incident_evidence_chain_seq_uq
  on public.incident_evidence (user_id, incident_id, chain_seq)
  where chain_seq is not null;

-- ---------- retention setting (days kept after the incident is closed) ----------
create table if not exists public.evidence_settings (
  user_id         text primary key,
  retention_days  integer not null default 365 check (retention_days between 30 and 730),
  updated_at      timestamptz not null default now()
);
alter table public.evidence_settings enable row level security;
revoke all on public.evidence_settings from anon, authenticated;

-- ---------- access log: allow delete / access_log / chain / purge actions ----------
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.incident_evidence_access_log'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%action%'
  loop
    execute format('alter table public.incident_evidence_access_log drop constraint %I', c);
  end loop;
  alter table public.incident_evidence_access_log
    add constraint incident_evidence_access_log_action_check
    check (action in ('presign','complete','fail','list','view','download_url',
                      'delete','access_log','chain','purge'));
end $$;

-- Retention sweep looks up closed incidents by end time.
create index if not exists safety_incidents_closed_idx
  on public.safety_incidents (ended_at)
  where ended_at is not null;
