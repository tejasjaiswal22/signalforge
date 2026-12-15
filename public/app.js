'use strict';
// SignalForge UI. Plain DOM, no build step. All data goes through textContent, never innerHTML.
const S = { user: null, status: null, seqs: [], mailboxes: [], q: '', stage: '' };

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}
const kids = (a) => a.flat(Infinity).filter((k) => k != null && k !== false);
const put = (el, ...a) => el.append(...kids(a));
const fill = (el, ...a) => el.replaceChildren(...kids(a));
const svgLogo = () => { const d = document.createElement('div'); d.innerHTML = '<svg viewBox="0 0 32 32"><path d="M9 20l5-8 4 5 5-9"/></svg>'; return d.firstChild; };

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json', 'x-sf': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch { d = t; }
  if (!r.ok) { if (r.status === 401 && S.user) { S.user = null; boot(); } throw new Error((d && d.error) || `Request failed (${r.status})`); }
  return d;
}
function toast(msg, bad) { const t = h('div', { class: `toast${bad ? ' err' : ''}` }, msg); $('#toasts').append(t); setTimeout(() => t.remove(), bad ? 7000 : 3500); }
const $ = (s, r = document) => r.querySelector(s);
const run = async (btn, fn, ok) => { if (btn) btn.disabled = true; try { const r = await fn(); if (ok) toast(typeof ok === 'function' ? ok(r) : ok); return r; } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; } };
const ago = (ms) => { if (!ms) return 'never'; const s = Math.round((Date.now() - ms) / 1000); if (s < 60) return 'just now'; if (s < 3600) return `${Math.round(s / 60)}m ago`; if (s < 86400) return `${Math.round(s / 3600)}h ago`; return `${Math.round(s / 86400)}d ago`; };
const field = (label, input) => h('div', { class: 'f' }, h('label', null, label), input);
const pill = (txt, cls) => h('span', { class: `pill ${cls || ''}` }, txt);
const scoreEl = (l) => h('span', { class: 'score' }, l.score, pill(l.tier, l.tier));
const STAGES = ['new', 'sequenced', 'contacted', 'replied', 'meeting', 'won', 'lost', 'unsubscribed'];

// ---------------- boot + auth ----------------
async function boot() {
  const app = $('#app'); app.replaceChildren();
  try { S.user = (await api('GET', '/api/me')).user; } catch { S.user = null; }
  if (!S.user) {
    try { await authScreen(); }
    catch (err) { put(app, h('div', { class: 'login' }, h('h1', null, 'SignalForge'), h('div', { class: 'notice err' }, err.message),
      h('button',{ class:'btn',onclick:boot },'Retry'))); }
    return;
  }
  const [status, seqs] = await Promise.all([api('GET', '/api/status'), api('GET', '/api/sequences')]);
  S.status = status; S.seqs = seqs;
  shell(); route();
}
async function authScreen() {
  const { needsSetup,setupTokenRequired,authMode,emailSignInReady } = await api('GET', '/api/bootstrap');
  if (authMode === 'email') return emailScreen(emailSignInReady);
  const email = h('input', { type: 'email', placeholder: 'you@company.com', autocomplete: 'username' });
  const pw = h('input', { type: 'password', placeholder: needsSetup ? 'At least 8 characters' : 'Password', autocomplete: needsSetup ? 'new-password' : 'current-password' });
  const name = h('input', { placeholder: 'Your name (used as sender name)' });
  const setup = h('input', { type:'password', placeholder:'SETUP_TOKEN from your hosting settings', autocomplete:'off' });
  const go = async (b) => { await run(b, async () => {
    await api('POST', needsSetup ? '/api/auth/register' : '/api/auth/login',
      { email:email.value, password:pw.value, name:name.value, ...(setupTokenRequired ? {setupToken:setup.value} : {}) });
    boot();
  }); };
  const btn = h('button', { class: 'btn pri', style: 'width:100%', onclick: (e) => go(e.target) }, needsSetup ? 'Create admin account' : 'Sign in');
  pw.addEventListener('keydown', (e) => e.key === 'Enter' && go(btn));
  put($('#app'), h('div', { class: 'login' }, h('div', { class: 'brand', style: 'padding-left:0' }, h('i', null, svgLogo()), 'SignalForge'),
    h('h1', null, needsSetup ? 'Set up your workspace' : 'Welcome back'),
    h('p', { class: 'sub' }, needsSetup ? 'The first account becomes the admin. Add teammates later in Settings.' : 'Sign in to your outbound workspace.'),
    h('div', { class: 'card' }, needsSetup && field('Name', name), field('Email', email), field('Password', pw), setupTokenRequired && field('Setup token', setup), btn)));
}

async function emailScreen(ready) {
  const content = h('div', { class: 'card' });
  const title = h('h1', null, 'Sign in to SignalForge');
  const desc = h('p', { class: 'sub' }, 'We’ll email you a secure sign-in link. No password needed.');
  fill($('#app'), h('div', { class: 'login' },
    h('div', { class: 'brand', style: 'padding-left:0' }, h('i', null, svgLogo()), 'SignalForge'),
    title, desc, content));
  if (!ready) {
    fill(content, h('p', { role:'alert' }, 'Email sign-in is temporarily unavailable. Contact your workspace admin.'));
    return;
  }
  const message = h('div', { role:'status', 'aria-live':'polite' });
  const name = h('input', { id:'signin-name', autocomplete:'name', maxlength:100, placeholder:'Your name' });
  const email = h('input', { id:'signin-email', type:'email', required:true, maxlength:254, autocomplete:'email', placeholder:'you@company.com' });
  const send = h('button', { class:'btn pri', style:'width:100%', type:'submit' }, 'Email me a sign-in link');
  const linkToken = new URLSearchParams(location.hash.slice(1)).get('sign-in');
  function showForm() {
    title.textContent = 'Sign in to SignalForge';
    desc.textContent = 'We’ll email you a secure sign-in link. No password needed.';
    const row = (label, el) => h('div', { class:'f' }, h('label', { for:el.id }, label), el);
    fill(content, h('form', { onsubmit:(e) => {
      e.preventDefault();
      run(send, async () => {
        await api('POST', '/api/auth/email/request', { name:name.value, email:email.value });
        message.textContent = 'If this email has access, a sign-in link is on its way. Check spam if you don’t see it. If you’re new, ask your workspace admin to add your email.';
      });
    } }, row('Name (optional)', name), row('Email', email), send, message));
  }
  if (!linkToken) { showForm(); return; }
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const account = await api('POST', '/api/auth/email/inspect', { token:linkToken });
    title.textContent = 'Confirm your sign-in';
    desc.textContent = 'Only continue if this is your email address.';
    const confirm = h('button', { class:'btn pri', type:'button', onclick:() => run(confirm, async () => {
      await api('POST', '/api/auth/email/confirm', { token:linkToken, email:account.email });
      await boot();
    }) }, 'Continue to SignalForge');
    fill(content, h('p', null, 'Signing in as ', h('b', null, account.email)), confirm,
      h('button', { class:'btn', type:'button', onclick:showForm }, 'Use a different email'));
  } catch (e) { message.textContent = e.message; showForm(); }
}

