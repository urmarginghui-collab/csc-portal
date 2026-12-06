-- 15: Customer Waiting and Warm only within warm_window_days. Warm only if the last genuine reply is within warm_window_days (default 90); older replies count as Cold
insert into public.settings (key, value, note) values ('warm_window_days','90','Warm = genuine reply within N days (older = Cold)')
on conflict (key) do update set value = excluded.value;
set statement_timeout = '600s';
create or replace view public.v_leads with (security_invoker = true) as
with k as (
  select
    coalesce((public.cfg('new_lead_days'))::int, 30)               as new_days,
    coalesce((public.cfg('hot_window_bdays'))::int, 3)             as hot_bdays,
    coalesce((public.cfg('warm_window_days'))::int, 90)            as warm_days,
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
         when c.last_genuine_reply_at >= now() - make_interval(days => k.warm_days) then 'WARM'
         else 'COLD' end as temperature,
    case when c.created_at >= now() - make_interval(days => k.new_days) then 'NEW' else 'EX' end as lead_type,
    (c.last_genuine_reply_at is not null and c.last_genuine_reply_at >= now() - make_interval(days => k.warm_days)
       and c.last_genuine_reply_at >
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
  'https://app.respond.io/space/158093/inbox/' || d.id as respond_url,
  d.src_cat
from due d
left join public.rio_users u on u.id = d.assignee_id;



do $x$ declare v text; begin
  v := pg_get_viewdef('public.v_leads'::regclass);
  v := replace(v, 'FROM (contacts c', 'FROM (( SELECT * FROM public.contacts WHERE id = ANY(p_ids)) c');
  v := rtrim(v, '; ' || chr(10));
  execute 'create or replace function public.leads_for(p_ids bigint[]) returns setof public.v_leads language sql stable set search_path = public as $f$ ' || v || ' $f$';
end $x$;
update public.settings set value='6', updated_at=now() where key='hot_window_bdays';
-- full refresh then run separately via one-off cron job: select public.track_temperature_changes(true);
