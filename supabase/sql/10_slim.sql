-- 10: keep the database small and calm
-- a) don't store broadcast / workflow messages from now on (they never count for anything)
create or replace function public.trg_messages_skip() returns trigger language plpgsql as $$
begin
  if new.source is null or new.source not in ('contact','user','echo','ai_agent') then return null; end if;
  return new;
end $$;
drop trigger if exists messages_skip on public.messages;
create trigger messages_skip before insert on public.messages for each row execute function public.trg_messages_skip();

-- b) recalc_contact: only rewrite message rows whose label actually changes (stops table bloat)
create or replace function public.recalc_contact(cid bigint)
returns void language plpgsql security definer set search_path = public as $$
declare
  c record;
  prefill_min int := coalesce((public.cfg('prefill_window_minutes'))::int, 5);
  echo_ok boolean := coalesce((public.cfg('echo_counts_for_assignee'))::boolean, true);
  react_ok boolean := coalesce((public.cfg('reaction_counts_as_reply'))::boolean, false);
  gap_h int := coalesce((public.cfg('followup_gap_hours'))::int, 4);
  first_in bigint;
begin
  select * into c from public.contacts where id = cid;
  if not found then return; end if;

  select message_id into first_in from public.messages
   where contact_id = cid and traffic = 'incoming' and source = 'contact' and coalesce(msg_type,'') <> 'reaction'
   order by ts asc limit 1;

  with nv as (
    select m.message_id,
      case
        when m.traffic = 'incoming' and m.source = 'contact' and m.msg_type = 'reaction' and not react_ok then 'CUSTOMER_REACTION'
        when m.traffic = 'incoming' and m.source = 'contact' then
          case when m.message_id = first_in and c.created_at is not null
                    and m.ts <= c.created_at + make_interval(mins => prefill_min)
               then 'CUSTOMER_PREFILL' else 'CUSTOMER' end
        when m.traffic = 'outgoing' and m.source = 'user' then 'HUMAN'
        when m.traffic = 'outgoing' and m.source = 'echo' then case when echo_ok then 'HUMAN' else 'OTHER' end
        when m.source = 'ai_agent' then 'AI'
        when m.source = 'broadcast' then 'BROADCAST'
        when m.source in ('workflow','bot','automation') then 'WORKFLOW'
        else 'OTHER' end as k,
      public.canon_user(case
        when m.traffic = 'outgoing' and m.source = 'user' then m.user_id
        when m.traffic = 'outgoing' and m.source = 'echo' and echo_ok then coalesce(m.credited_user_id, c.assignee_id)
        else null end) as cu
    from public.messages m where m.contact_id = cid
  )
  update public.messages m set kind = nv.k, credited_user_id = nv.cu
    from nv
   where m.message_id = nv.message_id
     and (m.kind is distinct from nv.k or m.credited_user_id is distinct from nv.cu);

  with ordered as (
    select kind, ts, lag(kind) over (order by ts) as prev_kind
      from public.messages where contact_id = cid and kind in ('HUMAN','CUSTOMER')
  ), human as (
    select ts, prev_kind, lag(ts) over (order by ts) as prev_human_ts
      from ordered where kind = 'HUMAN'
  ), agg as (
    select
      min(ts) filter (where kind in ('CUSTOMER','CUSTOMER_PREFILL')) a1,
      min(ts) filter (where kind = 'CUSTOMER') a2,
      max(ts) filter (where kind = 'CUSTOMER') a3,
      max(ts) filter (where kind = 'HUMAN') a4,
      max(ts) filter (where kind = 'AI') a6,
      max(ts) filter (where traffic = 'outgoing') a7
    from public.messages where contact_id = cid
  )
  update public.contacts set
    first_incoming_at = agg.a1, first_genuine_reply_at = agg.a2, last_genuine_reply_at = agg.a3,
    last_human_followup_at = agg.a4,
    last_human_followup_by = (select credited_user_id from public.messages where contact_id = cid and kind = 'HUMAN' order by ts desc limit 1),
    last_ai_reply_at = agg.a6, last_outgoing_any_at = agg.a7,
    human_followup_count = (select count(*) from human
                             where prev_human_ts is null or prev_kind = 'CUSTOMER'
                                or ts - prev_human_ts >= make_interval(hours => gap_h))
  from agg
  where id = cid
    and (first_incoming_at, first_genuine_reply_at, last_genuine_reply_at, last_human_followup_at, last_ai_reply_at, last_outgoing_any_at)
        is distinct from (agg.a1, agg.a2, agg.a3, agg.a4, agg.a6, agg.a7);
end $$;