function shell() {
  const nav = [['dashboard', 'Dashboard'], ['leads', 'Leads'], ['accounts', 'Accounts'], ['deals', 'Deals'], ['discover', 'Discover'], ['queue', 'Queue'], ['sequences', 'Sequences'], ['activity', 'Activity'], ['settings', 'Settings']];
  $('#app').replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' }, h('div', { class: 'brand' }, h('i', null, svgLogo()), 'SignalForge'),
      h('nav', { class: 'nav' }, nav.map(([k, l]) => h('a', { href: `#/${k}`, 'data-k': k }, l, k === 'queue' ? h('span', { class: 'badge', id: 'qbadge', hidden: true }) : null))),
      h('div', { class: 'me' }, h('div', null, S.user.name || S.user.email), h('div', null, S.user.role), h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: async () => { await api('POST', '/api/auth/logout'); S.user = null; boot(); } }, 'Sign out'))),
    h('main', { class: 'main', id: 'main' })));
  window.onhashchange = route;
  api('GET', '/api/stats').then((s) => { const b = $('#qbadge'); if (b && s.queueDue) { b.textContent = s.queueDue; b.hidden = false; } }).catch(() => {});
}

const views = { dashboard, leads, accounts, deals, discover, queue, sequences, activity, settings };
function route() {
  const [, k = 'dashboard', qs] = location.hash.match(/^#\/([a-z]+)(?:\?(.*))?/) || [];
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('on', a.dataset.k === k));
  const main = $('#main'); if (!main) return; main.replaceChildren();
  (views[k] || dashboard)(main, new URLSearchParams(qs || '')).catch((e) => main.append(h('div', { class: 'notice err' }, e.message)));
}
const head = (title, sub, ...actions) => h('div', { class: 'head' }, h('div', null, h('h1', null, title), sub && h('div', { class: 'sub' }, sub)), h('div', { class: 'row' }, actions));

// ---------------- dashboard ----------------
async function dashboard(m) {
  const [s, act] = await Promise.all([api('GET', '/api/stats'), api('GET', '/api/activity')]);
  const st = S.status; const max = Math.max(1, ...Object.values(s.leadsByStage));
  put(m, head('Dashboard', 'Where your outbound stands, last 30 days.'),
    st.next.length > 1 || !st.mailboxes.length ? h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Get set up'),
      h('div', { class: 'grid' }, st.next.map((n) => h('div', { class: 'row' }, pill('todo', 'warn'), n)))) : null,
    h('div', { class: 'grid g4' }, [[s.total, 'Leads'], [s.tierA, 'Tier A (75+)'], [s.sent30d, 'Emails sent'], [s.replyRate == null ? '–' : `${s.replyRate}%`, `Reply rate (${s.replied30d} replied)`], [s.queueDue, 'Due in queue']]
      .map(([v, l]) => h('div', { class: 'card stat' }, h('b', null, v), h('span', null, l)))),
    h('div', { class: 'grid g2', style: 'margin-top:14px' },
      h('div', { class: 'card' }, h('h2', null, 'Pipeline'), STAGES.map((k) => h('div', { style: 'margin-bottom:10px' }, h('div', { class: 'row small' }, h('span', { class: 'grow' }, k), h('b', null, s.leadsByStage[k])), h('div', { class: 'bar' }, h('i', { style: `width:${(s.leadsByStage[k] / max) * 100}%` }))))),
      h('div', { class: 'card' }, h('h2', null, 'Recent activity'), act.length ? feed(act.slice(0, 12)) : h('div', { class: 'muted' }, 'Nothing yet.'))));
}
const feed = (rows) => h('div', { class: 'tl' }, rows.map((a) => h('div', null, h('div', null, a.company ? h('b', null, `${a.company}: `) : null, a.text), h('div', { class: 'muted small' }, `${a.kind}${a.actor ? ` · ${a.actor}` : ''} · ${ago(a.at)}`))));

// ---------------- leads ----------------
async function leads(m) {
  const q = h('input', { placeholder: 'Search company, person, email', value: S.q, style: 'max-width:280px' });
  const stage = h('select', { style: 'max-width:160px', onchange: (e) => { S.stage = e.target.value; load(); } }, h('option', { value: '' }, 'All stages'), STAGES.map((s) => h('option', { value: s, selected: s === S.stage }, s)));
  let t; q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { S.q = q.value; load(); }, 250); });
  const body = h('div');
  put(m, head('Leads', 'Ordered by fit score. Every lead needs a buying signal before you send.',
    h('button', { class: 'btn', onclick: (e) => run(e.target, async () => { const r = await api('POST', '/api/leads/rescore', {}); load(); return r; }, (r) => `Rescored ${r.rescored} leads`) }, 'Rescore all'),
    h('button', { class: 'btn', onclick: importDialog }, 'Import CSV'), h('button', { class: 'btn pri', onclick: () => addLeadDialog(load) }, 'Add lead')),
    h('div', { class: 'row', style: 'margin-bottom:12px' }, q, stage), body);
  async function load() {
    const p = new URLSearchParams(); if (S.q) p.set('q', S.q); if (S.stage) p.set('stage', S.stage);
    const rows = await api('GET', `/api/leads?${p}`);
    if (!rows.length) return body.replaceChildren(h('div', { class: 'card empty' }, h('b', null, 'No leads yet'), 'Import a CSV, add one by hand, or find companies in Discover.'));
    body.replaceChildren(h('div', { class: 'card tbl' }, h('table', null, h('thead', null, h('tr', null, ['Fit', 'Company', 'Contact', 'Email', 'Latest signal', 'Stage'].map((x) => h('th', null, x)))),
      h('tbody', null, rows.map((l) => h('tr', { class: 'click', onclick: () => leadDrawer(l.id, load) },
        h('td', null, scoreEl(l)), h('td', null, h('b', null, l.company || l.domain), l.domain && l.company ? h('div', { class: 'muted small' }, l.domain) : null),
        h('td', null, l.contact_name || '–', l.title ? h('div', { class: 'muted small' }, l.title) : null),
        h('td', null, l.email ? h('div', null, l.email, ' ', pill(l.email_status, l.email_status)) : h('span', { class: 'muted' }, 'none')),
        h('td', { class: 'clip' }, l.signal ? l.signal.text : h('span', { class: 'muted' }, 'none yet')), h('td', null, pill(l.stage))))))));
  }
  await load();
}

function modal(title, content, wide) {
  const bg = h('div', { class: 'drawer-bg', onclick: () => close() });
  const box = h('div', { class: 'drawer', style: wide ? 'width:min(760px,100vw)' : '' }, h('div', { class: 'row', style: 'margin-bottom:14px' }, h('h1', { class: 'grow' }, title), h('button', { class: 'btn sm', onclick: () => close() }, 'Close')), content);
  const close = () => { bg.remove(); box.remove(); };
  document.body.append(bg, box); return close;
}

