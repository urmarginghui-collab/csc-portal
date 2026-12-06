-- 14: simple source category per contact (URAP / FBW / FBM / TikTok / IG / Google SEM / FB LeadForm)
alter table public.contacts add column if not exists src_cat text;
create or replace function public.src_category(p_tags text[], p_cs text, p_source text) returns text
language sql immutable as $$
  select case
    when exists (select 1 from unnest(coalesce(p_tags,'{}')) t where t ilike 'urap%') or p_source ilike 'urap%' then 'URAP'
    when p_cs in ('TikTok','FBM','IG','Google SEM','FB LeadForm') then p_cs
    else 'FBW' end
$$;
create or replace function public.trg_contacts_src() returns trigger language plpgsql as $$
begin new.src_cat := public.src_category(new.tags, new.contact_source, new.source); return new; end $$;
drop trigger if exists contacts_src on public.contacts;
create trigger contacts_src before insert or update of tags, contact_source, source on public.contacts
  for each row execute function public.trg_contacts_src();
set statement_timeout = '600s';
update public.contacts set src_cat = public.src_category(tags, contact_source, source);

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
  'https://app.respond.io/space/158093/inbox/' || d.id as respond_url,
  d.src_cat
from due d
left join public.rio_users u on u.id = d.assignee_id;


alter table public.lead_state add column if not exists src_cat text;
create index if not exists lead_state_src_idx on public.lead_state(src_cat);

do $x$ declare v text; begin
  v := pg_get_viewdef('public.v_leads'::regclass);
  v := replace(v, 'FROM (contacts c', 'FROM (( SELECT * FROM public.contacts WHERE id = ANY(p_ids)) c');
  v := rtrim(v, '; ' || chr(10));
  execute 'create or replace function public.leads_for(p_ids bigint[]) returns setof public.v_leads language sql stable set search_path = public as $f$ ' || v || ' $f$';
end $x$;

create or replace function public.lead_source_options()
returns table (field text, value text, n bigint) language sql stable security invoker set search_path = public as $$
  select 'cat'::text, src_cat, count(*) from public.lead_state where src_cat is not null group by 2 order by 3 desc
$$;
grant execute on function public.lead_source_options() to authenticated;

select public.track_temperature_changes(true);
select src_cat, count(*) from public.lead_state group by 1 order by 2 desc;
