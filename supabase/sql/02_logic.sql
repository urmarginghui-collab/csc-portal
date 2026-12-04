-- =========================================================
-- CSC Follow-up Portal — 02 business time, classification, views
-- =========================================================

alter table public.contacts add column if not exists last_temperature text;
alter table public.contacts add column if not exists last_lead_type text;
insert into public.settings (key, value, note) values
 ('cold_queue_max_age_days', 'null', 'Only Cold leads created within N days appear in follow-up queue (null = all)'),
 ('followup_gap_hours', '4', 'Human messages less than N hours apart (with no customer reply between) count as ONE follow-up')
on conflict (key) do nothing;

-- add N business minutes to a timestamp (Mon-Sat 11:00-19:00 MYT by default)
create or replace function public.add_bminutes(t timestamptz, mins int)
returns timestamptz language plpgsql stable as $$
declare
  bh jsonb := public.cfg('business_hours');
  tz text := coalesce(bh->>'tz','Asia/Kuala_Lumpur');
  days int[] := array(select jsonb_array_elements_text(bh->'days')::int);
  st time := (bh->>'start')::time;
  en time := (bh->>'end')::time;
  loc timestamp;
  d date; op timestamp; cl timestamp; avail numeric; m numeric := mins; guard int := 0;
begin
  if t is null then return null; end if;
  loc := t at time zone tz;
  loop
    guard := guard + 1; exit when guard > 4000;
    d := loc::date;
    if extract(isodow from d)::int = any(days) then
      op := d + st; cl := d + en;
      if loc < op then loc := op; end if;
      if loc < cl then
        avail := extract(epoch from (cl - loc)) / 60;
        if m <= avail then return (loc + make_interval(mins => m::int)) at time zone tz; end if;
        m := m - avail;
      end if;
    end if;
    loc := (d + 1)::timestamp;
  end loop;
  return null;
end $$;

create or replace function public.bday_minutes() returns int language sql stable as $$
  select (extract(epoch from ((public.cfg('business_hours')->>'end')::time - (public.cfg('business_hours')->>'start')::time))/60)::int
$$;