function addLeadDialog(done) {
  const f = {}; const inp = (k, l, ph) => (f[k] = h('input', { placeholder: ph || '' }), field(l, f[k]));
  const close = modal('Add lead', h('div', null, h('div', { class: 'two' }, inp('company', 'Company'), inp('domain', 'Website', 'acme.com')), h('div', { class: 'two' }, inp('contact_name', 'Contact'), inp('title', 'Title')),
    h('div', { class: 'two' }, inp('email', 'Work email'), field('Email status', (f.email_status = h('select', null, ['unknown', 'verified', 'risky', 'invalid'].map((x) => h('option', { value: x }, x)))))),
    inp('linkedin', 'LinkedIn URL'), inp('signal', 'Buying signal (what happened, in plain words)', 'Raised a seed round last week'),
    h('p', { class: 'muted small' }, 'Only mark an email verified if a verifier like Apollo or a manual check confirmed it. Verified emails are the only ones SignalForge will send to by default.'),
    h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const b = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value])); const r = await api('POST', '/api/leads', b); close(); done(); return r; }, (r) => `Added. Fit score ${r.score}`) }, 'Add lead')));
}

function importDialog() {
  const ta = h('textarea', { placeholder: 'Company,Name,Email,Title,Email Status,Signal\nAcme,Ann Lee,ann@acme.com,CEO,verified,Raised a seed round', style: 'min-height:200px;font-family:ui-monospace,monospace;font-size:12.5px' });
  const file = h('input', { type: 'file', accept: '.csv,text/csv', onchange: async (e) => { ta.value = await e.target.files[0].text(); } });
  const close = modal('Import CSV', h('div', null, h('p', { class: 'muted' }, 'Recognised columns: company, domain or website, name, title, email, email status, linkedin, country, industry, size, signal, signal url. Duplicates are merged by email, never overwritten.'),
    field('Choose a file', file), field('…or paste CSV', ta),
    h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const r = await api('POST', '/api/leads/import', { csv: ta.value }); if (r.errors?.length && !r.created && !r.updated) throw new Error(r.errors[0]); close(); route(); return r; }, (r) => `${r.created} added, ${r.updated} updated${r.skipped ? `, ${r.skipped} skipped` : ''}`) }, 'Import')));
}

async function leadDrawer(id, done) {
  const body = h('div'); const close = modal('Lead', body, true);
  async function render() {
    const l = await api('GET', `/api/leads/${id}`); const f = {};
    const inp = (k, lab) => (f[k] = h('input', { value: l[k] ?? '' }), field(lab, f[k]));
    const hasSeq = S.seqs.length && S.status.mailboxes.length;
    const sig = h('input', { placeholder: 'What happened? e.g. Hiring a GTM engineer' }); const kind = h('select', { style: 'max-width:130px' }, ['manual', 'hiring', 'funding', 'launch', 'news'].map((k) => h('option', { value: k }, k)));
    const seqSel = h('select', null, S.seqs.map((s) => h('option', { value: s.id }, s.name))); const mbSel = h('select', null, S.status.mailboxes.filter((x) => x.status === 'active').map((x) => h('option', { value: x.id }, `${x.email} (${x.provider})`)));
    fill(body,
      h('div', { class: 'row' }, h('h2', { class: 'grow', style: 'margin:0' }, l.company || l.domain), scoreEl(l), pill(l.stage)),
      h('div', { class: 'card', style: 'margin:14px 0' }, h('div', { class: 'small' }, l.score_reasons.map((r) => h('div', null, r))), l.fit_reason ? h('div', { class: 'muted small', style: 'margin-top:6px' }, l.fit_reason) : null),
      h('div', { class: 'row', style: 'margin-bottom:6px' },
        h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => { await api('POST', `/api/leads/${id}/score`, { ai: true }); render(); done(); }, 'Rescored') }, 'Rescore (AI if set up)'),
        h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => { const r = await api('POST', `/api/leads/${id}/hiring`); render(); done(); return r; }, (r) => (r.openRoles ? `${r.openRoles} open roles, ${r.added} new hiring signals` : 'No public job board found for this company')) }, 'Check hiring'),
        h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => { const r = await api('POST', `/api/leads/${id}/enrich`); render(); done(); return r; }, (r) => (r.matched ? `Found ${r.email || 'profile'} (${r.email_status})` : 'No match found')) }, 'Find email (Apollo)'),
        h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => api('POST', `/api/leads/${id}/mx`), (r) => (r.ok ? `Domain can receive mail (${r.reason})` : `Problem: ${r.reason}`)) }, 'Check domain')),
      h('div', { class: 'row' }, h('button', { class: 'btn pri', type: 'button', onclick: (e) => run(e.currentTarget, async () => { await dealForm({ lead: l }); close(); }) }, 'Create / hand off deal')),
      h('h3', null, 'Details'),
      h('div', { class: 'two' }, inp('company', 'Company'), inp('domain', 'Website')), h('div', { class: 'two' }, inp('contact_name', 'Contact'), inp('title', 'Title')),
      h('div', { class: 'two' }, inp('email', 'Email'), field('Email status', (f.email_status = h('select', null, ['unknown', 'verified', 'risky', 'invalid'].map((x) => h('option', { value: x, selected: x === l.email_status }, x)))))),
      h('div', { class: 'two' }, inp('linkedin', 'LinkedIn'), field('Stage', (f.stage = h('select', null, STAGES.map((x) => h('option', { value: x, selected: x === l.stage }, x)))))),
      field('Notes', (f.notes = h('textarea', { style: 'min-height:70px', value: l.notes ?? '' }))),
      h('div', { class: 'row' }, h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const b = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value])); if (b.stage === l.stage) delete b.stage; await api('PATCH', `/api/leads/${id}`, b); render(); done(); }, 'Saved') }, 'Save'),
        h('button', { class: 'btn bad', onclick: async () => { if (confirm('Delete this lead and its history?')) { await run(null, () => api('DELETE', `/api/leads/${id}`)); close(); done(); } } }, 'Delete')),
      h('h3', null, 'Buying signals'),
      l.signals.length ? l.signals.map(signalLine) : h('div', { class: 'muted' }, 'None yet. A lead with no signal scores low and cannot fill a signal-based email.'),
      h('div', { class: 'row', style: 'margin-top:8px' }, kind, h('div', { class: 'grow' }, sig), h('button', { class: 'btn', onclick: (e) => run(e.target, async () => { await api('POST', `/api/leads/${id}/signals`, { kind: kind.value, text: sig.value }); render(); done(); }, 'Signal added') }, 'Add')),
      h('h3', null, 'Sequence'),
      l.enrollments.map((e) => h('div', { class: 'row small' }, pill(e.status, e.status === 'active' ? 'ok' : ''), `${e.sequence_name}, step ${Math.min(e.step + 1, 99)}`)),
      hasSeq ? h('div', { class: 'row', style: 'margin-top:8px' }, h('div', { class: 'grow' }, seqSel), h('div', { class: 'grow' }, mbSel), h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const r = await api('POST', '/api/enroll', { leadIds: [id], sequenceId: Number(seqSel.value), mailboxId: Number(mbSel.value) }); render(); done(); if (r.errors.length) throw new Error(r.errors[0]); return r; }, 'Enrolled. First step is in your Queue') }, 'Enroll'))
        : h('div', { class: 'notice', style: 'margin-top:8px' }, 'Connect a mailbox in Settings to enroll leads.'),
      h('h3', null, 'Conversation'),
      l.messages.length ? h('div', { class: 'tl' }, l.messages.map((x) => h('div', null, h('b', null, x.direction === 'out' ? 'Sent: ' : 'Reply: '), x.subject, x.snippet ? h('div', { class: 'muted small' }, x.snippet.slice(0, 160)) : null, h('div', { class: 'muted small' }, ago(x.at))))) : h('div', { class: 'muted' }, 'No emails yet.'),
      h('h3', null, 'Timeline'), feed(l.activity.map((a) => ({ ...a }))));
  }
  await render().catch((e) => body.append(h('div', { class: 'notice err' }, e.message)));
}

