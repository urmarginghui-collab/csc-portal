// rio-sync — pulls Respond.io data into Supabase. Read-only towards Respond.io.
// ?mode=incremental (default): contacts with new activity since the last run
// ?mode=backfill: walks every contact + full message history, resumes where it stopped
// Returns only counts. Never returns customer data or keys.
import { createClient } from "npm:@supabase/supabase-js@2";

const RIO_KEY = Deno.env.get("RESPONDIO_API_KEY") ?? "";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
function serviceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  try { const o = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}"); return Object.values(o)[0] as string; } catch { return ""; }
}
const sb = createClient(SB_URL, serviceKey(), { auth: { persistSession: false } });
const B = "https://api.respond.io/v2";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let GAP = 260; // ms between Respond.io calls (limit is 5/sec)
let calls = 0;

async function rio(path: string, init: RequestInit = {}): Promise<any> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(GAP);
    calls++;
    const r = await fetch(B + path, { ...init, headers: { Authorization: "Bearer " + RIO_KEY, "Content-Type": "application/json" } });
    if (r.status === 429 || r.status >= 500) { await sleep(1500 * (attempt + 1)); continue; }
    const body = await r.json().catch(() => null);
    if (r.status !== 200) throw new Error("respond.io " + r.status + " " + path.split("?")[0] + " " + JSON.stringify(body).slice(0, 150));
    return body;
  }
  throw new Error("respond.io retry limit " + path.split("?")[0]);
}
const cursorOf = (next?: string | null) => { const m = next?.match(/cursorId=(-?\d+)/); return m ? m[1] : null; };

async function getState(key: string) { const { data } = await sb.from("sync_state").select("value").eq("key", key).maybeSingle(); return data?.value ?? null; }
async function setState(key: string, value: unknown) { await sb.from("sync_state").upsert({ key, value, updated_at: new Date().toISOString() }); }

function mytMinute(d: Date) {
  const m = new Date(d.getTime() + 8 * 3600_000); const p = (n: number) => String(n).padStart(2, "0");
  return m.getUTCFullYear() + "-" + p(m.getUTCMonth() + 1) + "-" + p(m.getUTCDate()) + " " + p(m.getUTCHours()) + ":" + p(m.getUTCMinutes());
}
const msOf = (messageId: number) => Math.floor(messageId / 1000);

async function syncUsers() {
  const last = await getState("users_synced_at");
  if (last && Date.now() - Date.parse(last) < 3600_000) return [];
  const users: any[] = []; let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const b = await rio("/space/user?limit=100" + (cursor ? "&cursorId=" + cursor : ""));
    users.push(...(b?.items ?? [])); cursor = cursorOf(b?.pagination?.next); if (!cursor) break;
  }
  await setState("users_synced_at", new Date().toISOString());
  return users;
}

async function contactMessages(contactId: number, stopBeforeMs: number, maxPages: number) {
  const out: any[] = []; let cursor: string | null = null;
  for (let p = 0; p < maxPages; p++) {
    const b = await rio("/contact/id:" + contactId + "/message/list?limit=50" + (cursor ? "&cursorId=" + cursor : ""));
    const items = b?.items ?? [];
    for (const m of items) out.push({ messageId: m.messageId, contactId: m.contactId ?? contactId, traffic: m.traffic, sender: { source: m.sender?.source, userId: m.sender?.userId ?? null }, message: { type: m.message?.type } });
    cursor = cursorOf(b?.pagination?.next);
    if (!cursor || !items.length) break;
    const oldest = Math.min(...items.map((m: any) => msOf(m.messageId)));
    if (oldest < stopBeforeMs) break;
  }
  return out;
}