-- recompute message kinds + aggregates for one contact
create or replace function public.recalc_contact(cid bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  c record;
  prefill_min int := coalesce((public.cfg('prefill_window_minutes'))::int, 5);
  echo_ok boolean := coalesce((public.cfg('echo_counts_for_assignee'))::boolean, true);
  gap_h int := coalesce((public.cfg('followup_gap_hours'))::int, 4);
  first_in bigint;
begin
  select * into c from public.contacts where id = cid;
  if not found then return; end if;

  select message_id into first_in from public.messages
   where contact_id = cid and traffic = 'incoming' and source = 'contact'
   order by ts asc limit 1;

  update public.messages m set
    kind = case
      when m.traffic = 'incoming' and m.source = 'contact' then
        case when m.message_id = first_in and c.created_at is not null
                  and m.ts <= c.created_at + make_interval(mins => prefill_min)
             then 'CUSTOMER_PREFILL' else 'CUSTOMER' end
      when m.traffic = 'outgoing' and m.source = 'user' then 'HUMAN'
      when m.traffic = 'outgoing' and m.source = 'echo' then case when echo_ok then 'HUMAN' else 'OTHER' end
      when m.source = 'ai_agent' then 'AI'
      when m.source = 'broadcast' then 'BROADCAST'
      when m.source in ('workflow','bot','automation') then 'WORKFLOW'
      else 'OTHER' end,
    credited_user_id = case
      when m.traffic = 'outgoing' and m.source = 'user' then m.user_id
      when m.traffic = 'outgoing' and m.source = 'echo' and echo_ok then coalesce(m.credited_user_id, c.assignee_id)
      else null end
  where m.contact_id = cid;

  with ordered as (
    select kind, ts,
           lag(kind) over (order by ts) as prev_kind
      from public.messages where contact_id = cid and kind in ('HUMAN','CUSTOMER')
  ), human as (
    select ts, prev_kind,
           lag(ts) over (order by ts) as prev_human_ts
      from ordered where kind = 'HUMAN'
  )
  update public.contacts set
    first_incoming_at      = (select min(ts) from public.messages where contact_id = cid and kind in ('CUSTOMER','CUSTOMER_PREFILL')),
    first_genuine_reply_at = (select min(ts) from public.messages where contact_id = cid and kind = 'CUSTOMER'),
    last_genuine_reply_at  = (select max(ts) from public.messages where contact_id = cid and kind = 'CUSTOMER'),
    last_human_followup_at = (select max(ts) from public.messages where contact_id = cid and kind = 'HUMAN'),
    last_human_followup_by = (select credited_user_id from public.messages where contact_id = cid and kind = 'HUMAN' order by ts desc limit 1),
    last_ai_reply_at       = (select max(ts) from public.messages where contact_id = cid and kind = 'AI'),
    last_outgoing_any_at   = (select max(ts) from public.messages where contact_id = cid and traffic = 'outgoing'),
    human_followup_count   = (select count(*) from human
                               where prev_human_ts is null or prev_kind = 'CUSTOMER'
                                  or ts - prev_human_ts >= make_interval(hours => gap_h))
  where id = cid;
end $$;

-- ---------- main lead view (respects RLS of the caller)
create or replace view public.v_leads with (security_invoker = true) as
with k as (
  select
    coalesce((public.cfg('new_lead_days'))::int, 30)               as new_days,
    coalesce((public.cfg('hot_window_bdays'))::int, 3)             as hot_bdays,
    coalesce((public.cfg('sla_customer_waiting_bhours'))::int, 2)  as sla_h,
    public.cfg('followup_every_bdays')                             as every,
    coalesce((public.cfg('winy_clears_waiting'))::boolean, false)  as winy_clears,
    array(select jsonb_array_elements_text(public.cfg('excluded_lifecycles'))) as ex_lc,
    array(select (jsonb_array_elements_text(public.cfg('excluded_assignee_ids')))::bigint) as ex_as,
    (public.cfg('cold_queue_max_age_days'))                        as cold_max,
    public.bday_minutes()                                          as bday,
    (now() at time zone 'Asia/Kuala_Lumpur')::date                 as today
), base as (
  select c.*, k.*,
    case when c.last_genuine_reply_at is null then 'COLD'
         when now() <= public.add_bminutes(c.last_genuine_reply_at, k.hot_bdays * k.bday) then 'HOT'
         else 'WARM' end as temperature,
    case when c.created_at >= now() - make_interval(days => k.new_days) then 'NEW' else 'EX' end as lead_type,
    (c.last_genuine_reply_at is not null and c.last_genuine_reply_at >
       coalesce(greatest(c.last_human_followup_at, case when k.winy_clears then c.last_ai_reply_at end), '-infinity'::timestamptz)) as customer_waiting,
    (c.last_human_followup_at is not null and c.last_human_followup_at > coalesce(c.last_genuine_reply_at, '-infinity'::timestamptz)) as csc_waiting,
    ((c.last_human_followup_at at time zone 'Asia/Kuala_Lumpur')::date = k.today) as followed_up_today
  from public.contacts c cross join k
), due as (
  select b.*,
    case when b.customer_waiting then public.add_bminutes(b.last_genuine_reply_at, b.sla_h * 60)
         else public.add_bminutes(coalesce(b.last_human_followup_at, b.created_at),
                                  coalesce((b.every->>b.temperature)::int, 3) * b.bday) end as next_due_at
  from base b
)
select
  d.id, d.name, d.created_at, d.assignee_id,
  coalesce(nullif(trim(coalesce(u.first_name,'') || ' ' || coalesce(u.last_name,'')), ''), 'Unassigned') as assignee_name,
  u.team,
  d.lifecycle, d.tags, d.ads_name, d.fb_sales_campaign, d.contact_source, d.source, d.tt_ads_name,
  d.temperature, d.lead_type,
  d.last_genuine_reply_at, d.last_human_followup_at, d.last_human_followup_by, d.last_ai_reply_at,
  d.human_followup_count,
  d.customer_waiting, d.csc_waiting, d.followed_up_today,
  d.next_due_at,
  extract(epoch from (now() - d.last_human_followup_at))/3600 as hours_since_followup,
  (d.lifecycle is null or not (upper(d.lifecycle) = any(d.ex_lc)))
    and (d.assignee_id is null or not (d.assignee_id = any(d.ex_as)))
    and not (d.temperature = 'COLD' and d.cold_max is not null and jsonb_typeof(d.cold_max) = 'number'
             and d.created_at < now() - make_interval(days => (d.cold_max)::int)) as in_queue,
  case
    when d.customer_waiting and now() > d.next_due_at then 'OVERDUE'
    when d.customer_waiting then 'CUSTOMER_WAITING'
    when d.followed_up_today then 'FOLLOWED_UP'
    when now() > d.next_due_at and (d.next_due_at at time zone 'Asia/Kuala_Lumpur')::date < d.today then 'OVERDUE'
    when (d.next_due_at at time zone 'Asia/Kuala_Lumpur')::date <= d.today then 'FOLLOW_UP_REQUIRED'
    else 'NOT_DUE_YET' end as followup_status,
  case
    when d.customer_waiting then '客户最后讲话，还在等 CSC 回复'
    when d.followed_up_today then '今天已经跟进了'
    when d.last_human_followup_at is null then '还没有任何 CSC 跟进过'
    when d.temperature = 'HOT' then '正在聊的 Hot Lead，已到跟进时间'
    when d.temperature = 'WARM' then '客户之前有回，已经 ' || coalesce(((d.every->>'WARM')::int)::text,'3') || ' 个工作天没跟进'
    else '客户从没真正回复，已到定期跟进时间' end as reason,
  case
    when d.customer_waiting then 1
    when d.temperature = 'HOT' and now() > d.next_due_at then 2
    when d.temperature = 'WARM' and (d.next_due_at at time zone 'Asia/Kuala_Lumpur')::date < d.today then 3
    when d.temperature = 'WARM' and now() > d.next_due_at then 4
    when d.temperature = 'COLD' and now() > d.next_due_at then 5
    else 9 end as priority,
  'https://app.respond.io/space/158093/inbox/' || d.id as respond_url
from due d
left join public.rio_users u on u.id = d.assignee_id;

grant select on public.v_leads to authenticated;

-- ---------- record temperature / lead-type changes (run after each sync)
create or replace function public.track_temperature_changes()
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with cur as (select id, temperature, lead_type from public.v_leads),
  chg as (
    select c.id, c.last_temperature as old_t, cur.temperature as new_t
      from public.contacts c join cur on cur.id = c.id
     where c.last_temperature is distinct from cur.temperature
  ), ins as (
    insert into public.lead_events(contact_id, event, old_value, new_value)
    select id, 'TEMPERATURE', old_t, new_t from chg where old_t is not null
    returning 1
  )
  update public.contacts c set last_temperature = cur.temperature, last_lead_type = cur.lead_type
    from cur where cur.id = c.id
     and (c.last_temperature is distinct from cur.temperature or c.last_lead_type is distinct from cur.lead_type);
  get diagnostics n = row_count;
  return n;
end $$;