// ---------------- accounts + deals ----------------

const DEAL_STAGES = ['qualified', 'discovery', 'proposal', 'won', 'lost'];
const stageName = (stage) => stage ? stage[0].toUpperCase() + stage.slice(1) : 'Unknown';
const dealLink = (d) => `#/deals?id=${encodeURIComponent(d.id)}`;
const accountLink = (id) => `#/accounts?id=${encodeURIComponent(id)}`;
const dateValue = (v) => typeof v === 'number' && Number.isFinite(v)
  ? new Date(v).toISOString().slice(0, 10) : String(v || '').slice(0, 10);
const money = (d) => {
  if (d.amount == null || d.amount === '') return null;
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: d.currency || 'USD' }).format(d.amount); }
  catch { return `${d.currency || ''} ${d.amount}`.trim(); }
};
function safeWebUrl(value) {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) ? u.href : null; }
  catch { return null; }
}
function signalLine(s) {
  const url = safeWebUrl(s.url);
  return h('div', { class: 'crm-signal' }, pill(s.kind || 'signal'), ' ',
    url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, s.text) : s.text,
    s.detected_at && h('div', { class: 'muted small' }, ago(s.detected_at)));
}
function selectValue(options, selected) {
  const el = h('select', null, options.map(([v, label]) => h('option', { value: v }, label)));
  el.value = String(selected ?? '');
  return el;
}
function dealCard(d) {
  return h('article', { class: 'crm-deal' },
    h('a', { class: 'crm-link', href: dealLink(d) }, d.title),
    h('div', { class: 'small muted' }, d.account_name || 'Account'),
    h('div', { class: 'small' }, [d.owner_name || 'Unassigned', money(d)].filter(Boolean).join(' · ')),
    d.next_step && h('div', { class: 'crm-next small' }, d.next_step, d.next_step_due && ` · Due ${dateValue(d.next_step_due)}`));
}
async function deals(m, qs) {
  const id = qs.get('id');
  if (id) {
    const d = await api('GET', `/api/deals/${encodeURIComponent(id)}`);
    const section = h('div', { class: 'crm-detail grid' });
    put(m, head(d.title, 'Deal details and handoff history', h('a', { class: 'btn', href: '#/deals' }, 'Back to deals')), section);
    put(section, h('div', { class: 'card' }, h('div', { class: 'row' }, pill(stageName(d.stage), d.stage === 'won' ? 'ok' : d.stage === 'lost' ? 'err' : ''),
      d.account_id ? h('a', { class: 'crm-link', href: accountLink(d.account_id) }, d.account_name || 'View account') : d.account_name),
    h('p', { class: 'small muted' }, [d.owner_name || 'Unassigned', money(d), dateValue(d.expected_close_date) && `Expected close ${dateValue(d.expected_close_date)}`].filter(Boolean).join(' · ')),
    h('h3', null, 'Next step'), h('p', null, d.next_step || 'No next step yet'),
    d.next_step_due && h('p', { class: 'small muted' }, `Due ${dateValue(d.next_step_due)}`),
    d.can_edit !== false && h('button', { class: 'btn pri', onclick: (e) => run(e.currentTarget, () => dealForm({ deal: d })) }, 'Update deal')),
    h('div', { class: 'card' }, h('h2', null, 'Handoff context'),
      d.source_lead && h('p', null, [d.source_lead.contact_name, d.source_lead.email].filter(Boolean).join(' · ')),
      d.source_signal ? signalLine(d.source_signal) : h('p', { class: 'muted' }, 'No original signal recorded.'),
      ...(d.messages || []).map((x) => h('div', { class: 'crm-signal' }, h('b', null, `${x.direction === 'in' ? 'Reply' : 'Sent'}: ${x.subject || '(No subject)'}`), h('div', { class: 'small' }, x.snippet), h('div', { class: 'muted small' }, ago(x.at))))),
    h('div', { class: 'card' }, h('h2', null, 'Activity'), d.activity?.length ? feed(d.activity) : h('p', { class: 'muted' }, 'No updates yet.')));
    return;
  }
  const rows = await api('GET', '/api/deals');
  const board = h('div', { class: 'crm-board' });
  const owner = selectValue([['all', 'All visible deals'], ['mine', 'My deals']], qs.get('owner') === 'mine' ? 'mine' : 'all');
  owner.setAttribute('aria-label', 'Filter deals by owner');
  owner.addEventListener('change', () => { location.hash = owner.value === 'mine' ? '#/deals?owner=mine' : '#/deals'; });
  put(m, head('Deals', 'Track qualified opportunities through to win or loss.', owner));
  const visible = rows.filter((d) => owner.value === 'all' || String(d.owner_id) === String(S.user.id));
  if (!visible.length) put(m, h('div', { class: 'card empty' }, h('b', null, 'No deals in this view'),
    'Open a qualified lead and choose Create / hand off deal.', h('div', null, h('a', { class: 'crm-link', href: '#/leads' }, 'Go to leads'))));
  else {
    for (const stage of DEAL_STAGES) {
      const items = visible.filter((d) => d.stage === stage);
      put(board, h('section', { class: 'crm-column', 'aria-label': stageName(stage) },
        h('div', { class: 'row crm-column-title' }, h('h2', { class: 'grow' }, stageName(stage)), pill(items.length)),
        items.length ? items.map(dealCard) : h('p', { class: 'small muted' }, 'No deals')));
    }
    put(m, board);
  }
  if (owner.value === 'all' && rows.length) {
    const summary = h('details', { class: 'card', style: 'margin-top:14px' }, h('summary', null, 'Outcomes by buying signal'));
    put(m, summary);
    summary.addEventListener('toggle', async () => {
      if (!summary.open || summary.dataset.loaded) return;
      summary.dataset.loaded = 'true';
      try {
        const results = await api('GET', '/api/deals/insights');
        put(summary, h('p', { class: 'small muted' }, 'Visible deals, grouped by the signal recorded at handoff.'),
          ...results.map((g) => h('p', null, h('b', null, stageName(g.kind)), ' · ',
            `${g.open} open · ${g.won} won · ${g.lost} lost`,
            g.won_value.length ? ' · Won value: ' + g.won_value.map((v) => money(v)).join(' + ') : '')));
      } catch (e) {
        delete summary.dataset.loaded;
        toast(e.message, true);
      }
    });
  }
}
async function dealForm({ lead, deal }) {
  const team = await api('GET', '/api/team');
  const defaults = deal || {};
  const form = h('form', { class: 'crm-form' });
  const owner = selectValue(team.map((u) => [String(u.id), u.name && u.email ? `${u.name} (${u.email})` : u.name || u.email || `User ${u.id}`]), defaults.owner_id ?? S.user.id);
  owner.required = true;
  const stage = selectValue(DEAL_STAGES.map((s) => [s, stageName(s)]), defaults.stage || 'qualified');
  const title = h('input', { required: true, maxlength: 160, value: defaults.title || (lead && (lead.company || lead.domain || lead.contact_name)) || '' });
  const amount = h('input', { type: 'number', min: 0, step: '0.01', value: defaults.amount ?? '' });
  const currency = h('input', { required: true, pattern: '[A-Za-z]{3}', maxlength: 3, value: defaults.currency || 'USD', placeholder: 'USD' });
  const closeDate = h('input', { type: 'date', value: dateValue(defaults.expected_close_date) });
  const next = h('textarea', { rows: 3, maxlength: 500, value: defaults.next_step || '', placeholder: 'e.g. Confirm the discovery call' });
  const due = h('input', { type: 'date', value: dateValue(defaults.next_step_due) });
  const setNextRequired = () => { next.required = !['won', 'lost'].includes(stage.value); };
  setNextRequired();
  stage.addEventListener('change', setNextRequired);
  const label = (caption, el) => h('label', { class: 'crm-field' }, caption, el);
  const submit = h('button', { class: 'btn pri', type: 'submit' }, deal ? 'Save deal' : 'Create deal');
  put(form, h('p', { class: 'muted' }, deal ? 'Update the owner, next step, or stage.' : 'Assign an owner and capture the next step. Any active sequence for this lead stops at handoff. The original lead and buying signal stay linked.'),
    label('Deal title', title), h('div', { class: 'two' }, label('Owner', owner), deal && label('Stage', stage)),
    h('div', { class: 'two' }, label('Value', amount), label('Currency (3-letter code)', currency)), label('Expected close', closeDate),
    label('Next step', next), label('Next step due', due), submit);
  const close = modal(deal ? 'Update deal' : 'Create / hand off deal', form, true);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    run(submit, async () => {
      const nextDeal = {
        title: title.value.trim(), owner_id: Number(owner.value), amount: amount.value === '' ? null : Number(amount.value),
        currency: currency.value.trim().toUpperCase(), expected_close_date: closeDate.value || null,
        next_step: next.value.trim(), next_step_due: due.value || null
      };
      if (!nextDeal.title) throw new Error('Enter a deal title.');
      if (deal) {
        nextDeal.stage = stage.value;
        await api('PATCH', `/api/deals/${encodeURIComponent(deal.id)}`, nextDeal);
      } else {
        await api('POST', '/api/deals', { ...nextDeal, lead_id: lead.id });
      }
      close();
      if (!deal || (S.user.role !== 'admin' && String(nextDeal.owner_id) !== String(S.user.id))) location.hash = '#/deals';
      else route();
    }, deal ? 'Deal updated' : 'Deal created and assigned');
  });
  title.focus();
}