async function ingest(contacts: any[], messages: any[], users: any[] = []) {
  const slim = contacts.map((c) => ({ id: c.id, firstName: c.firstName, lastName: c.lastName, created_at: c.created_at, assignee: c.assignee ? { id: c.assignee.id } : null, lifecycle: c.lifecycle, tags: c.tags, custom_fields: (c.custom_fields ?? []).filter((f: any) => ["ads_name", "fb_sales_campaign", "contact_source", "Source", "tt_ads_name"].includes(f.name)) }));
  const { data, error } = await sb.rpc("ingest_batch", { p_contacts: slim, p_messages: messages, p_users: users });
  if (error) throw new Error("ingest " + error.message);
  return data;
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, GET, OPTIONS" };

// re-read a few contacts' current details (lifecycle / assignee can change without any new message)
async function recheck(ids: number[], withMessages: boolean) {
  const contacts: any[] = []; const msgs: any[] = [];
  for (const id of ids) {
    try {
      const c = await rio("/contact/id:" + id);
      if (c && c.id) contacts.push(c);
      if (withMessages) msgs.push(...(await contactMessages(id, Date.now() - 3 * 86400_000, 1)));
    } catch (e) { if (!String(e).includes(" 404 ")) throw e; }
  }
  if (contacts.length || msgs.length) await ingest(contacts, msgs);
  return contacts.length;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);

  // ?mode=touch&id=123 — called from the portal's "Handled" button; requires a signed-in portal user
  if (url.searchParams.get("mode") === "touch") {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: u } = await sb.auth.getUser(token);
    if (!u?.user) return Response.json({ ok: false, error: "not signed in" }, { status: 401, headers: CORS });
    const id = Number(url.searchParams.get("id"));
    if (!id) return Response.json({ ok: false, error: "no id" }, { status: 400, headers: CORS });
    try {
      GAP = 120;
      await recheck([id], true);
      await sb.rpc("refresh_portal", { p_full: false });
      const { data: row } = await sb.from("lead_state").select("in_queue,lifecycle,followup_status,priority").eq("id", id).maybeSingle();
      return Response.json({ ok: true, lead: row ?? null }, { headers: CORS });
    } catch (e) { return Response.json({ ok: false, error: String(e).slice(0, 200) }, { status: 500, headers: CORS }); }
  }

  const mode = url.searchParams.get("mode") === "backfill" ? "backfill" : "incremental";
  const budgetMs = mode === "backfill" ? 115_000 : 100_000;
  const deadline = Date.now() + budgetMs;
  if (mode === "backfill") GAP = 420; // leave room for the incremental sync

  // simple lock so overlapping runs don't double-call Respond.io
  const lock = await getState("lock_" + mode);
  if (lock && Date.now() - Date.parse(lock) < 150_000) return Response.json({ skipped: "running" });
  await setState("lock_" + mode, new Date().toISOString());
  const { data: logRow } = await sb.from("sync_log").insert({ kind: mode }).select("id").single();
  let nContacts = 0, nMessages = 0, note = "";
  try {
    const users = await syncUsers();
    if (users.length) await ingest([], [], users);

    if (mode === "incremental") {
      const st = (await getState("incremental")) ?? {};
      const run = st.run ?? { from: st.lastCompleted ? Date.parse(st.lastCompleted) - 5 * 60_000 : Date.now() - 60 * 60_000, startedAt: new Date().toISOString(), cursor: null };
      const filter = { $and: [{ category: "contactField", field: "lastInteractionTime", operator: "isTimestampAfter", value: mytMinute(new Date(run.from)) }] };
      let cursor = run.cursor; let finished = false;
      while (Date.now() < deadline) {
        const b = await rio("/contact/list?limit=100" + (cursor ? "&cursorId=" + cursor : ""), { method: "POST", body: JSON.stringify({ search: "", filter, timezone: "Asia/Kuala_Lumpur" }) });
        const items = b?.items ?? [];
        for (let i = 0; i < items.length; i += 20) {
          const chunk = items.slice(i, i + 20); const msgs: any[] = [];
          for (const c of chunk) msgs.push(...(await contactMessages(c.id, run.from - 10 * 60_000, 4)));
          const r = await ingest(chunk, msgs); nContacts += chunk.length; nMessages += r?.messages ?? 0;
        }
        cursor = cursorOf(b?.pagination?.next);
        if (!cursor || !items.length) { finished = true; break; }
        run.cursor = cursor; await setState("incremental", { ...st, run });
      }
      if (finished) {
        await setState("incremental", { lastCompleted: run.startedAt });
        // sweep: re-check the follow-up queue (most urgent first, least recently checked first)
        const left = Math.floor((deadline - Date.now()) / (GAP + 120)) - 5;
        if (left > 0) {
          const { data: due } = await sb.rpc("sweep_candidates", { p_limit: Math.min(left, 150) });
          const ids = (due ?? []).map((r: any) => Number(r.id ?? r));
          if (ids.length) { const n = await recheck(ids, false); note = "rechecked " + n; nContacts += n; }
        }
        await sb.rpc("track_temperature_changes");
        await setState("last_success", new Date().toISOString());
      } else note = "continues next run";
    } else {
      const st = (await getState("backfill")) ?? { cursor: null, done: false, contacts: 0, startedAt: new Date().toISOString() };
      if (st.done) return Response.json({ backfill: "done", contacts: st.contacts });
      let cursor = st.cursor;
      while (Date.now() < deadline) {
        const b = await rio("/contact/list?limit=20" + (cursor ? "&cursorId=" + cursor : ""), { method: "POST", body: JSON.stringify({ search: "", filter: { $and: [] }, timezone: "Asia/Kuala_Lumpur" }) });
        const items = b?.items ?? []; const msgs: any[] = [];
        for (const c of items) msgs.push(...(await contactMessages(c.id, 0, 20)));
        const r = await ingest(items, msgs); nContacts += items.length; nMessages += r?.messages ?? 0;
        cursor = cursorOf(b?.pagination?.next);
        st.contacts += items.length; st.cursor = cursor;
        if (!cursor || !items.length) { st.done = true; st.finishedAt = new Date().toISOString(); await setState("backfill", st); await sb.rpc("track_temperature_changes"); break; }
        await setState("backfill", st);
      }
      note = st.done ? "backfill finished" : "backfill so far " + st.contacts + " contacts";
    }
    await sb.from("sync_log").update({ finished_at: new Date().toISOString(), ok: true, contacts: nContacts, messages: nMessages, note: note + " (" + calls + " api calls)" }).eq("id", logRow?.id);
    return Response.json({ ok: true, mode, contacts: nContacts, messages: nMessages, calls, note });
  } catch (e) {
    await sb.from("sync_log").update({ finished_at: new Date().toISOString(), ok: false, contacts: nContacts, messages: nMessages, note: String(e).slice(0, 300) }).eq("id", logRow?.id);
    return Response.json({ ok: false, error: String(e).slice(0, 300) }, { status: 500 });
  } finally {
    await setState("lock_" + mode, "1970-01-01T00:00:00Z");
  }
});
