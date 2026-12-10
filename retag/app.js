// UR KLINIK | CSC Retag Portal — front end (no build step needed)
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

// ---------------------------------------------------------------- constants
const OUTLETS = ['GL', 'KW', 'BM', 'RU', 'CL', 'SS2', 'PC', 'MA', 'SU'];
const CATS = [
  { key: 'lead_followup', label: 'A. Lead Follow-up Status', tag: 'Required', req: true,
    hint: 'Screenshot showing call or WhatsApp follow-up history. Communication dates must be clearly visible.' },
  { key: 'appointment', label: 'B. Appointment-Making Evidence', tag: 'Required', req: true,
    hint: 'WhatsApp screenshots showing appointment arrangements or confirmation. Appointment-making dates must be clearly visible.' },
  { key: 'reminder', label: 'C. Appointment Reminder', tag: 'If applicable', req: false,
    hint: 'WhatsApp screenshots showing appointment reminders with dates.' },
  { key: 'other', label: 'Supporting Evidence', tag: 'Required', req: true,
    hint: 'Upload at least one file: WhatsApp / call screenshots with dates, voice messages or other documents.' },
];
const CAT_LABEL = Object.fromEntries(CATS.map((c) => [c.key, c.label]));
const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', pdf: 'application/pdf',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav' };
const ACCEPT = Object.keys(EXT_MIME).map((e) => '.' + e).join(',');
const MAX_FILE = 25 * 1024 * 1024;
const STATUS = {
  pending: 'Pending Approval', approved: 'Approved', rejected: 'Rejected', need_info: 'Need More Info',
};
const COMPLETION = { not_completed: 'Not Completed', completed: 'Completed' };
const PROOF_TEXT = 'Please provide proof of communication for appointment-making efforts, including lead follow-up status, call or WhatsApp communication dates, WhatsApp appointment confirmation or reminder with dates clearly shown, and other relevant supporting evidence, including voice messages where applicable.';

const state = { session: null, me: null, booted: false, dash: null };
const $app = document.getElementById('app');

// ---------------------------------------------------------------- helpers
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isManager = () => ['admin', 'approver'].includes(state.me?.role);
const isAdmin = () => state.me?.role === 'admin';
const tz = 'Asia/Kuala_Lumpur';
const fmtDT = (s) => s ? new Date(s).toLocaleString('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const fmtD = (s) => {
  if (!s) return '';
  const d = s.length === 10 ? new Date(s + 'T00:00:00+08:00') : new Date(s);
  return d.toLocaleDateString('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric' });
};
const myDate = (s) => s ? new Date(s).toLocaleDateString('en-CA', { timeZone: tz }) : ''; // YYYY-MM-DD in MY time
const badge = (st) => `<span class="badge st-${esc(st)}">${esc(STATUS[st] || st)}</span>`;
const cbadge = (st) => `<span class="badge cp-${esc(st)}">${esc(COMPLETION[st] || st)}</span>`;
const extOf = (n) => (n.split('.').pop() || '').toLowerCase();
const fmtSize = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const normContact = (p) => {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('60')) d = '0' + d.slice(2); else if (d && !d.startsWith('0')) d = '0' + d;
  return d;
};
function toast(msg, isErr = false) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'toast' + (isErr ? ' err' : ''); t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, isErr ? 6000 : 3000);
}
function errMsg(e) {
  const m = e?.message || String(e);
  if (/Database error saving new user|not authorized/i.test(m)) return 'This email is not authorized. Please contact the admin.';
  return m.replace(/^.*?ERROR:\s*/, '');
}
function fileIcon(mime) { return mime.startsWith('audio/') ? '🎙️' : mime === 'application/pdf' ? '📄' : '🖼️'; }

// ---------------------------------------------------------------- auth / boot
// CSCs never log in. Only managers (Ging Hui, Catherine) have a session.
sb.auth.onAuthStateChange((event, session) => {
  // never await Supabase calls directly inside this callback
  setTimeout(() => {
    if (session && !state.booted) boot(session);
    else if (!session) { state.session = null; state.me = null; state.booted = false; route(); }
  }, 0);
});