async function accounts(m, qs) {
  const id = qs.get('id');
  if (id) {
    const a = await api('GET', `/api/accounts/${encodeURIComponent(id)}`);
    const contacts = a.contacts || [], signals = a.signals || [], opportunities = a.deals || [];
    put(m, head(a.name || a.domain || 'Account', a.domain || 'Company profile', h('a', { class: 'btn', href: '#/accounts' }, 'Back to accounts')),
      h('div', { class: 'crm-detail grid' },
        h('div', { class: 'card' }, h('h2', null, 'Contacts'),
          contacts.length ? contacts.map((c) => h('div', { class: 'crm-signal' },
            c.lead_id ? h('button', { type: 'button', class: 'btn sm', onclick: () => leadDrawer(c.lead_id, () => route()) }, c.name || c.email || 'View lead') : h('b', null, c.name || c.email || 'Unnamed contact'),
            h('div', { class: 'small muted' }, [c.title, c.email && c.email !== c.name && c.email].filter(Boolean).join(' · ')))) : h('p', { class: 'muted' }, 'No contacts yet.')),
        h('div', { class: 'card' }, h('h2', null, 'Buying signals'), signals.length ? signals.map(signalLine) : h('p', { class: 'muted' }, 'No signals yet.')),
        h('div', { class: 'card' }, h('h2', null, 'Deals'), opportunities.length ? opportunities.map((d) => dealCard({ ...d, account_name: a.name || a.domain })) : h('p', { class: 'muted' }, 'No deals yet.')),
        h('div', { class: 'card' }, h('h2', null, 'Recent activity'), a.activity?.length ? feed(a.activity) : h('p', { class: 'muted' }, 'No activity yet.'))));
    return;
  }
  const query = h('input', { type: 'search', placeholder: 'Search by company or domain', 'aria-label': 'Search accounts' });
  const result = h('div', { 'aria-live': 'polite' });
  put(m, head('Accounts', 'See a company’s contacts, buying signals, and deals in one place.', query), result);
  let request = 0, timer;
  const load = async () => {
    const current = ++request;
    try {
      const rows = await api('GET', `/api/accounts?q=${encodeURIComponent(query.value.trim())}`);
      if (current !== request) return;
      if (!rows.length) return fill(result, h('div', { class: 'card empty' }, h('b', null, 'No accounts found'), 'Accounts appear when you add or import leads.'));
      fill(result, h('div', { class: 'card tbl' }, h('table', null,
        h('thead', null, h('tr', null, ['Account', 'Domain', 'Contacts', 'Deals'].map((label) => h('th', { scope: 'col' }, label)))),
        h('tbody', null, rows.map((a) => h('tr', null,
          h('td', null, h('a', { class: 'crm-link', href: accountLink(a.id) }, a.name || a.domain || 'Unnamed account')),
          h('td', null, a.domain || 'Not set'), h('td', null, a.contact_count ?? 0), h('td', null, a.deal_count ?? 0)))))));
    } catch (e) {
      if (current === request) fill(result, h('p', { class: 'notice err' }, e.message));
    }
  };
  query.addEventListener('input', () => { ++request; clearTimeout(timer); timer = setTimeout(load, 200); });
  await load();
}

