-- =========================================================
-- CSC Follow-up Portal — 01 schema
-- No chat text is stored. Only who / when / what type.
-- =========================================================

-- ---------- settings (all rules editable from Settings page)
create table if not exists public.settings (
  key   text primary key,
  value jsonb not null,
  note  text,
  updated_at timestamptz default now()
);

insert into public.settings (key, value, note) values
 ('new_lead_days',            '30',  'Contact created within N days = New Lead; older = EX Lead'),
 ('hot_window_bdays',         '3',   'Genuine customer reply within N business days = Hot'),
 ('sla_customer_waiting_bhours','2', 'Customer waiting: reply within N business hours'),
 ('followup_every_bdays',     '{"HOT":1,"WARM":3,"COLD":7}', 'Follow-up interval by temperature (business days)'),
 ('business_hours',           '{"days":[1,2,3,4,5,6],"start":"11:00","end":"19:00","tz":"Asia/Kuala_Lumpur"}', 'Mon=1 .. Sun=7'),
 ('excluded_lifecycles',      '["APPT","APPOINTMENT","SHOW UP","NOT INTERESTED","REJECTED"]', 'Not in active follow-up queue'),
 ('excluded_assignee_ids',    '[886002,886006,886046,454164]', 'UR Northern, Ur Central, UR Klinik, UR Recruiter'),
 ('prefill_window_minutes',   '5',   'First customer message within N minutes of contact creation = ad pre-filled, not genuine'),
 ('winy_clears_waiting',      'false','If true, a Winy reply also clears "Customer Waiting"'),
 ('echo_counts_for_assignee', 'true', 'Phone WhatsApp app (echo) messages count as follow-up of current assignee')
on conflict (key) do nothing;

create or replace function public.cfg(k text) returns jsonb
language sql stable as $$ select value from public.settings where key = k $$;

-- ---------- Respond.io users (CSCs etc.)
create table if not exists public.rio_users (
  id          bigint primary key,
  first_name  text,
  last_name   text,
  email       text,
  role        text,
  is_csc      boolean default false,
  team        text,
  updated_at  timestamptz default now()
);

-- ---------- contacts (one row per Respond.io contact)
create table if not exists public.contacts (
  id               bigint primary key,
  name             text,
  created_at       timestamptz,
  assignee_id      bigint,
  lifecycle        text,
  tags             text[] default '{}',
  ads_name         text,
  fb_sales_campaign text,
  contact_source   text,
  source           text,
  tt_ads_name      text,
  -- aggregates, kept up to date by the sync
  first_incoming_at     timestamptz,
  last_genuine_reply_at timestamptz,
  first_genuine_reply_at timestamptz,
  last_human_followup_at timestamptz,
  last_human_followup_by bigint,
  last_ai_reply_at      timestamptz,
  last_outgoing_any_at  timestamptz,
  human_followup_count  int default 0,
  messages_synced_until timestamptz,
  rio_updated_at   timestamptz,
  synced_at        timestamptz default now()
);
create index if not exists contacts_assignee_idx on public.contacts(assignee_id);
create index if not exists contacts_lifecycle_idx on public.contacts(lifecycle);
create index if not exists contacts_created_idx on public.contacts(created_at);

-- ---------- messages (metadata only, no text)
create table if not exists public.messages (
  message_id  bigint primary key,
  contact_id  bigint not null,
  ts          timestamptz not null,
  traffic     text,            -- incoming / outgoing
  source      text,            -- contact / user / ai_agent / broadcast / workflow / echo / ...
  user_id     bigint,          -- who sent (CSC id or Winy id)
  msg_type    text,            -- text / attachment / whatsapp_template / sticker ...
  kind        text,            -- CUSTOMER / CUSTOMER_PREFILL / HUMAN / AI / BROADCAST / WORKFLOW / OTHER
  credited_user_id bigint      -- CSC credited for this follow-up (HUMAN only)
);
create index if not exists messages_contact_ts_idx on public.messages(contact_id, ts desc);
create index if not exists messages_kind_ts_idx on public.messages(kind, ts);
create index if not exists messages_credit_ts_idx on public.messages(credited_user_id, ts);