async function boot(session) {
  state.booted = true;
  state.session = session;
  const email = (session.user.email || '').toLowerCase();
  const { data, error } = await sb.from('app_users').select('*').eq('email', email).maybeSingle();
  if (error || !data || !data.active || !['admin', 'approver'].includes(data.role)) {
    await sb.auth.signOut();
    return;
  }
  state.me = data;
  if (!/^#\/(dashboard|users|request\/)/.test(location.hash)) location.hash = '#/dashboard';
  else route();
}

const LOGIN_FN = `${SUPABASE_URL}/functions/v1/portal-login`;
function viewManagerLogin() {
  const main = publicShell('manager', `<div class="login" style="margin-top:6vh"><div class="card">
    <h2>Manager login</h2><p class="small muted" style="margin-top:-6px">For Ging Hui and Catherine only.</p>
    <form id="fm">
      <label class="f">Email</label><input type="email" id="me" autocomplete="username" required>
      <div style="height:12px"></div>
      <label class="f">Password</label><input type="password" id="mp" autocomplete="current-password" required>
      <div style="height:14px"></div><button class="btn primary block" id="bm">Log in</button>
    </form><div id="lerr"></div></div></div>`);
  main.querySelector('#fm').onsubmit = async (e) => {
    e.preventDefault();
    const lerr = main.querySelector('#lerr'), btn = main.querySelector('#bm');
    lerr.innerHTML = ''; btn.disabled = true; btn.textContent = 'Logging in…';
    try {
      const res = await fetch(LOGIN_FN, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY },
        body: JSON.stringify({ kind: 'manager', email: main.querySelector('#me').value.trim(), password: main.querySelector('#mp').value }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.access_token) throw new Error(d.error || 'Login failed. Please try again.');
      location.hash = '#/dashboard';
      const { error } = await sb.auth.setSession({ access_token: d.access_token, refresh_token: d.refresh_token });
      if (error) throw error;
    } catch (err) {
      lerr.innerHTML = `<div class="notice err">${esc(err.message)}</div>`;
      btn.disabled = false; btn.textContent = 'Log in';
    }
  };
}

// ---------------------------------------------------------------- layout / router
function publicShell(active, inner, narrow = true) {
  const links = [];
  $app.innerHTML = `<header class="topbar"><div class="topbar-in">
    <div class="brand"><span class="bar"></span>UR KLINIK <small>| CSC Retag Portal</small></div>
    <nav class="nav">${links.map(([h, l, k]) => `<a href="${h}" class="${k === active ? 'on' : ''}">${l}</a>`).join('')}</nav>
    <div class="who"><a href="#/manager" class="small muted">Manager login</a></div></div></header>
    <main class="page ${narrow ? 'narrow' : ''}" id="main">${inner}</main>`;
  return document.getElementById('main');
}
function shell(active, inner, narrow = false) {
  const links = [['#/dashboard', 'Dashboard', 'dashboard']].concat(isAdmin() ? [['#/users', 'User Access', 'users']] : []);
  $app.innerHTML = `<header class="topbar"><div class="topbar-in">
    <div class="brand"><span class="bar"></span>UR KLINIK <small>| CSC Retag Portal</small></div>
    <nav class="nav">${links.map(([h, l, k]) => `<a href="${h}" class="${k === active ? 'on' : ''}">${l}</a>`).join('')}</nav>
    <div class="who"><span><b>${esc(state.me.full_name)}</b> · ${esc(roleName(state.me.role))}</span>
    <button class="btn small ghost" id="chpw">Change password</button>
    <button class="btn small ghost" id="logout">Log out</button></div></div></header>
    <main class="page ${narrow ? 'narrow' : ''}" id="main">${inner}</main>`;
  document.getElementById('logout').onclick = async () => { await sb.auth.signOut(); location.hash = '#/new'; };
  document.getElementById('chpw').onclick = () => confirmDialog({ title: 'Change your password', body: 'At least 8 characters.', okText: 'Save', okClass: 'primary',
    textarea: { label: 'New password', required: true, password: true },
    onOk: async (pw) => { const { error } = await sb.rpc('change_my_password', { p_new: pw }); if (error) throw error; toast('Password changed'); } });
  return document.getElementById('main');
}
const roleName = (r) => ({ csc: 'CSC', admin: 'Admin', approver: 'Approver' }[r] || r);

window.addEventListener('hashchange', () => route());
function route() {
  const h = location.hash.replace(/^#/, '');
  if (state.me) {
    const m = h.match(/^\/request\/([0-9a-f-]{36})$/i);
    if (m) return viewRequest(m[1]);
    if (h === '/users' && isAdmin()) return viewUsers();
    if (h === '/new') { /* managers can still open the form */ }
    else return viewDashboard();
  }
  if (h === '/manager') return state.me ? viewDashboard() : viewManagerLogin();
  if (/^\/(dashboard|users|request\/)/.test(h)) return viewManagerLogin();
  return viewNew();
}
route();

// ---------------------------------------------------------------- file picker
function filePicker(container, cats, store) {
  container.innerHTML = cats.map((c) => `<div class="upsec" data-cat="${c.key}">
    <h3>${esc(c.label)} <span class="tag ${c.req ? 'req' : ''}">${esc(c.tag)}</span></h3>
    <div class="hint">${esc(c.hint)}</div>
    <label class="btn small pick">＋ Add files<input type="file" multiple accept="${ACCEPT}"></label>
    <div class="files"></div></div>`).join('');
  cats.forEach((c) => {
    store[c.key] = store[c.key] || [];
    const sec = container.querySelector(`[data-cat="${c.key}"]`);
    const inp = sec.querySelector('input[type=file]');
    inp.onchange = () => {
      for (const file of inp.files) {
        const ext = extOf(file.name);
        if (!EXT_MIME[ext]) { toast(`${file.name}: file type not allowed`, true); continue; }
        if (file.size > MAX_FILE) { toast(`${file.name}: file is larger than 25 MB`, true); continue; }
        if (file.size === 0) { toast(`${file.name}: file is empty`, true); continue; }
        store[c.key].push({ id: uuid(), file, ext, mime: EXT_MIME[ext], url: URL.createObjectURL(file), progress: 0 });
      }
      inp.value = '';
      drawFiles(sec, store[c.key]);
    };
    drawFiles(sec, store[c.key]);
  });
}
function drawFiles(sec, list) {
  const box = sec.querySelector('.files');
  box.innerHTML = list.map((f) => `<div class="fitem" data-id="${f.id}">
    <div class="thumb">${f.mime.startsWith('image/') ? `<img src="${f.url}" alt="">` : `<span class="ico">${fileIcon(f.mime)}</span>`}</div>
    ${f.mime.startsWith('audio/') ? `<audio controls preload="none" src="${f.url}"></audio>` : ''}
    <div class="meta">${esc(f.file.name)}<br><span class="muted">${fmtSize(f.file.size)}</span></div>
    <div class="prog"><i style="width:${Math.round(f.progress * 100)}%"></i></div>
    <button type="button" class="rm" title="Remove">✕</button></div>`).join('');
  box.querySelectorAll('.fitem').forEach((el) => {
    const f = list.find((x) => x.id === el.dataset.id);
    el.querySelector('.rm').onclick = () => {
      URL.revokeObjectURL(f.url); list.splice(list.indexOf(f), 1); drawFiles(sec, list);
    };
    el.querySelector('.thumb').onclick = () => {
      if (f.mime.startsWith('image/')) lightbox(f.url, f.file.name); else window.open(f.url, '_blank');
    };
  });
}
function setLocked(container, locked) {
  container.querySelectorAll('.rm, .pick').forEach((b) => { b.style.display = locked ? 'none' : ''; });
}

// Upload one file with real progress (XHR to Supabase Storage)
async function uploadFile(path, f) {
  const { data: { session } } = await sb.auth.getSession();
  const bearer = session ? session.access_token : SUPABASE_ANON_KEY;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${SUPABASE_URL}/storage/v1/object/evidence/${path}`);
    xhr.setRequestHeader('Authorization', `Bearer ${bearer}`);
    xhr.setRequestHeader('apikey', SUPABASE_ANON_KEY);
    xhr.setRequestHeader('Content-Type', f.mime);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      f.progress = e.loaded / e.total;
      const bar = document.querySelector(`.fitem[data-id="${f.id}"] .prog i`);
      if (bar) bar.style.width = Math.round(f.progress * 100) + '%';
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) { f.progress = 1; resolve(); return; }
      let m = `Upload failed (${xhr.status})`;
      try { m = JSON.parse(xhr.responseText).message || m; } catch { /* keep default */ }
      reject(new Error(`${f.file.name}: ${m}`));
    };
    xhr.onerror = () => reject(new Error(`${f.file.name}: network error during upload`));
    xhr.send(f.file);
  });
}
async function uploadAll(store, reqId, round) {
  const out = [];
  for (const [cat, list] of Object.entries(store)) {
    for (const f of list) {
      const safe = f.file.name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60) || 'file';
      const path = `intake/${reqId}/r${round}/${cat}/${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${safe}.${f.ext}`;
      await uploadFile(path, f);
      out.push({ category: cat, path, file_name: f.file.name, mime_type: f.mime, size_bytes: f.file.size });
    }
  }
  return out;
}

// ---------------------------------------------------------------- CSC: new request
function viewNew() {
  const main = publicShell('new', `<h1>New Retag Request</h1>
  <form id="nf" novalidate>
    <div class="card"><h2>CSC Information</h2>
      <label class="f">CSC Name <span class="req">*</span></label><input type="text" id="csc" maxlength="80" placeholder="Your name" autocomplete="name" required>
    </div>
    <div class="card"><h2>Customer &amp; Show Up Information</h2><div class="grid2">
      <div><label class="f">Show Up Date <span class="req">*</span></label><input type="date" id="sud" required max="${myDate(new Date().toISOString())}"></div>
      <div><label class="f">Show Up Outlet <span class="req">*</span></label><select id="out" required><option value="">Select outlet</option>${OUTLETS.map((o) => `<option>${o}</option>`).join('')}</select></div>
      <div><label class="f">Customer Name <span class="req">*</span></label><input type="text" id="cn" required maxlength="120" autocomplete="off"></div>
      <div><label class="f">Customer Contact Number <span class="req">*</span></label><input type="tel" id="cc" required maxlength="30" placeholder="e.g. 012-345 6789" autocomplete="off"></div>
    </div>
    <div style="margin-top:14px"><label class="f">Reason of Retag <span class="req">*</span></label><textarea id="rs" required maxlength="3000"></textarea></div></div>
    <div class="card"><h2>Proof of Communication</h2>
      <div class="notice info">${esc(PROOF_TEXT)}</div>
      <p class="small muted">Allowed: JPG, JPEG, PNG, WEBP, PDF, MP3, M4A, OGG, OPUS, WAV · max 25 MB per file · multiple files per section.</p>
      <div id="ups"></div></div>
    <div class="card">
      <label class="check"><input type="checkbox" id="conf"> <span>I confirm that the information and evidence provided are true, accurate and complete to the best of my knowledge.</span></label>
      <div id="ferr"></div>
      <div style="height:12px"></div><button class="btn primary block" id="sb">Submit Retag Request</button>
    </div>
  </form>`, true);

  const store = {};
  const ups = main.querySelector('#ups');
  filePicker(ups, CATS.filter((c) => c.key === 'other'), store);
  const $ = (id) => main.querySelector('#' + id);

  try { const last = localStorage.getItem('retag_csc_name'); if (last) $('csc').value = last; } catch { /* ignore */ }

  $('nf').onsubmit = async (e) => {
    e.preventDefault();
    const errs = [];
    const v = { k: $('csc').value.trim(), d: $('sud').value, o: $('out').value, n: $('cn').value.trim(), c: $('cc').value.trim(), r: $('rs').value.trim() };
    if (!v.k) errs.push('CSC Name is required.');
    if (!v.d) errs.push('Show Up Date is required.');
    if (!v.o) errs.push('Show Up Outlet is required.');
    if (!v.n) errs.push('Customer Name is required.');
    if (normContact(v.c).length < 9) errs.push('Customer Contact Number looks invalid.');
    if (!v.r) errs.push('Reason of Retag is required.');
    if (!Object.values(store).flat().length) errs.push('Please upload at least one supporting file.');
    if (!$('conf').checked) errs.push('Please tick the confirmation checkbox.');
    if (errs.length) { $('ferr').innerHTML = `<div class="notice err">${errs.map(esc).join('<br>')}</div>`; return; }
    $('ferr').innerHTML = '';
    const btn = $('sb'); btn.disabled = true; setLocked(ups, true);
    const reqId = uuid();
    try {
      btn.textContent = 'Uploading files…';
      const files = await uploadAll(store, reqId, 1);
      btn.textContent = 'Saving request…';
      try { localStorage.setItem('retag_csc_name', v.k); } catch { /* ignore */ }
      const { data, error } = await sb.rpc('public_submit_retag', {
        p_id: reqId, p_csc_name: v.k, p_show_up_date: v.d, p_outlet: v.o, p_customer_name: v.n,
        p_customer_contact: v.c, p_reason: v.r, p_files: files, p_confirmed: true,
      });
      if (error) throw error;
      Object.values(store).flat().forEach((f) => URL.revokeObjectURL(f.url));
      main.innerHTML = `<div class="card" style="text-align:center;padding:40px">
        <div style="font-size:44px">✅</div><h1>Successfully submitted</h1>
        <p class="muted">Thank you. Management will review your request.</p>
        <button class="btn yellow" id="another" style="margin-top:10px">Submit another request</button></div>`;
      main.querySelector('#another').onclick = () => viewNew();
    } catch (err) {
      $('ferr').innerHTML = `<div class="notice err">${esc(errMsg(err))}<br><span class="small">Nothing was submitted. Please try again.</span></div>`;
      btn.disabled = false; btn.textContent = 'Submit Retag Request'; setLocked(ups, false);
      Object.values(store).flat().forEach((f) => { f.progress = 0; });
      main.querySelectorAll('.prog i').forEach((i) => { i.style.width = '0'; });
    }
  };
}

// ---------------------------------------------------------------- CSC: my submissions
async function fetchAll(query) {
  const out = []; const size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await query().range(from, from + size - 1);
    if (error) throw error;
    out.push(...data);
    if (data.length < size) break;
  }
  return out;
}
const LIST_COLS = 'id,request_no,submitted_at,csc_name,csc_email,customer_name,customer_contact,contact_normalized,show_up_date,outlet,reason,approval_status,reviewed_by_name,reviewed_at,latest_remark,completion_status,duplicate_flag,last_resubmitted_at';

// ---------------------------------------------------------------- request detail (CSC + managers)
async function viewRequest(id) {
  const back = ['#/dashboard', 'dashboard'];
  const main = shell(back[1], '<div class="empty">Loading…</div>');
  const [{ data: r, error }, { data: files }, { data: events }] = await Promise.all([
    sb.from('retag_requests').select('*').eq('id', id).maybeSingle(),
    sb.from('evidence_files').select('*').eq('request_id', id).order('uploaded_at'),
    sb.from('request_events').select('*').eq('request_id', id).order('created_at'),
  ]);
  if (error || !r) { main.innerHTML = `<div class="notice err">Request not found or you don't have access to it.</div><a class="btn" href="${back[0]}">← Back</a>`; return; }

  // secure, time-limited links (10 minutes)
  const urls = {};
  if (files?.length) {
    const { data: signed } = await sb.storage.from('evidence').createSignedUrls(files.map((f) => f.storage_path), 3600);
    (signed || []).forEach((s) => { if (s.signedUrl) urls[s.path] = s.signedUrl; });
  }
  let related = [];
  if (isManager() && r.duplicate_flag) {
    const { data } = await sb.from('retag_requests').select('id,request_no,csc_name,customer_name,outlet,submitted_at,approval_status')
      .eq('contact_normalized', r.contact_normalized).eq('show_up_date', r.show_up_date).neq('id', r.id);
    related = data || [];
  }

  const rounds = [...new Set((files || []).map((f) => f.round))].sort((a, b) => a - b);
  const evidenceHTML = rounds.length ? rounds.map((rd) => `<div class="round-h">${rd === 1 ? 'Original submission' : `Additional evidence — round ${rd}`}</div>
    ${CATS.map((c) => {
      const fs = files.filter((f) => f.round === rd && f.category === c.key);
      if (!fs.length) return '';
      return `<div style="margin-bottom:10px"><div class="small" style="font-weight:600">${esc(c.label)}</div>
        <div class="files">${fs.map((f) => {
          const u = urls[f.storage_path] || '';
          const img = f.mime_type.startsWith('image/');
          const aud = f.mime_type.startsWith('audio/');
          return `<div class="fitem"><div class="thumb" data-u="${esc(u)}" data-p="${esc(f.storage_path)}" data-img="${img ? 1 : 0}" data-n="${esc(f.file_name)}">
            ${img && u ? `<img src="${esc(u)}" alt="" loading="lazy">` : `<span class="ico">${fileIcon(f.mime_type)}</span>`}</div>
            ${aud && u ? `<audio controls preload="none" src="${esc(u)}"></audio>` : ''}
            <div class="meta">${esc(f.file_name)}<br><span class="muted">${fmtSize(f.size_bytes)} · <a href="#" class="openf" data-p="${esc(f.storage_path)}" data-img="${img ? 1 : 0}" data-n="${esc(f.file_name)}">open</a></span></div></div>`;
        }).join('')}</div></div>`;
    }).join('')}`).join('') : '<p class="muted">No files.</p>';

  const evLabel = { submitted: 'Submitted', resubmitted: 'Additional information submitted', approved: 'Approved', rejected: 'Rejected',
    need_info: 'More information requested', duplicate_flagged: 'Flagged as possible duplicate',
    completion_completed: 'Retag marked Completed', completion_not_completed: 'Retag marked Not Completed' };
  const timeline = `<ul class="timeline">${(events || []).map((e) => `<li class="${esc(e.event_type)} ${e.event_type === 'duplicate_flagged' ? 'dup' : ''}">
    <b>${esc(evLabel[e.event_type] || e.event_type)}</b> <span class="muted small">by ${esc(e.actor_name)}</span>
    <div class="when">${fmtDT(e.created_at)}${e.round > 1 ? ` · round ${e.round}` : ''}</div>
    ${e.remark ? `<div class="rm">${esc(e.remark)}</div>` : ''}</li>`).join('')}</ul>`;

  const canReview = state.me.can_approve && isManager() && r.approval_status === 'pending';
  const canComplete = false;
  const cscCanAdd = false;

  const lastAsk = [...(events || [])].reverse().find((e) => e.event_type === 'need_info');

  main.innerHTML = `<div class="row" style="margin-bottom:8px"><a class="btn small ghost" href="${back[0]}">← Back</a></div>
  <div class="row"><h1 style="margin:0;font-size:22px" class="mono">${esc(r.request_no)}</h1>${badge(r.approval_status)}
    ${r.duplicate_flag && isManager() ? '<span class="badge flag">⚠ Possible duplicate</span>' : ''}</div>
  <p class="muted small">Submitted ${fmtDT(r.submitted_at)}${r.last_resubmitted_at ? ` · Last resubmitted ${fmtDT(r.last_resubmitted_at)}` : ''}</p>
  <div class="detail"><div>
    ${cscCanAdd ? `<div class="notice blue"><b>More information requested:</b><br>${esc(lastAsk?.remark || r.latest_remark || '')}</div>
      <div class="card" id="addinfo"><h2>Provide Additional Information</h2>
        <label class="f">Clarification</label><textarea id="note" maxlength="3000" placeholder="Explain what you are adding…"></textarea>
        <div style="height:10px"></div><div id="ups2"></div><div id="aerr"></div>
        <button class="btn primary block" id="resub">Submit Additional Information</button></div>` : ''}
    ${r.approval_status === 'rejected' && !isManager() ? `<div class="notice err"><b>Rejection reason:</b><br>${esc(r.latest_remark || '')}</div>` : ''}
    ${related.length ? `<div class="card" style="border-color:#f1df8a"><h2>⚠ Related requests (same contact &amp; show up date)</h2>
      <div class="tablewrap"><table class="t"><thead><tr><th>Request ID</th><th>CSC</th><th>Customer</th><th>Outlet</th><th>Submitted</th><th>Status</th></tr></thead><tbody>
      ${related.map((x) => `<tr><td class="mono"><a href="#/request/${x.id}">${esc(x.request_no)}</a></td><td>${esc(x.csc_name)}</td><td>${esc(x.customer_name)}</td><td>${esc(x.outlet)}</td><td class="nowrap">${fmtDT(x.submitted_at)}</td><td>${badge(x.approval_status)}</td></tr>`).join('')}
      </tbody></table></div></div>` : ''}
    <div class="card"><h2>CSC Information</h2><dl class="kv"><dt>CSC Name</dt><dd>${esc(r.csc_name)}</dd><dt>CSC Email</dt><dd>${esc(r.csc_email)}</dd></dl></div>
    <div class="card"><h2>Customer &amp; Show Up Information</h2><dl class="kv">
      <dt>Customer Name</dt><dd>${esc(r.customer_name)}</dd>
      <dt>Contact Number</dt><dd>${esc(r.customer_contact)}</dd>
      <dt>Show Up Date</dt><dd>${fmtD(r.show_up_date)}</dd>
      <dt>Show Up Outlet</dt><dd>${esc(r.outlet)}</dd>
      <dt>Reason of Retag</dt><dd>${esc(r.reason)}</dd></dl></div>
    <div class="card"><h2>Supporting Evidence</h2>${evidenceHTML}</div>
  </div><div>
    ${canReview || canComplete ? `<div class="card actions"><h2>Actions</h2>
      ${canReview ? `<button class="btn green" data-act="approved">✓ Approve</button>
        <button class="btn red" data-act="rejected">✕ Reject</button>
` : ''}
      ${canComplete ? `<div class="small muted" style="margin:8px 0 6px">Retag Completion Status</div>
        ${r.completion_status === 'completed'
          ? `<button class="btn" data-comp="not_completed">Mark as Not Completed</button>`
          : `<button class="btn yellow" data-comp="completed">Mark Retag Completed</button>`}` : ''}
    </div>` : ''}
    <div class="card"><h2>Review</h2><dl class="kv" style="grid-template-columns:110px 1fr">
      <dt>Status</dt><dd>${badge(r.approval_status)}</dd>
      <dt>Reviewed by</dt><dd>${esc(r.reviewed_by_name || '—')}</dd>
      <dt>Review date</dt><dd>${fmtDT(r.reviewed_at) || '—'}</dd>
      <dt>Remarks</dt><dd>${esc(r.latest_remark || '—')}</dd></dl></div>
    <div class="card"><h2>Timeline &amp; Remarks</h2>${timeline}</div>
  </div></div>`;

  main.querySelectorAll('.thumb[data-u]').forEach((t) => {
    t.onclick = () => openEvidence(t);
  });

  main.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = () => reviewDialog(r, b.dataset.act);
  });
  main.querySelectorAll('[data-comp]').forEach((b) => {
    b.onclick = () => confirmDialog({
      title: b.dataset.comp === 'completed' ? 'Mark retag as Completed?' : 'Mark retag as Not Completed?',
      body: `Request ${r.request_no}`, okText: 'Confirm', okClass: 'primary',
      onOk: async () => {
        const { error } = await sb.rpc('set_completion', { p_id: r.id, p_status: b.dataset.comp });
        if (error) throw error;
        toast('Completion status updated'); viewRequest(r.id);
      },
    });
  });

  if (cscCanAdd) {
    const store = {};
    const ups2 = main.querySelector('#ups2');
    filePicker(ups2, CATS.map((c) => ({ ...c, req: false, tag: 'Optional' })), store);
    main.querySelector('#resub').onclick = async () => {
      const note = main.querySelector('#note').value.trim();
      const count = Object.values(store).flat().length;
      const aerr = main.querySelector('#aerr');
      if (!note && !count) { aerr.innerHTML = '<div class="notice err">Please add a clarification or upload at least one file.</div>'; return; }
      const btn = main.querySelector('#resub'); btn.disabled = true; setLocked(ups2, true); aerr.innerHTML = '';
      try {
        btn.textContent = 'Uploading…';
        const filesMeta = await uploadAll(store, r.id, r.round + 1);
        btn.textContent = 'Saving…';
        const { error: e2 } = await sb.rpc('resubmit_more_info', { p_id: r.id, p_note: note, p_files: filesMeta });
        if (e2) throw e2;
        toast('Additional information submitted — request is back to Pending Approval');
        viewRequest(r.id);
      } catch (err) {
        aerr.innerHTML = `<div class="notice err">${esc(errMsg(err))}</div>`;
        btn.disabled = false; btn.textContent = 'Submit Additional Information'; setLocked(ups2, false);
      }
    };
  }
}

function reviewDialog(r, act) {
  const cfg = {
    approved: { title: 'Approve this retag request?', ok: 'Approve', cls: 'green', label: 'Remarks (optional)', req: false },
    rejected: { title: 'Reject this retag request?', ok: 'Reject', cls: 'red', label: 'Rejection reason (required)', req: true },
    need_info: { title: 'Request more information', ok: 'Send request', cls: 'blue', label: 'What information or evidence is missing? (required)', req: true },
  }[act];
  confirmDialog({
    title: cfg.title, body: `Request ${r.request_no} · ${r.csc_name}`, okText: cfg.ok, okClass: cfg.cls,
    textarea: { label: cfg.label, required: cfg.req },
    onOk: async (remark) => {
      const { error } = await sb.rpc('review_request', { p_id: r.id, p_decision: act, p_remark: remark });
      if (error) throw error;
      toast(`${STATUS[act]} — the CSC will be notified`);
      viewRequest(r.id);
    },
  });
}

function confirmDialog({ title, body, okText, okClass, textarea, onOk }) {
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal" role="dialog" aria-modal="true"><h2>${esc(title)}</h2><p class="muted small">${esc(body)}</p>
    ${textarea ? `<label class="f">${esc(textarea.label)}</label>${textarea.password ? '<input type="password" id="dlg-t" autocomplete="new-password">' : '<textarea id="dlg-t" maxlength="3000"></textarea>'}` : ''}
    <div id="dlg-e"></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn ghost" id="dlg-c">Cancel</button>
    <button class="btn ${okClass}" id="dlg-ok">${esc(okText)}</button></div></div>`;
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.querySelector('#dlg-c').onclick = close;
  ov.onclick = (e) => { if (e.target === ov) close(); };
  ov.querySelector('#dlg-ok').onclick = async () => {
    const t = textarea ? (textarea.password ? ov.querySelector('#dlg-t').value : ov.querySelector('#dlg-t').value.trim()) : '';
    if (textarea?.required && !t) { ov.querySelector('#dlg-e').innerHTML = '<div class="notice err">This field is required.</div>'; return; }
    const b = ov.querySelector('#dlg-ok'); b.disabled = true;
    try { await onOk(t); close(); } catch (e) {
      ov.querySelector('#dlg-e').innerHTML = `<div class="notice err">${esc(errMsg(e))}</div>`; b.disabled = false;
    }
  };
  if (textarea) ov.querySelector('#dlg-t').focus();
}

function lightbox(url, name) {
  const ov = document.createElement('div');
  ov.className = 'overlay lightbox';
  ov.innerHTML = `<img src="${esc(url)}" alt=""><button class="x" aria-label="Close">✕</button><div class="cap">${esc(name || '')}</div>`;
  document.body.appendChild(ov);
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  ov.onclick = (e) => { if (e.target.tagName !== 'IMG') close(); };
}

// ---------------------------------------------------------------- manager dashboard
async function viewDashboard() {
  const main = shell('dashboard', '<div class="empty">Loading…</div>');
  let rows;
  try {
    rows = await fetchAll(() => sb.from('retag_requests').select(LIST_COLS).order('submitted_at', { ascending: false }));
  } catch (e) { main.innerHTML = `<div class="notice err">${esc(errMsg(e))}</div>`; return; }

  const f = state.dash || { q: '', csc: '', outlet: '', status: '', comp: '', sFrom: '', sTo: '', bFrom: '', bTo: '' };
  state.dash = f;
  const cscs = [...new Set(rows.map((r) => r.csc_name))].sort();
  const count = (st) => rows.filter((r) => r.approval_status === st).length;

  main.innerHTML = `<div class="row"><h1 style="margin:0">Retag Requests</h1><span class="spacer"></span>
    <button class="btn small" id="refresh">↻ Refresh</button><button class="btn small primary" id="csv">⬇ Export CSV</button></div>
  <div style="height:14px"></div>
  <div class="sum">
    <button data-s="" class="${!f.status ? 'on' : ''}"><div class="n">${rows.length}</div><div class="l">Total Requests</div></button>
    <button data-s="pending" class="pend ${f.status === 'pending' ? 'on' : ''}"><div class="n">${count('pending')}</div><div class="l">Pending Approval</div></button>
    <button data-s="approved" class="appr ${f.status === 'approved' ? 'on' : ''}"><div class="n">${count('approved')}</div><div class="l">Approved</div></button>
    <button data-s="rejected" class="rej ${f.status === 'rejected' ? 'on' : ''}"><div class="n">${count('rejected')}</div><div class="l">Rejected</div></button>
  </div>
  <div class="card" style="padding:14px">
    <div class="filters">
      <div><label>Search</label><input type="search" id="q" placeholder="Customer name, contact or Request ID" value="${esc(f.q)}"></div>
      <div><label>CSC Name</label><select id="fcsc"><option value="">All CSCs</option>${cscs.map((c) => `<option ${c === f.csc ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
      <div><label>Outlet</label><select id="fout"><option value="">All outlets</option>${OUTLETS.map((o) => `<option ${o === f.outlet ? 'selected' : ''}>${o}</option>`).join('')}</select></div>
      <div><label>Approval Status</label><select id="fst"><option value="">All</option>${Object.entries(STATUS).filter(([k]) => k !== 'need_info').map(([k, v]) => `<option value="${k}" ${k === f.status ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
    </div>
    <div class="filters" style="grid-template-columns:1fr 1fr auto;margin:0">
      <div><label>Show Up Date</label><div class="dr"><input type="date" id="sF" value="${f.sFrom}"><span>to</span><input type="date" id="sT" value="${f.sTo}"></div></div>
      <div><label>Submission Date</label><div class="dr"><input type="date" id="bF" value="${f.bFrom}"><span>to</span><input type="date" id="bT" value="${f.bTo}"></div></div>
      <div style="align-self:end"><button class="btn small ghost" id="clr">Clear filters</button></div>
    </div>
  </div>
  <div class="small muted" id="cnt" style="margin-bottom:6px"></div>
  <div class="tablewrap" id="tbl"></div>`;

  const $ = (id) => main.querySelector('#' + id);
  const filtered = () => {
    const q = f.q.trim().toLowerCase();
    const qd = /^[\d\s+()-]{4,}$/.test(q) ? normContact(q).replace(/^0/, '') : '';
    return rows.filter((r) => {
      if (q && !(r.customer_name.toLowerCase().includes(q) || r.request_no.toLowerCase().includes(q)
        || r.customer_contact.toLowerCase().includes(q) || (qd && r.contact_normalized.includes(qd)))) return false;
      if (f.csc && r.csc_name !== f.csc) return false;
      if (f.outlet && r.outlet !== f.outlet) return false;
      if (f.status && r.approval_status !== f.status) return false;
      if (f.comp && r.completion_status !== f.comp) return false;
      if (f.sFrom && r.show_up_date < f.sFrom) return false;
      if (f.sTo && r.show_up_date > f.sTo) return false;
      const sd = myDate(r.submitted_at);
      if (f.bFrom && sd < f.bFrom) return false;
      if (f.bTo && sd > f.bTo) return false;
      return true;
    }).sort((a, b) => (a.approval_status === 'pending' ? 0 : 1) - (b.approval_status === 'pending' ? 0 : 1)
      || (b.submitted_at > a.submitted_at ? 1 : -1));
  };
  const draw = () => {
    const list = filtered();
    $('cnt').textContent = `Showing ${list.length} of ${rows.length} requests · pending first, then latest submissions`;
    $('tbl').innerHTML = list.length ? `<table class="t cards"><thead><tr>
      <th>Request ID</th><th>Submitted</th><th>CSC Name</th><th>Customer Name</th><th>Customer Contact</th><th>Show Up Date</th>
      <th>Outlet</th><th>Reason of Retag</th><th>Approval Status</th><th>Reviewed By</th><th>Review Date</th><th>Remarks</th><th>Action</th></tr></thead><tbody>
      ${list.map((r) => `<tr>
        <td data-l="Request ID" class="mono nowrap">${esc(r.request_no)}${r.duplicate_flag ? ' <span class="badge flag" title="Possible duplicate">⚠</span>' : ''}</td>
        <td data-l="Submitted" class="nowrap">${fmtDT(r.submitted_at)}</td>
        <td data-l="CSC">${esc(r.csc_name)}</td>
        <td data-l="Customer">${esc(r.customer_name)}</td>
        <td data-l="Contact" class="nowrap">${esc(r.customer_contact)}</td>
        <td data-l="Show Up Date" class="nowrap">${fmtD(r.show_up_date)}</td>
        <td data-l="Outlet">${esc(r.outlet)}</td>
        <td data-l="Reason" class="reason" title="${esc(r.reason)}">${esc(r.reason)}</td>
        <td data-l="Status">${badge(r.approval_status)}</td>
        <td data-l="Reviewed By">${esc(r.reviewed_by_name || '—')}</td>
        <td data-l="Review Date" class="nowrap">${fmtDT(r.reviewed_at) || '—'}</td>
        <td data-l="Remarks" class="reason" title="${esc(r.latest_remark)}">${esc(r.latest_remark || '—')}</td>
        <td data-l=""><button type="button" class="btn small ${r.approval_status === 'pending' ? 'primary' : ''} rv" data-id="${r.id}">Review</button></td>
      </tr>`).join('')}</tbody></table>` : '<div class="empty">No requests match these filters.</div>';
    $('tbl').querySelectorAll('.rv').forEach((b) => { b.onclick = () => openReview(b.dataset.id); });
  };
  const bind = (id, key, ev = 'change') => { $(id).addEventListener(ev, () => { f[key] = $(id).value; draw(); syncCards(); }); };
  const syncCards = () => main.querySelectorAll('.sum button').forEach((b) => b.classList.toggle('on', b.dataset.s === f.status));
  bind('q', 'q', 'input'); bind('fcsc', 'csc'); bind('fout', 'outlet'); bind('fst', 'status');
  bind('sF', 'sFrom'); bind('sT', 'sTo'); bind('bF', 'bFrom'); bind('bT', 'bTo');
  main.querySelectorAll('.sum button').forEach((b) => { b.onclick = () => { f.status = b.dataset.s; $('fst').value = f.status; draw(); syncCards(); }; });
  $('clr').onclick = () => { state.dash = null; viewDashboard(); };
  $('refresh').onclick = () => viewDashboard();
  $('csv').onclick = () => exportCSV(filtered());
  draw();
}

function exportCSV(list) {
  const cols = [
    ['Request ID', (r) => r.request_no], ['Submission Date', (r) => fmtDT(r.submitted_at)], ['CSC Name', (r) => r.csc_name],
    ['CSC Email', (r) => r.csc_email], ['Customer Name', (r) => r.customer_name], ['Customer Contact', (r) => r.customer_contact],
    ['Show Up Date', (r) => r.show_up_date], ['Show Up Outlet', (r) => r.outlet], ['Reason of Retag', (r) => r.reason],
    ['Approval Status', (r) => STATUS[r.approval_status]], ['Reviewed By', (r) => r.reviewed_by_name], ['Review Date', (r) => fmtDT(r.reviewed_at)],
    ['Reviewer Remarks', (r) => r.latest_remark],
    ['Possible Duplicate', (r) => (r.duplicate_flag ? 'Yes' : 'No')],
  ];
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const csv = '﻿' + [cols.map((c) => cell(c[0])).join(','), ...list.map((r) => cols.map((c) => cell(c[1](r))).join(','))].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `retag-requests-${myDate(new Date().toISOString())}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  toast(`Exported ${list.length} records`);
}

// ---------------------------------------------------------------- admin: user access
async function viewUsers() {
  const main = shell('users', '<div class="empty">Loading…</div>');
  const { data: users, error } = await sb.from('app_users').select('*').order('role').order('full_name');
  if (error) { main.innerHTML = `<div class="notice err">${esc(errMsg(error))}</div>`; return; }
  const { data: creds } = await sb.rpc('admin_credential_status');
  const cred = Object.fromEntries((creds || []).map((c) => [c.email, c]));
  const credCell = (u) => {
    const c = cred[u.email];
    if (u.role === 'csc') return '<span class="muted small">No login needed</span>';
    const what = 'password';
    if (!c || !c.has_secret) return `<span class="badge st-pending">No ${what}</span>`;
    if (c.locked_until && new Date(c.locked_until) > new Date()) return `<span class="badge st-rejected">Locked</span> <button class="btn small unlock">Unlock</button>`;
    return `<span class="badge st-approved">Set</span>`;
  };
  main.innerHTML = `<h1>User Access</h1>
  <p class="sub">Active CSCs appear in the name list on the submission form. Managers log in with a password — use "New password" to set or reset one. Changes take effect immediately and are recorded in the audit log.</p>
  <div class="card"><h2>Add user</h2>
    <div class="filters" style="grid-template-columns:2fr 2fr 1fr auto auto;align-items:end">
      <div><label>Email</label><input type="email" id="ne" placeholder="name@example.com"></div>
      <div><label>Full name</label><input type="text" id="nn"></div>
      <div><label>Role</label><select id="nr"><option value="csc">CSC</option><option value="approver">Approver</option><option value="admin">Admin</option></select></div>
      <label class="check small"><input type="checkbox" id="na"> Can approve</label>
      
      <button class="btn primary" id="add">Add</button>
    </div><div id="uerr"></div></div>
  <div class="tablewrap"><table class="t cards"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Can approve</th><th>Active</th><th>Login</th><th></th></tr></thead><tbody>
  ${users.map((u) => `<tr data-e="${esc(u.email)}">
    <td data-l="Name"><input type="text" class="un" value="${esc(u.full_name)}"></td>
    <td data-l="Email" class="small">${esc(u.email)}</td>
    <td data-l="Role"><select class="ur">${['csc', 'approver', 'admin'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${roleName(r)}</option>`).join('')}</select></td>
    <td data-l="Can approve"><input type="checkbox" class="ua" ${u.can_approve ? 'checked' : ''}></td>
    <td data-l="Active"><input type="checkbox" class="uact" ${u.active ? 'checked' : ''} ${u.email === state.me.email ? 'disabled title="You cannot deactivate yourself"' : ''}></td>
    <td data-l="Login" class="nowrap">${credCell(u)}</td>
    <td data-l="" class="nowrap"><button class="btn small save">Save</button>
      ${u.role === 'csc' ? '' : '<button class="btn small yellow issue">New password</button>'}</td></tr>`).join('')}
  </tbody></table></div>
  <p class="small muted">"Can approve" is only effective for Approver/Admin roles.</p>`;

  main.querySelector('#add').onclick = async () => {
    const email = main.querySelector('#ne').value.trim().toLowerCase();
    const full_name = main.querySelector('#nn').value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !full_name) {
      main.querySelector('#uerr').innerHTML = '<div class="notice err">Please enter a valid email and full name.</div>'; return;
    }
    const { error: e } = await sb.from('app_users').insert({ email, full_name, role: main.querySelector('#nr').value,
      can_approve: main.querySelector('#na').checked, });
    if (e) { main.querySelector('#uerr').innerHTML = `<div class="notice err">${esc(/duplicate/i.test(e.message) ? 'This email already exists.' : errMsg(e))}</div>`; return; }
    toast('User added — they can now log in with this email'); viewUsers();
  };
  main.querySelectorAll('tr[data-e]').forEach((tr) => {
    tr.querySelector('.save').onclick = async () => {
      const upd = { full_name: tr.querySelector('.un').value.trim(), role: tr.querySelector('.ur').value,
        can_approve: tr.querySelector('.ua').checked, active: tr.querySelector('.uact').checked };
      if (tr.dataset.e === state.me.email && upd.role !== 'admin') { toast('You cannot remove your own admin role', true); return; }
      const { error: e } = await sb.from('app_users').update(upd).eq('email', tr.dataset.e);
      if (e) toast(errMsg(e), true); else { toast('Saved'); viewUsers(); }
    };
    const unlock = tr.querySelector('.unlock');
    if (unlock) unlock.onclick = async () => {
      const { error: e } = await sb.rpc('admin_unlock', { p_email: tr.dataset.e });
      if (e) toast(errMsg(e), true); else { toast('Unlocked'); viewUsers(); }
    };
    const issue = tr.querySelector('.issue');
    if (issue) issue.onclick = () => {
      const name = tr.querySelector('.un').value;
      const isCsc = tr.querySelector('.ur').value === 'csc';
      confirmDialog({
        title: `${isCsc ? 'New PIN' : 'New password'} for ${name}?`,
        body: 'The old one will stop working immediately.', okText: 'Generate', okClass: 'primary',
        onOk: async () => {
          const { data, error: e } = await sb.rpc('admin_issue_secret', { p_email: tr.dataset.e });
          if (e) throw e;
          showSecret(name, isCsc, data);
        },
      });
    };
  });
}

function showSecret(name, isCsc, secret) {
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal"><h2>${isCsc ? 'PIN' : 'Password'} for ${esc(name)}</h2>
    <p class="small muted">Give this to ${esc(name)} privately. It is shown <b>only once</b> — it cannot be viewed again.</p>
    <div class="mono" style="font-size:30px;font-weight:700;letter-spacing:4px;text-align:center;background:#f6f6f6;border-radius:8px;padding:14px;margin:10px 0">${esc(secret)}</div>
    ${isCsc ? '' : '<p class="small muted">They can change it after logging in (Change password).</p>'}
    <div class="row" style="justify-content:flex-end"><button class="btn primary" id="sx">Done</button></div></div>`;
  document.body.appendChild(ov);
  ov.querySelector('#sx').onclick = () => { ov.remove(); viewUsers(); };
}

// ---------------------------------------------------------------- review side panel (on the dashboard)
async function openReview(id) {
  document.querySelector('.panel-wrap')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'panel-wrap';
  wrap.innerHTML = '<div class="panel"><div class="empty">Loading…</div></div>';
  document.body.appendChild(wrap);
  document.body.style.overflow = 'hidden';
  const close = () => { wrap.remove(); document.body.style.overflow = ''; document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('.lightbox')) close(); };
  document.addEventListener('keydown', onKey);
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  const panel = wrap.querySelector('.panel');

  const [{ data: r, error }, { data: files }] = await Promise.all([
    sb.from('retag_requests').select('*').eq('id', id).maybeSingle(),
    sb.from('evidence_files').select('*').eq('request_id', id).order('uploaded_at'),
  ]);
  if (error || !r) { panel.innerHTML = '<div class="notice err">Request not found.</div>'; return; }
  const urls = {};
  if (files?.length) {
    const { data: signed } = await sb.storage.from('evidence').createSignedUrls(files.map((f) => f.storage_path), 3600);
    (signed || []).forEach((x) => { if (x.signedUrl) urls[x.path] = x.signedUrl; });
  }
  const canDecide = state.me.can_approve && r.approval_status === 'pending';
  const fileHTML = (files || []).map((f) => {
    const u = urls[f.storage_path] || '';
    const img = f.mime_type.startsWith('image/'), aud = f.mime_type.startsWith('audio/');
    return `<div class="fitem"><div class="thumb" data-u="${esc(u)}" data-p="${esc(f.storage_path)}" data-img="${img ? 1 : 0}" data-n="${esc(f.file_name)}">
      ${img && u ? `<img src="${esc(u)}" alt="" loading="lazy">` : `<span class="ico">${fileIcon(f.mime_type)}</span>`}</div>
      ${aud && u ? `<audio controls preload="none" src="${esc(u)}"></audio>` : ''}
      <div class="meta">${esc(f.file_name)}<br><span class="muted">${fmtSize(f.size_bytes)} · <a href="#" class="openf" data-p="${esc(f.storage_path)}" data-img="${img ? 1 : 0}" data-n="${esc(f.file_name)}">open</a></span></div></div>`;
  }).join('');

  panel.innerHTML = `<div class="panel-head"><div><div class="mono" style="font-weight:700;font-size:17px">${esc(r.request_no)}</div>
      <div class="small muted">Submitted ${fmtDT(r.submitted_at)}</div></div>
      <div class="row">${badge(r.approval_status)}<button class="btn small ghost" id="pclose" aria-label="Close">✕</button></div></div>
    <div class="panel-body">
      ${r.duplicate_flag ? '<div class="notice warn small">⚠ Another request has the same contact number and show up date.</div>' : ''}
      <dl class="kv">
        <dt>CSC Name</dt><dd>${esc(r.csc_name)}</dd>
        <dt>Customer Name</dt><dd>${esc(r.customer_name)}</dd>
        <dt>Contact Number</dt><dd>${esc(r.customer_contact)}</dd>
        <dt>Show Up Date</dt><dd>${fmtD(r.show_up_date)}</dd>
        <dt>Show Up Outlet</dt><dd>${esc(r.outlet)}</dd>
        <dt>Reason of Retag</dt><dd>${esc(r.reason)}</dd>
      </dl>
      <h2 style="margin-top:18px">Supporting Evidence <span class="small muted">(${(files || []).length})</span></h2>
      <div class="files">${fileHTML || '<p class="muted">No files.</p>'}</div>
    </div>
    <div class="panel-foot">
      ${canDecide ? `<label class="f">Remarks <span class="small muted">(required for Reject)</span></label>
        <textarea id="prm" maxlength="3000" style="min-height:70px"></textarea><div id="perr"></div>
        <div class="row" style="margin-top:10px"><button class="btn green" id="papp" style="flex:1">✓ Approve</button>
        <button class="btn red" id="prej" style="flex:1">✕ Reject</button></div>`
      : `<dl class="kv" style="grid-template-columns:110px 1fr">
          <dt>Status</dt><dd>${badge(r.approval_status)}</dd>
          <dt>Reviewed by</dt><dd>${esc(r.reviewed_by_name || '—')}</dd>
          <dt>Review date</dt><dd>${fmtDT(r.reviewed_at) || '—'}</dd>
          <dt>Remarks</dt><dd>${esc(r.latest_remark || '—')}</dd></dl>
        ${r.approval_status === 'pending' ? '<p class="small muted" style="margin:8px 0 0">Waiting for Catherine to approve or reject.</p>' : ''}`}
    </div>`;
  panel.querySelector('#pclose').onclick = close;
  panel.querySelectorAll('.thumb[data-u]').forEach((t) => {
    t.onclick = () => openEvidence(t);
  });
  if (!canDecide) return;
  const decide = async (decision, btn) => {
    const remark = panel.querySelector('#prm').value.trim();
    const perr = panel.querySelector('#perr');
    if (decision === 'rejected' && !remark) { perr.innerHTML = '<div class="notice err small">Please write the reason for rejecting.</div>'; return; }
    panel.querySelectorAll('.panel-foot .btn').forEach((b) => { b.disabled = true; });
    btn.textContent = 'Saving…';
    const { error: e } = await sb.rpc('review_request', { p_id: r.id, p_decision: decision, p_remark: remark });
    if (e) {
      perr.innerHTML = `<div class="notice err small">${esc(errMsg(e))}</div>`;
      panel.querySelectorAll('.panel-foot .btn').forEach((b) => { b.disabled = false; });
      btn.textContent = decision === 'approved' ? '✓ Approve' : '✕ Reject';
      return;
    }
    toast(`${r.request_no} ${decision === 'approved' ? 'approved' : 'rejected'}`);
    close();
    viewDashboard();
  };
  panel.querySelector('#papp').onclick = (e) => decide('approved', e.currentTarget);
  panel.querySelector('#prej').onclick = (e) => decide('rejected', e.currentTarget);
}

// Always get a fresh secure link when a file is opened (files never expire; only links do)
async function openEvidence(el) {
  const win = el.dataset.img === '1' ? null : window.open('', '_blank');
  const { data, error } = await sb.storage.from('evidence').createSignedUrl(el.dataset.p, 3600);
  if (error || !data?.signedUrl) { if (win) win.close(); toast('Could not open the file. Please try again.', true); return; }
  if (el.dataset.img === '1') lightbox(data.signedUrl, el.dataset.n);
  else win.location = data.signedUrl;
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('.openf');
  if (!a) return;
  e.preventDefault();
  openEvidence(a);
});
