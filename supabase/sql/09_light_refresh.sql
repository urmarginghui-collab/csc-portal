-- =========================================================
-- 09: lighter refresh — only recompute contacts that changed, or whose status can change now.
-- Full recompute only at night. Never two refreshes at the same time.
-- =========================================================

-- when each lead's time-based status can next change (Hot cools down / follow-up becomes due)
create table if not exists public.lead_recalc (id bigint primary key, recalc_after timestamptz);
create index if not exists lead_recalc_at_idx on public.lead_recalc(recalc_after);
alter table public.lead_recalc enable row level security;
grant all on public.lead_recalc to service_role;
create index if not exists contacts_synced_idx on public.contacts(synced_at);

drop function if exists public.refresh_portal();
drop function if exists public.track_temperature_changes();
create or replace function public.refresh_portal(p_full boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  today date := (now() at time zone 'Asia/Kuala_Lumpur')::date;
  day_start timestamptz := (today::timestamp) at time zone 'Asia/Kuala_Lumpur';
  last_ts timestamptz;
  ids bigint[];
  n int := 0;
  hot_bdays int := coalesce((public.cfg('hot_window_bdays'))::int, 3);
begin
  -- never run two at once
  if not pg_try_advisory_xact_lock(424242) then return jsonb_build_object('skipped', true); end if;

  select (v#>>'{}')::timestamptz into last_ts from public.portal_meta where k = 'refreshed_at';
  if last_ts is null or (last_ts at time zone 'Asia/Kuala_Lumpur')::date < today then p_full := true; end if;

  if p_full then
    delete from public.lead_state;
    insert into public.lead_state select * from public.v_leads;
    get diagnostics n = row_count;
    delete from public.lead_recalc;
    insert into public.lead_recalc (id, recalc_after)
    select id, least(next_due_at,
                     case when temperature = 'HOT' then public.add_bminutes(last_genuine_reply_at, hot_bdays * public.bday_minutes()) end)
      from public.lead_state;
  else
    ids := array(
      select id from public.contacts where synced_at > last_ts - interval '1 minute'
      union
      select id from public.lead_recalc where recalc_after <= now()
      union
      select c.id from public.contacts c left join public.lead_state s on s.id = c.id where s.id is null
    );
    if coalesce(array_length(ids,1),0) > 0 then
      delete from public.lead_state where id = any(ids);
      insert into public.lead_state select * from public.v_leads where id = any(ids);
      get diagnostics n = row_count;
      insert into public.lead_recalc (id, recalc_after)
      select id, least(next_due_at,
                       case when temperature = 'HOT' then public.add_bminutes(last_genuine_reply_at, hot_bdays * public.bday_minutes()) end)
        from public.lead_state where id = any(ids)
      on conflict (id) do update set recalc_after = excluded.recalc_after;
    end if;
  end if;

  -- today's task list (only rows that changed, or everything on a full run)
  insert into public.followup_tasks (day, contact_id, csc_id, status_when_added, temperature, lead_type)
  select today, id, assignee_id, followup_status, temperature, lead_type
    from public.lead_state
   where in_queue and assignee_id is not null
     and followup_status in ('CUSTOMER_WAITING','FOLLOW_UP_REQUIRED','OVERDUE')
     and (p_full or id = any(ids))
  on conflict (day, contact_id) do nothing;

  update public.followup_tasks t set (done_at, done_by) = (
    select m.ts, m.credited_user_id from public.messages m
     where m.contact_id = t.contact_id and m.kind = 'HUMAN' and m.ts >= t.added_at - interval '1 minute'
     order by m.ts asc limit 1)
  where t.day = today and t.done_at is null
    and (p_full or t.contact_id = any(ids))
    and exists (select 1 from public.messages m
                 where m.contact_id = t.contact_id and m.kind = 'HUMAN' and m.ts >= t.added_at - interval '1 minute');

  -- per-CSC numbers for today (plain counting, cheap)
  delete from public.daily_csc_stats where day = today;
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
      'tasks',      coalesce(max(t.n),0),
      'tasks_done', coalesce(max(t.d),0),
      'followed_up_today', coalesce(max(f.n),0)
    )
  from public.lead_state s
  left join (select csc_id, count(*) n, count(done_at) d from public.followup_tasks where day = today group by csc_id) t on t.csc_id = s.assignee_id
  left join (select credited_user_id, count(distinct contact_id) n from public.messages where kind='HUMAN' and ts >= day_start group by credited_user_id) f on f.credited_user_id = s.assignee_id
  where s.assignee_id is not null
  group by s.assignee_id;

  insert into public.portal_meta (k, v) values ('refreshed_at', to_jsonb(now()))
  on conflict (k) do update set v = excluded.v;
  return jsonb_build_object('full', p_full, 'recomputed', n);
end $$;

create or replace function public.track_temperature_changes(p_full boolean default false)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  perform set_config('statement_timeout', '240s', true);
  perform public.refresh_portal(p_full);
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
grant execute on function public.refresh_portal(boolean), public.track_temperature_changes(boolean) to service_role;
