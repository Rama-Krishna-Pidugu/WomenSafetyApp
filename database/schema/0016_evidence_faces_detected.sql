-- Evidence Recordings screen: face count tag + 'intruder_face' kind. Idempotent; NOT applied automatically.

alter table public.incident_evidence add column if not exists faces_detected integer;

-- Allow the new 'intruder_face' kind (photo of someone whose face failed to stop an SOS).
do $$
declare c text;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.incident_evidence'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%kind%' and pg_get_constraintdef(oid) ilike '%audio%'
  loop
    execute format('alter table public.incident_evidence drop constraint %I', c);
  end loop;
  alter table public.incident_evidence
    add constraint incident_evidence_kind_check
    check (kind in ('audio','video','photo','intruder_face'));
end $$;

-- Recordings list: caller's uploaded items, newest first.
create index if not exists incident_evidence_user_status_created_idx
  on public.incident_evidence (user_id, status, created_at desc);