// ---------------- discover ----------------
async function discover(m) {
  const q = h('input', { placeholder: 'e.g. voice AI collections hiring', style: 'min-width:300px' });
  const src = h('select', { style: 'max-width:200px' }, h('option', { value: 'hn' }, 'Hacker News hiring posts (free)'), S.status.intelligence.exa_discovery ? h('option', { value: 'exa' }, 'Web search (Exa)') : null);
  const out = h('div'); let items = [];
  const go = async (b) => run(b, async () => {
    items = await api('GET', `/api/discover?source=${src.value}&q=${encodeURIComponent(q.value)}`);
    const boxes = items.map(() => h('input', { type: 'checkbox', checked: true, style: 'width:auto' }));
    out.replaceChildren(items.length ? h('div', null, h('div', { class: 'card tbl' }, h('table', null, h('tbody', null, items.map((it, i) => h('tr', null, h('td', { style: 'width:34px' }, boxes[i]),
      h('td', null, h('b', null, it.company || it.domain), h('div', { class: 'small' }, it.text), h('a', { class: 'small', href: it.url, target: '_blank', rel: 'noopener noreferrer' }, 'source'), h('span', { class: 'muted small' }, ` · ${it.kind} · ${ago(it.at)}`))))))),
      h('div', { class: 'row end', style: 'margin-top:12px' }, h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => api('POST', '/api/discover/import', { items: items.filter((_, i) => boxes[i].checked) }), (r) => `Imported ${r.imported} leads with their signal`) }, 'Import selected as leads'))) : h('div', { class: 'card empty' }, h('b', null, 'No results'), 'Try fewer words.'));
  });
  put(m, head('Discover', 'Find companies showing a buying signal, then import them as leads.'),
    h('div', { class: 'row', style: 'margin-bottom:12px' }, q, src, h('button', { class: 'btn pri', onclick: (e) => go(e.target) }, 'Search')),
    h('div', { class: 'muted small', style: 'margin-bottom:12px' }, 'Imported leads carry the post as their signal. Add the contact and a verified email before sending. Open roles can also be checked per lead from its detail panel.'), out);
  q.addEventListener('keydown', (e) => e.key === 'Enter' && go());
}

// ---------------- queue ----------------
async function queue(m) {
  const items = await api('GET', '/api/queue');
  put(m, head('Queue', 'Steps due now. Nothing is sent until you press Send, unless auto-send is on in Settings.'));
  if (!items.length) return put(m, h('div', { class: 'card empty' }, h('b', null, 'Nothing due'), 'Enroll leads in a sequence from the Leads tab and their first step will appear here.'));
  const card = (it) => {
    const el = h('div', { class: 'card', style: 'margin-bottom:14px' },
      h('div', { class: 'row' }, h('b', { class: 'grow' }, `${it.lead.company || ''}${it.lead.name ? `, ${it.lead.name}` : ''}`), pill(`${it.sequence}: step ${it.step}/${it.of}`), it.channel === 'email' ? pill(`${it.words} words`, it.words > 80 ? 'warn' : 'ok') : pill(it.channel)),
      h('div', { class: 'muted small', style: 'margin:4px 0 10px' }, it.channel === 'email' ? `From ${it.mailbox || '(no mailbox)'}  to ${it.lead.email || '(no email)'}` : it.note),
      it.channel === 'email' ? h('div', null, h('div', { class: 'small' }, h('b', null, 'Subject: '), it.subject), h('div', { class: 'mail', style: 'margin-top:6px' }, it.text)) : h('div', { class: 'mail' }, it.text),
      it.ready ? null : h('div', { class: 'notice', style: 'margin-top:10px' }, `Blocked: ${it.blocker}`),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('button', { class: 'btn pri', disabled: !it.ready, onclick: (e) => run(e.target, async () => { const r = await api('POST', `/api/queue/${it.enrollmentId}/send`, { step: it.step }); el.remove(); return r; }, (r) => (r.sent ? `Sent to ${r.to}` : 'Marked done')) }, it.channel === 'email' ? 'Send now' : 'Mark done'),
        h('button', { class: 'btn', onclick: (e) => run(e.target, async () => { await api('POST', `/api/queue/${it.enrollmentId}/skip`); el.remove(); }, 'Skipped') }, 'Skip step'),
        h('button', { class: 'btn bad', onclick: (e) => run(e.target, async () => { await api('POST', `/api/queue/${it.enrollmentId}/stop`); el.remove(); }, 'Sequence stopped') }, 'Stop sequence'),
        h('button', { class: 'btn sm', onclick: () => leadDrawer(it.lead.id, () => {}) }, 'Open lead')));
    return el;
  };
  put(m, items.map(card));
}

// ---------------- sequences ----------------
async function sequences(m) {
  S.seqs = await api('GET', '/api/sequences');
  put(m, head('Sequences', 'Variables: {{first_name|there}} {{company}} {{title}} {{signal}} {{sender_name}}. A variable with no value and no fallback blocks the send.',
    h('button', { class: 'btn pri', onclick: () => seqEditor({ name: 'New sequence', steps: [{ day: 0, channel: 'email', subject: '', body: '' }] }) }, 'New sequence')),
    S.seqs.map((s) => h('div', { class: 'card', style: 'margin-bottom:12px' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, s.name), pill(`${s.steps.length} steps`), pill(`${s.active} active`, s.active ? 'ok' : ''), h('button', { class: 'btn sm', onclick: () => seqEditor(s) }, 'Edit')),
      h('div', { class: 'muted small', style: 'margin-top:6px' }, s.steps.map((x) => `Day ${x.day} ${x.channel}`).join('  ·  ')))));
}
function seqEditor(seq) {
  const name = h('input', { value: seq.name }); const wrap = h('div'); const steps = JSON.parse(JSON.stringify(seq.steps));
  const draw = () => wrap.replaceChildren(...steps.map((s, i) => {
    const wc = h('span', { class: 'muted small' });
    const body = h('textarea', { value: s.body, oninput: (e) => { s.body = e.target.value; wc.textContent = `${e.target.value.trim().split(/\s+/).filter(Boolean).length} words`; } }); body.dispatchEvent(new Event('input'));
    return h('div', { class: 'step' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, `Step ${i + 1}`), wc, h('button', { class: 'btn sm bad', onclick: () => { steps.splice(i, 1); draw(); } }, 'Remove')),
      h('div', { class: 'two', style: 'margin-top:8px' }, field('Send on day', h('input', { type: 'number', min: 0, value: s.day, oninput: (e) => (s.day = Number(e.target.value)) })),
        field('Channel', h('select', { onchange: (e) => { s.channel = e.target.value; draw(); } }, ['email', 'linkedin', 'call'].map((c) => h('option', { value: c, selected: c === s.channel }, c === 'email' ? 'email (sent for you)' : `${c} (manual task)`))))),
      s.channel === 'email' && i === 0 ? field('Subject', h('input', { value: s.subject, oninput: (e) => (s.subject = e.target.value) })) : null,
      s.channel !== 'email' ? field('Note to yourself', h('input', { value: s.note || '', oninput: (e) => (s.note = e.target.value) })) : null,
      field(s.channel === 'email' ? 'Body (plain text, aim for under 80 words)' : 'Task text', body));
  }));
  draw();
  const close = modal(seq.id ? 'Edit sequence' : 'New sequence', h('div', null, field('Name', name), wrap,
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { steps.push({ day: (steps.at(-1)?.day || 0) + 3, channel: 'email', subject: '', body: '' }); draw(); } }, 'Add step'),
      h('span', { class: 'grow' }), seq.id ? h('button', { class: 'btn bad', onclick: async () => { if (confirm('Delete this sequence?')) { await run(null, () => api('DELETE', `/api/sequences/${seq.id}`), 'Deleted'); close(); route(); } } }, 'Delete') : null,
      h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { await api(seq.id ? 'PUT' : 'POST', seq.id ? `/api/sequences/${seq.id}` : '/api/sequences', { name: name.value, steps }); close(); route(); }, 'Saved') }, 'Save'))), true);
}

