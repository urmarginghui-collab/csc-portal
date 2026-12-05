-- 12: lifecycle / assignee changes made in Respond.io WITHOUT a new message were invisible to the sync.
-- * sweep_candidates(): each 5-min run re-reads up to ~150 queue leads (urgent first, least recently checked first)
-- * rio-sync ?mode=touch&id=… (signed-in portal users only): the "✓ Handled" button re-reads that one contact at once
create or replace function public.sweep_candidates(p_limit int default 150)
returns table (id bigint) language sql stable security definer set search_path = public as $$
  select s.id from public.lead_state s join public.contacts c on c.id = s.id
   where s.in_queue and s.assignee_id is not null and s.priority < 9
     and c.synced_at < now() - interval '30 minutes'
   order by (s.priority <= 4) desc, c.synced_at asc
   limit p_limit
$$;
