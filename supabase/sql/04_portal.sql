-- =========================================================
-- CSC Follow-up Portal — 04 fast tables for the portal + daily task list
-- =========================================================

-- snapshot of v_leads, refreshed after every sync (fast reads for the portal)
create table if not exists public.lead_state as select * from public.v_leads where false;
alter table public.lead_state add primary key (id);
create index if not exists lead_state_assignee_idx on public.lead_state(assignee_id);
create index if not exists lead_state_prio_idx on public.lead_state(priority, next_due_at);
alter table public.lead_state enable row level security;
drop policy if exists p_lead_state_read on public.lead_state;
create policy p_lead_state_read on public.lead_state for select to authenticated
  using (public.is_manager() or assignee_id = public.my_rio_id());
grant select on public.lead_state to authenticated;

-- today's follow-up task list: fixed denominator for completion rate
-- a lead enters the list the first time (that day) it is Customer Waiting / Follow Up Required / Overdue.
-- it stays credited to the CSC who owned it at that moment, even if reassigned later.
create table if not exists public.followup_tasks (
  day        date not null,
  contact_id bigint not null,
  csc_id     bigint not null,
  added_at   timestamptz not null default now(),
  status_when_added text,
  temperature text,
  lead_type   text,
  done_at    timestamptz,
  done_by    bigint,
  primary key (day, contact_id)
);
create index if not exists followup_tasks_csc_idx on public.followup_tasks(day, csc_id);
alter table public.followup_tasks enable row level security;
drop policy if exists p_tasks_read on public.followup_tasks;
create policy p_tasks_read on public.followup_tasks for select to authenticated
  using (public.is_manager() or csc_id = public.my_rio_id());
grant select on public.followup_tasks to authenticated;

create table if not exists public.portal_meta (k text primary key, v jsonb);
alter table public.portal_meta enable row level security;
drop policy if exists p_meta_read on public.portal_meta;
create policy p_meta_read on public.portal_meta for select to authenticated using (true);
grant select on public.portal_meta to authenticated;

create or replace function public.refresh_portal()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  today date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
  day_start timestamptz := (today::timestamp) at time zone 'Asia/Kuala_Lumpur';
  n int;
begin
  delete from public.lead_state;
  insert into public.lead_state select * from public.v_leads;
  get diagnostics n = row_count;

  -- add newly-due leads to today's task list
  insert into public.followup_tasks (day, contact_id, csc_id, status_when_added, temperature, lead_type)
  select today, id, assignee_id, followup_status, temperature, lead_type
    from public.lead_state
   where in_queue and assignee_id is not null
     and followup_status in ('CUSTOMER_WAITING','FOLLOW_UP_REQUIRED','OVERDUE')
  on conflict (day, contact_id) do nothing;

  -- mark done: any human follow-up after the task appeared
  update public.followup_tasks t set (done_at, done_by) = (
    select m.ts, m.credited_user_id from public.messages m
     where m.contact_id = t.contact_id and m.kind = 'HUMAN' and m.ts >= t.added_at - interval '1 minute'
     order by m.ts asc limit 1)
  where t.day = today and t.done_at is null
    and exists (select 1 from public.messages m
                 where m.contact_id = t.contact_id and m.kind = 'HUMAN' and m.ts >= t.added_at - interval '1 minute');

  -- daily per-CSC stats (overwritten all day, frozen after midnight)
  insert into public.daily_csc_stats (day, csc_id, stats)
  select today, s.assignee_id, jsonb_build_object(
      'assigned',   count(*) filter (where s.in_queue),
      'hot_new',    count(*) filter (where s.in_queue and s.temperature='HOT'  and s.lead_type='NEW'),
      'hot_ex',     count(*) filter (where s.in_queue and s.temperature='HOT'  and s.lead_type='EX'),
      'warm_new',   count(*) filter (where s.in_queue and s.temperature='WARM' and s.lead_type='NEW'),
      'warm_ex',    count(*) filter (where s.in_queue and s.temperature='WARM' and s.lead_type='EX'),
      'cold',       count(*) filter (where s.in_queue and s.temperature='COLD'),
      'waiting',    count(*) filter (where s.in_queue and s.customer_waiting),
      'overdue',    count(*) filter (where s.in_queue and s.followup_status='OVERDUE'),
      'required',   count(*) filter (where s.in_queue and s.followup_status in ('FOLLOW_UP_REQUIRED','OVERDUE','CUSTOMER_WAITING')),
      'neglected_14d', count(*) filter (where s.in_queue and s.temperature <> 'COLD' and coalesce(s.last_human_followup_at, s.created_at) < now() - interval '14 days'),
      'tasks',      (select count(*) from public.followup_tasks t where t.day = today and t.csc_id = s.assignee_id),
      'tasks_done', (select count(*) from public.followup_tasks t where t.day = today and t.csc_id = s.assignee_id and t.done_at is not null),
      'followed_up_today', (select count(distinct m.contact_id) from public.messages m where m.kind='HUMAN' and m.credited_user_id = s.assignee_id and m.ts >= day_start)
    )
  from public.lead_state s
  where s.assignee_id is not null
  group by s.assignee_id
  on conflict (day, csc_id) do update set stats = excluded.stats;

  insert into public.portal_meta (k, v) values ('refreshed_at', to_jsonb(now()))
  on conflict (k) do update set v = excluded.v;
  return jsonb_build_object('leads', n);
end $$;

-- temperature tracking now reads the fast table
create or replace function public.track_temperature_changes()
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  perform public.refresh_portal();
  insert into public.lead_events(contact_id, event, old_value, new_value)
  select c.id, 'TEMPERATURE', c.last_temperature, s.temperature
    from public.contacts c join public.lead_state s on s.id = c.id
   where c.last_temperature is not null and c.last_temperature is distinct from s.temperature;
  update public.contacts c set last_temperature = s.temperature, last_lead_type = s.lead_type
    from public.lead_state s
   where s.id = c.id and (c.last_temperature is distinct from s.temperature or c.last_lead_type is distinct from s.lead_type);
  get diagnostics n = row_count;
  return n;
end $$;

-- average reply time (minutes) per CSC over the last N days:
-- from the first customer message of a "waiting" stretch to the next human reply
create or replace function public.csc_response_times(days int default 7)
returns table (csc_id bigint, avg_minutes numeric, replies bigint)
language sql stable security invoker set search_path = public as $$
  with m as (
    select contact_id, ts, kind, credited_user_id,
           lag(kind) over (partition by contact_id order by ts) as prev_kind
      from public.messages
     where kind in ('CUSTOMER','HUMAN') and ts >= now() - make_interval(days => days + 7)
  ), starts as (
    select contact_id, ts from m where kind = 'CUSTOMER' and (prev_kind is distinct from 'CUSTOMER')
       and ts >= now() - make_interval(days => days)
  ), pairs as (
    select s.contact_id, s.ts as asked, r.ts as answered, r.credited_user_id
      from starts s
      join lateral (select ts, credited_user_id from m where m.contact_id = s.contact_id and m.kind = 'HUMAN' and m.ts > s.ts order by m.ts limit 1) r on true
  )
  select credited_user_id, round(avg(extract(epoch from (answered - asked))/60)::numeric, 0), count(*)
    from pairs where credited_user_id is not null group by credited_user_id
$$;
grant execute on function public.csc_response_times(int) to authenticated;

grant all on public.lead_state, public.followup_tasks, public.portal_meta to service_role;
grant execute on function public.refresh_portal() to service_role;
select public.refresh_portal();