// ---------------- activity ----------------
async function activity(m) {
  const a = await api('GET', '/api/activity');
  put(m, head('Activity', 'Everything that happened, newest first.'), h('div', { class: 'card' }, a.length ? feed(a) : h('div', { class: 'muted' }, 'Nothing yet.')));
}

// ---------------- settings ----------------
async function settings(m, qs) {
  const [mbs, cfg, keys, st] = await Promise.all([api('GET', '/api/mailboxes'), api('GET', '/api/settings'), api('GET', '/api/keys'), api('GET', '/api/status')]);
  S.status = st; const admin = S.user.role === 'admin';
  if (qs.get('connected')) toast(`Connected ${qs.get('connected')}`); if (qs.get('error')) toast(qs.get('error'), true);
  put(m, head('Settings'));

  const p = st.providers;
  put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Mailboxes'),
    mbs.length ? h('div', { class: 'tbl', style: 'margin-bottom:12px' }, h('table', null, h('thead', null, h('tr', null, ['Mailbox', 'Status', 'Sent today', 'Daily limit', 'Last sync', ''].map((x) => h('th', null, x)))),
      h('tbody', null, mbs.map((b) => h('tr', null, h('td', null, h('b', null, b.email), h('div', { class: 'muted small' }, b.provider)),
        h('td', null, pill(b.status, b.status === 'active' ? 'ok' : 'err'), b.last_error ? h('div', { class: 'small', style: 'color:var(--bad)' }, b.last_error) : null), h('td', null, b.sent_today),
        h('td', { style: 'width:90px' }, h('input', { type: 'number', min: 1, max: 500, value: b.daily_limit, onchange: (e) => run(null, () => api('PATCH', `/api/mailboxes/${b.id}`, { daily_limit: Number(e.target.value) }), 'Limit saved') })),
        h('td', null, ago(b.last_sync)), h('td', null, h('div', { class: 'row' },
          h('button', { class: 'btn sm', onclick: (e) => run(e.target, () => api('POST', `/api/mailboxes/${b.id}/sync`), (r) => `Synced: ${r.replies} new replies, ${r.bounced} bounces`) }, 'Sync'),
          h('button', { class: 'btn sm', onclick: (e) => run(e.target, () => api('POST', `/api/mailboxes/${b.id}/test`), (r) => `Test email sent to ${r.sentTo}`) }, 'Send test'),
          h('button', { class: 'btn sm bad', onclick: async () => { if (confirm(`Disconnect ${b.email}? Active sequences from it will stop.`)) { await run(null, () => api('DELETE', `/api/mailboxes/${b.id}`), 'Disconnected'); route(); } } }, 'Remove'))))))))
      : h('p', { class: 'muted' }, 'No mailbox connected yet. Replies are detected from the mailbox you send from, so connect the one you actually use.'),
    h('div', { class: 'row' },
      h('a', { class: 'btn', href: p.gmail ? '/auth/google/start' : null, onclick: p.gmail ? null : () => toast('Gmail is not configured on this server. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (see README).', true), style: 'text-decoration:none' }, 'Connect Gmail'),
      h('a', { class: 'btn', href: p.outlook ? '/auth/outlook/start' : null, onclick: p.outlook ? null : () => toast('Outlook is not configured on this server. Add MS_CLIENT_ID and MS_CLIENT_SECRET (see README).', true), style: 'text-decoration:none' }, 'Connect Outlook / Microsoft 365'),
      h('button', { class: 'btn', onclick: smtpDialog }, 'Connect other email (SMTP + IMAP)')),
    h('p', { class: 'muted small' }, `Gmail: ${p.gmail ? 'ready' : 'not configured'}  ·  Outlook: ${p.outlook ? 'ready' : 'not configured'}  ·  SMTP/IMAP: always available (Zoho, Fastmail, Yahoo, your own domain, Outlook with an app password).`)));

  if (admin) {
    const s = cfg.sending; const f = {};
    const tzs = ['Asia/Kolkata', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Singapore', 'Australia/Sydney'];
    if (!tzs.includes(s.tz)) tzs.unshift(s.tz);
    put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Sending rules'),
      h('div', { class: 'row', style: 'margin-bottom:10px' }, (f.autoSend = h('input', { type: 'checkbox', checked: s.autoSend, style: 'width:auto' })), h('b', null, 'Auto-send due emails'), h('span', { class: 'muted' }, 'Off means you approve each email in the Queue. Recommended until you trust your templates.')),
      h('div', { class: 'row', style: 'margin-bottom:12px' }, (f.allowUnverified = h('input', { type: 'checkbox', checked: s.allowUnverified, style: 'width:auto' })), h('b', null, 'Allow unverified emails'), h('span', { class: 'muted' }, 'Off by default. Unverified addresses cause bounces that hurt your domain.')),
      h('div', { class: 'two' }, field('Time zone', (f.tz = h('select', null, tzs.map((z) => h('option', { value: z, selected: z === s.tz }, z))))), field('Min seconds between sends per mailbox', (f.minGapSec = h('input', { type: 'number', min: 0, value: s.minGapSec })))),
      h('div', { class: 'two' }, field('Send from hour', (f.startHour = h('input', { type: 'number', min: 0, max: 23, value: s.startHour }))), field('Until hour', (f.endHour = h('input', { type: 'number', min: 1, max: 24, value: s.endHour })))),
      field('Days (0 = Sunday)', (f.days = h('input', { value: s.days.join(','), placeholder: '1,2,3,4,5' }))),
      field('Opt-out line added to every email (leave empty for none)', (f.optOutLine = h('input', { value: s.optOutLine }))),
      h('button', { class: 'btn pri', onclick: (e) => run(e.target, () => api('PUT', '/api/settings/sending', { autoSend: f.autoSend.checked, allowUnverified: f.allowUnverified.checked, tz: f.tz.value, minGapSec: Number(f.minGapSec.value), startHour: Number(f.startHour.value), endHour: Number(f.endHour.value), days: f.days.value.split(',').map((x) => Number(x.trim())).filter((x) => x >= 0 && x <= 6), optOutLine: f.optOutLine.value }), 'Saved') }, 'Save sending rules')));

    const i = cfg.icp; const g = {}; const list = (v) => v.join(', '); const parse = (v) => v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Ideal customer profile (drives fit score)'),
      field('Industry keywords', (g.keywords = h('input', { value: list(i.keywords) }))), field('Decision-maker titles', (g.titles = h('input', { value: list(i.titles) }))),
      field('Target countries (empty means any)', (g.countries = h('input', { value: list(i.countries) }))),
      h('div', { class: 'two' }, field('Min company size', (g.minSize = h('input', { type: 'number', value: i.minSize }))), field('Max company size', (g.maxSize = h('input', { type: 'number', value: i.maxSize })))),
      field('Role keywords for job-board hiring signals', (g.roleKeywords = h('input', { value: list(i.roleKeywords || ['gtm', 'growth', 'sales', 'revenue', 'outbound', 'sdr', 'bdr']) }))),
      h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { await api('PUT', '/api/settings/icp', { keywords: parse(g.keywords.value), titles: parse(g.titles.value), countries: parse(g.countries.value), minSize: Number(g.minSize.value), maxSize: Number(g.maxSize.value), roleKeywords: parse(g.roleKeywords.value) }); await api('POST', '/api/leads/rescore', {}); }, 'Saved and rescored all leads') }, 'Save ICP')));

    const e = cfg.enrich; const sd = cfg.sender; let en; let sn;
    put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Sender and credits'),
      h('div', { class: 'two' }, field('Sender name used in {{sender_name}}', (sn = h('input', { value: sd.name, placeholder: S.user.name || 'Your name' }))), field(`Max Apollo enrichments per day (${st.intelligence.apollo_enrichment ? 'Apollo connected' : 'APOLLO_API_KEY not set'})`, (en = h('input', { type: 'number', min: 0, value: e.maxPerDay })))),
      h('button', { class: 'btn pri', onclick: (b) => run(b.target, async () => { await api('PUT', '/api/settings/sender', { name: sn.value }); await api('PUT', '/api/settings/enrich', { maxPerDay: Number(en.value) }); }, 'Saved') }, 'Save'),
      h('p', { class: 'muted small' }, `AI fit check: ${st.intelligence.ai_fit ? 'on' : 'off (set ANTHROPIC_API_KEY)'}  ·  Web discovery: ${st.intelligence.exa_discovery ? 'on' : 'off (set EXA_API_KEY)'}  ·  Hacker News discovery and job-board signals: always on.`)));
  }

  const keyOut = h('div');
  put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'API keys and MCP'),
    h('p', { class: 'muted' }, 'Let Claude, Cursor or Codex drive SignalForge over MCP. The server speaks Streamable HTTP at /mcp with a Bearer key.'),
    keys.map((k) => h('div', { class: 'row small', style: 'margin-bottom:4px' }, h('code', null, `${k.label} #${k.id}`), h('span', { class: 'muted' }, ago(k.created_at)), h('button', { class: 'btn sm bad', onclick: async () => { await run(null, () => api('DELETE', `/api/keys/${k.id}`), 'Revoked'); route(); } }, 'Revoke'))),
    h('button', { class: 'btn', onclick: (b) => run(b.target, async () => { const r = await api('POST', '/api/keys', { label: 'mcp' }); keyOut.replaceChildren(h('div', { class: 'notice ok' }, 'Copy this key now, it is shown once.'), h('pre', { class: 'code' }, r.key), h('div', { class: 'muted small' }, 'Claude Code:'), h('pre', { class: 'code' }, `claude mcp add --transport http signalforge ${location.origin}/mcp --header "Authorization: Bearer ${r.key}"`)); }) }, 'Create API key'), keyOut));

  if (admin) {
    const [users, auth] = await Promise.all([api('GET', '/api/users'), api('GET', '/api/bootstrap')]); const u = {};
    const emailMode = auth.authMode === 'email';
    put(m, h('div', { class: 'card' }, h('h2', null, 'Team'), users.map((x) => h('div', { class: 'row small', style: 'margin-bottom:4px' }, h('b', null, x.name || x.email), x.email, pill(x.role))),
      h('h3', null, 'Add teammate'), h('div', { class: 'two' }, field('Email', (u.email = h('input', { type: 'email' }))), field('Name', (u.name = h('input')))),
      h('div', { class: 'two' }, !emailMode && field('Temporary password (8+ chars)', (u.password = h('input', { type: 'text' }))), field('Role', (u.role = h('select', null, h('option', { value: 'rep' }, 'rep (own leads and mailboxes)'), h('option', { value: 'admin' }, 'admin'))))),
      emailMode && h('p', { class:'muted small' }, 'Add their email once. They can then open SignalForge and request their own sign-in link.'),
      h('button', { class: 'btn', onclick: (b) => run(b.target, async () => { await api('POST', '/api/users', Object.fromEntries(Object.entries(u).map(([k, v]) => [k, v.value]))); route(); }, 'Teammate added') }, 'Add teammate')));
  }
}

