-- 0011: emergency contacts - groups, unique per-user priority, atomic reorder.
-- Run after 0010. Idempotent. Service-role only (the backend enforces ownership in Python).

-- ---------- contact groups (Family / Friends / Colleagues / Other) ----------
alter table public.emergency_contacts add column if not exists contact_group text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'emergency_contacts_group_chk') then
    alter table public.emergency_contacts
      add constraint emergency_contacts_group_chk
      check (contact_group is null or contact_group in ('FAMILY', 'FRIENDS', 'COLLEAGUES', 'OTHER'));
  end if;
end $$;

-- backfill from the relationship the app already stores
update public.emergency_contacts set contact_group = case
  when upper(coalesce(relationship, '')) in ('MOTHER','FATHER','BROTHER','SISTER','HUSBAND','WIFE','GUARDIAN','FAMILY','PARENT','SPOUSE') then 'FAMILY'
  when upper(coalesce(relationship, '')) in ('FRIEND','BEST_FRIEND','ROOMMATE') then 'FRIENDS'
  when upper(coalesce(relationship, '')) in ('COLLEAGUE','COWORKER','BOSS') then 'COLLEAGUES'
  else 'OTHER' end
where contact_group is null;

-- ---------- priority: renumber duplicates to 1..n per user, then enforce uniqueness ----------
with ranked as (
  select id, row_number() over (partition by user_id order by priority nulls last, created_at, id) as rn
  from public.emergency_contacts
)
update public.emergency_contacts c set priority = r.rn
from ranked r where c.id = r.id and c.priority is distinct from r.rn;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'emergency_contacts_user_priority_uniq') then
    alter table public.emergency_contacts
      add constraint emergency_contacts_user_priority_uniq unique (user_id, priority) deferrable initially immediate;
  end if;
end $$;

-- ---------- atomic reorder: one transaction, priorities become 1..n in the given order ----------
create or replace function public.reorder_emergency_contacts(p_user uuid, p_ids uuid[])
returns void language plpgsql security invoker as $$
begin
  if (select count(*) from public.emergency_contacts where user_id = p_user) <> coalesce(array_length(p_ids, 1), 0)
     or exists (select 1 from unnest(p_ids) i where not exists
                (select 1 from public.emergency_contacts c where c.id = i and c.user_id = p_user)) then
    raise exception 'ids must be exactly the user''s contacts';
  end if;
  set constraints public.emergency_contacts_user_priority_uniq deferred;
  update public.emergency_contacts c
     set priority = o.ord, updated_at = now()
    from unnest(p_ids) with ordinality as o(id, ord)
   where c.id = o.id and c.user_id = p_user;
end $$;
revoke all on function public.reorder_emergency_contacts(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.reorder_emergency_contacts(uuid, uuid[]) to service_role;
