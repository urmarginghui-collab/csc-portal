-- 05: emoji reactions from customers do not count as a genuine reply (setting: reaction_counts_as_reply)
-- (recalc_contact updated in Supabase SQL editor on 2026-12-04; kind = CUSTOMER_REACTION)
insert into public.settings (key, value, note) values ('reaction_counts_as_reply','false','If true, a customer emoji reaction counts as a genuine reply') on conflict (key) do nothing;
