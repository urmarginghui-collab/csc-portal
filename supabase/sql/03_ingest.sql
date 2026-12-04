-- =========================================================
-- CSC Follow-up Portal — 03 ingest (called only by the sync function with the secret key)
-- =========================================================

create or replace function public.ingest_batch(p_contacts jsonb, p_messages jsonb, p_users jsonb default '[]')
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  nc int := 0; nm int := 0; ids bigint[]; i bigint;
begin
  -- users
  insert into public.rio_users (id, first_name, last_name, email, role, updated_at)
  select (u->>'id')::bigint, u->>'firstName', u->>'lastName', u->>'email', u->>'role', now()
    from jsonb_array_elements(coalesce(p_users,'[]')) u
  on conflict (id) do update set first_name = excluded.first_name, last_name = excluded.last_name,
     email = excluded.email, role = excluded.role, updated_at = now();

  -- history: assignee / lifecycle changes
  insert into public.lead_events (contact_id, event, old_value, new_value)
  select c.id, 'ASSIGNEE', c.assignee_id::text, (x->'assignee'->>'id')
    from jsonb_array_elements(coalesce(p_contacts,'[]')) x
    join public.contacts c on c.id = (x->>'id')::bigint
   where c.assignee_id is distinct from (x->'assignee'->>'id')::bigint;
  insert into public.lead_events (contact_id, event, old_value, new_value)
  select c.id, 'LIFECYCLE', c.lifecycle, x->>'lifecycle'
    from jsonb_array_elements(coalesce(p_contacts,'[]')) x
    join public.contacts c on c.id = (x->>'id')::bigint
   where c.lifecycle is distinct from (x->>'lifecycle');

  -- contacts
  with src as (
    select x,
      (select jsonb_object_agg(f->>'name', f->>'value') from jsonb_array_elements(coalesce(x->'custom_fields','[]')) f) as cf
    from jsonb_array_elements(coalesce(p_contacts,'[]')) x
  )
  insert into public.contacts (id, name, created_at, assignee_id, lifecycle, tags,
       ads_name, fb_sales_campaign, contact_source, source, tt_ads_name, synced_at)
  select (x->>'id')::bigint,
         trim(coalesce(x->>'firstName','') || ' ' || coalesce(x->>'lastName','')),
         to_timestamp((x->>'created_at')::bigint),
         (x->'assignee'->>'id')::bigint,
         x->>'lifecycle',
         coalesce(array(select jsonb_array_elements_text(coalesce(x->'tags','[]'))), '{}'),
         cf->>'ads_name', cf->>'fb_sales_campaign', cf->>'contact_source', cf->>'Source', cf->>'tt_ads_name',
         now()
    from src
  on conflict (id) do update set
    name = excluded.name, assignee_id = excluded.assignee_id, lifecycle = excluded.lifecycle,
    tags = excluded.tags, ads_name = excluded.ads_name, fb_sales_campaign = excluded.fb_sales_campaign,
    contact_source = excluded.contact_source, source = excluded.source, tt_ads_name = excluded.tt_ads_name,
    created_at = coalesce(public.contacts.created_at, excluded.created_at),
    synced_at = now();
  get diagnostics nc = row_count;

  -- messages (metadata only). messageId / 1000 = epoch milliseconds.
  insert into public.messages (message_id, contact_id, ts, traffic, source, user_id, msg_type)
  select (m->>'messageId')::bigint, (m->>'contactId')::bigint,
         to_timestamp(((m->>'messageId')::bigint / 1000) / 1000.0),
         m->>'traffic', m->'sender'->>'source', (m->'sender'->>'userId')::bigint, m->'message'->>'type'
    from jsonb_array_elements(coalesce(p_messages,'[]')) m
   where (m->>'messageId') is not null
  on conflict (message_id) do nothing;
  get diagnostics nm = row_count;

  -- recompute every touched contact
  ids := array(select distinct (m->>'contactId')::bigint from jsonb_array_elements(coalesce(p_messages,'[]')) m
               union select (x->>'id')::bigint from jsonb_array_elements(coalesce(p_contacts,'[]')) x);
  foreach i in array ids loop perform public.recalc_contact(i); end loop;

  return jsonb_build_object('contacts', nc, 'messages', nm, 'recalculated', coalesce(array_length(ids,1),0));
end $$;

revoke all on function public.ingest_batch(jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.recalc_contact(bigint) from public, anon, authenticated;
revoke all on function public.track_temperature_changes() from public, anon, authenticated;