function smtpDialog() {
  const f = {}; const i = (k, l, v, t) => field(l, (f[k] = h('input', { value: v || '', type: t || 'text' })));
  const close = modal('Connect SMTP + IMAP', h('div', null, h('p', { class: 'muted' }, 'Works with any provider. For Gmail or Outlook accounts that have 2FA, use an app password, or use the one-click Connect buttons instead.'),
    i('email', 'Email address'), h('h3', null, 'Sending (SMTP)'), h('div', { class: 'two' }, i('shost', 'Host', 'smtp.example.com'), i('sport', 'Port (587 or 465)', '587')),
    h('div', { class: 'row', style: 'margin-bottom:10px' }, (f.ssecure = h('input', { type: 'checkbox', style: 'width:auto' })), 'SSL from the start (port 465). Leave off for 587 with STARTTLS.'),
    h('h3', null, 'Reading replies (IMAP)'), h('div', { class: 'two' }, i('ihost', 'Host', 'imap.example.com'), i('iport', 'Port', '993')),
    i('user', 'Username (blank = email address)'), i('pass', 'Password or app password', '', 'password'),
    h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => {
      const user = f.user.value || f.email.value;
      await api('POST', '/api/mailboxes/smtp', { email: f.email.value, smtp: { host: f.shost.value, port: Number(f.sport.value), secure: f.ssecure.checked, user, pass: f.pass.value }, imap: { host: f.ihost.value, port: Number(f.iport.value), secure: true, user, pass: f.pass.value } });
      close(); route();
    }, 'Connected and verified') }, 'Verify and connect')));
}

boot();