-- ---------- history: assignment / lifecycle / temperature changes
create table if not exists public.lead_events (
  id          bigserial primary key,
  contact_id  bigint not null,
  event       text not null,   -- ASSIGNEE / LIFECYCLE / TEMPERATURE
  old_value   text,
  new_value   text,
  at          timestamptz default now()
);
create index if not exists lead_events_contact_idx on public.lead_events(contact_id, at);
create index if not exists lead_events_event_at_idx on public.lead_events(event, at);

-- ---------- daily snapshot per CSC (frozen at end of day for trends)
create table if not exists public.daily_csc_stats (
  day          date not null,
  csc_id       bigint not null,
  stats        jsonb not null,
  primary key (day, csc_id)
);

-- ---------- sync bookkeeping
create table if not exists public.sync_state (
  key   text primary key,
  value jsonb,
  updated_at timestamptz default now()
);
create table if not exists public.sync_log (
  id bigserial primary key,
  started_at timestamptz default now(),
  finished_at timestamptz,
  kind text,
  ok boolean,
  contacts int,
  messages int,
  note text
);

-- ---------- portal logins
create table if not exists public.profiles (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  email       text,
  role        text not null default 'csc' check (role in ('manager','csc')),
  rio_user_id bigint,
  display_name text
);

-- ---------- Row level security
alter table public.settings        enable row level security;
alter table public.rio_users       enable row level security;
alter table public.contacts        enable row level security;
alter table public.messages        enable row level security;
alter table public.lead_events     enable row level security;
alter table public.daily_csc_stats enable row level security;
alter table public.sync_state      enable row level security;
alter table public.sync_log        enable row level security;
alter table public.profiles        enable row level security;

create or replace function public.is_manager() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where user_id = auth.uid() and role = 'manager')
$$;
create or replace function public.my_rio_id() returns bigint
language sql stable security definer set search_path = public as $$
  select rio_user_id from public.profiles where user_id = auth.uid()
$$;

drop policy if exists p_settings_read on public.settings;
create policy p_settings_read on public.settings for select to authenticated using (true);
drop policy if exists p_settings_write on public.settings;
create policy p_settings_write on public.settings for update to authenticated using (public.is_manager()) with check (public.is_manager());

drop policy if exists p_users_read on public.rio_users;
create policy p_users_read on public.rio_users for select to authenticated using (true);

drop policy if exists p_contacts_read on public.contacts;
create policy p_contacts_read on public.contacts for select to authenticated
  using (public.is_manager() or assignee_id = public.my_rio_id());

drop policy if exists p_messages_read on public.messages;
create policy p_messages_read on public.messages for select to authenticated
  using (public.is_manager() or exists (select 1 from public.contacts c where c.id = contact_id and c.assignee_id = public.my_rio_id()));

drop policy if exists p_events_read on public.lead_events;
create policy p_events_read on public.lead_events for select to authenticated using (public.is_manager());

drop policy if exists p_daily_read on public.daily_csc_stats;
create policy p_daily_read on public.daily_csc_stats for select to authenticated
  using (public.is_manager() or csc_id = public.my_rio_id());

drop policy if exists p_sync_read on public.sync_state;
create policy p_sync_read on public.sync_state for select to authenticated using (true);
drop policy if exists p_synclog_read on public.sync_log;
create policy p_synclog_read on public.sync_log for select to authenticated using (public.is_manager());

drop policy if exists p_profiles_read on public.profiles;
create policy p_profiles_read on public.profiles for select to authenticated
  using (user_id = auth.uid() or public.is_manager());

grant usage on schema public to authenticated;
grant select on public.settings, public.rio_users, public.contacts, public.messages,
  public.lead_events, public.daily_csc_stats, public.sync_state, public.sync_log, public.profiles to authenticated;
grant update on public.settings to authenticated;
