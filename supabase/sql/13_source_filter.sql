-- 13: dropdown options for the Lead Source filter (+ URAP tag list for "URAP (all)")
create or replace function public.lead_source_options()
returns table (field text, value text, n bigint) language sql stable security invoker set search_path = public as $$
  select * from (
    select 'contact_source'::text, contact_source, count(*) from public.lead_state where contact_source is not null and contact_source !~ '^[0-9]+$' group by 2
    union all
    select 'source', source, count(*) from public.lead_state where source is not null group by 2 having count(*) >= 20
    union all
    select 'urap_tag', t, count(*) from public.lead_state, unnest(tags) t where t ilike 'urap%' group by 2
  ) x order by 1, 3 desc
$$;
grant execute on function public.lead_source_options() to authenticated;
