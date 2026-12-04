-- 08: portal snapshot refreshed by pg_cron directly (the edge function's RPC call was timing out silently)
select cron.schedule('portal-refresh', '2-59/5 * * * *', $$ select public.track_temperature_changes() $$);
