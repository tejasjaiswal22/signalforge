import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cfg } from './config.js';
import { openDb, get, all, run, now, tx, getSetting, setSetting, DEFAULT_SETTINGS } from './db.js';
import { hashPassword, checkPassword, sha256, token, signState, readState } from './crypto.js';
import * as S from './service.js';
import * as spaces from './workspaces.js';
import * as crm from './crm.js';
import { providers, saveMailbox } from './mail/index.js';
import * as sequences from './sequences.js';
import { handleMcp } from './mcp.js';
import { signalTypes } from '../public/rules.js';
import { STAGES, upsertLead, validEmail } from './leads.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const fail = (status, message) => Object.assign(new Error(message), { status });
const sameSecret = (provided, expected) =>
  typeof provided === 'string' && typeof expected === 'string' && expected.length > 0 &&
  timingSafeEqual(Buffer.from(sha256(provided),'hex'),Buffer.from(sha256(expected),'hex'));
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, ...(u.space ? {workspace:true} : {}) });

const routes = [];
const on = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:([a-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
  routes.push({ method, pattern, re, keys, handler, ...opts });
};

function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(status, { 'content-type': typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(body);
}

const readBody = (req, limit = 5 * 1024 * 1024) => new Promise((resolve, reject) => {
  let n = 0; const chunks = [];
  req.on('data', (c) => { n += c.length; if (n > limit) { reject(fail(413, 'Body too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const parseCookies = (h) => Object.fromEntries(String(h || '').split(/;\s*/).filter(Boolean).map((p) => { const i = p.indexOf('='); return [p.slice(0, i), decodeURIComponent(p.slice(i + 1))]; }));

function authenticate(req) {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) {
    const k = get('SELECT user_id FROM api_keys WHERE key_hash=?', sha256(bearer));
    const u = k && get('SELECT * FROM users WHERE id=?', k.user_id);
    return u ? { user: u, via: 'key' } : null;
  }
  const t = parseCookies(req.headers.cookie).sf_session;
  if (!t) return null;
  if(t.startsWith('ws.')) return spaces.identify(t);
  const s = get('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?', sha256(t), now());
  const u = s && get('SELECT * FROM users WHERE id=?', s.user_id);
  return u ? { user: u, via: 'cookie' } : null;
}

const attempts = new Map();
function throttle(ip) {
  const t = now(); const a = (attempts.get(ip) || []).filter((x) => t - x < 60000);
  if (a.length >= 8) throw fail(429, 'Too many attempts. Wait a minute.');
  a.push(t); attempts.set(ip, a);
}

function startSession(res, userId) {
  const t = token(); const c = cfg();
  run('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)', sha256(t), userId, now() + 30 * 86400000);
  return { 'set-cookie': `sf_session=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${c.baseUrl.startsWith('https') ? '; Secure' : ''}` };
}

// ---------------- auth ----------------
for (const [action,callback] of [['signup',spaces.signup],['login',spaces.login]]) {
  on('POST','/api/workspaces/'+action,async ctx=>{
    if(ctx.req.headers['x-sf']!=='1') throw fail(403,'Missing X-SF header');
    const ip = cfg().vercel ? ctx.req.headers['x-vercel-forwarded-for'] || ctx.req.socket.remoteAddress : ctx.req.socket.remoteAddress;
    throttle('spaces:'+ip);
    return callback(ctx.body);
  },{public:true});
}
for(const action of ['password','close']) {
  on('POST','/api/workspaces/'+action,async()=>{throw fail(403,'Workspace account required');});
}
on('GET', '/healthz', async () => ({ ok: get('SELECT 1 AS ok')?.ok === 1 }), { public: true });
function setupInfo() {
  const c=cfg();
  const needsSetup=!get('SELECT 1 x FROM users');
  if (needsSetup && c.vercel && (!c.setupToken || c.setupToken.length < 24))
    throw fail(503, 'First-time setup requires SETUP_TOKEN in Vercel Project Settings (24 characters or more).');
  return { needsSetup, setupTokenRequired: needsSetup && !!c.setupToken };
}
on('GET','/api/bootstrap',setupInfo,{public:true});
on('POST', '/api/auth/register', async (ctx) => {
  if (get('SELECT 1 x FROM users')) throw fail(403, 'Registration is closed. Ask an admin to create your account.');
  const c=cfg();
  if (c.vercel && (!c.setupToken || c.setupToken.length < 24))
    throw fail(503, 'First-time setup requires SETUP_TOKEN in Vercel Project Settings (24 characters or more).');
  if (c.setupToken && !sameSecret(ctx.body.setupToken,c.setupToken)) throw fail(403, 'Invalid setup token');
  const { email, password, name } = ctx.body;
  if (!validEmail(email) || String(password || '').length < 8) throw fail(400, 'Valid email and a password of 8+ characters required');
  const passwordHash = hashPassword(password);
  const id = tx(() => {
    if (get('SELECT 1 x FROM users')) throw fail(403, 'Registration is closed. Ask an admin to create your account.');
    return Number(run('INSERT INTO users(email,name,pass_hash,role,created_at) VALUES(?,?,?,?,?)',
      email.toLowerCase(), name || '', passwordHash, 'admin', now()).lastInsertRowid);
  });
  return { status: 200, headers: startSession(ctx.res, id), data: { user: publicUser(get('SELECT * FROM users WHERE id=?', id)) } };
}, { public: true });
on('POST', '/api/auth/login', async (ctx) => {
  throttle(ctx.req.socket.remoteAddress);
  const u = get('SELECT * FROM users WHERE email=?', String(ctx.body.email || '').toLowerCase());
  if (!u || !checkPassword(String(ctx.body.password || ''), u.pass_hash)) throw fail(401, 'Wrong email or password');
  return { status: 200, headers: startSession(ctx.res, u.id), data: { user: publicUser(u) } };
}, { public: true });
on('POST', '/api/auth/logout', async (ctx) => {
  const t = parseCookies(ctx.req.headers.cookie).sf_session;
  if (t?.startsWith('ws.')) spaces.logout(t);
  else if (t) run('DELETE FROM sessions WHERE token_hash=?', sha256(t));
  return { status: 200, headers: { 'set-cookie': 'sf_session=; Path=/; Max-Age=0' }, data: { ok: true } };
}, { public: true });
on('GET','/api/me',async ctx=>{
  const auth=authenticate(ctx.req);
  const result={user:auth?publicUser(auth.user):null};
  if(ctx.url.searchParams.get('start')!=='1') return result;
  if(!auth) return {...result,setup:setupInfo()};
  // Reuse the same fixed route, membership checks and read-only snapshot as
  // /api/overview. Never select a workspace or route from a request parameter.
  if(auth.user.space) result.overview=await spaces.handle(overviewRoute,{...ctx,user:auth.user});
  return result;
},{public:true});

on('GET', '/api/users', async () => all('SELECT id,email,name,role,created_at FROM users ORDER BY id'), { admin: true });
on('POST', '/api/users', async (ctx) => {
  const { email, password, name, role } = ctx.body;
  if (!validEmail(email) || String(password || '').length < 8) throw fail(400, 'Valid email and a password of 8+ characters required');
  if (get('SELECT 1 x FROM users WHERE email=?', email.toLowerCase())) throw fail(409, 'That email already has an account');
  const id = Number(run('INSERT INTO users(email,name,pass_hash,role,created_at) VALUES(?,?,?,?,?)', email.toLowerCase(), name || '', hashPassword(password), role === 'admin' ? 'admin' : 'rep', now()).lastInsertRowid);
  return { id };
}, { admin: true });

on('GET', '/api/keys', async (ctx) => all('SELECT id,label,created_at FROM api_keys WHERE user_id=?', ctx.user.id));
on('POST', '/api/keys', async (ctx) => {
  const key = `sf_${token(24)}`;
  const id = Number(run('INSERT INTO api_keys(user_id,key_hash,label,created_at) VALUES(?,?,?,?)', ctx.user.id, sha256(key), String(ctx.body.label || 'key').slice(0, 60), now()).lastInsertRowid);
  return { id, key, note: 'Shown once. Store it now.' };
});
on('DELETE', '/api/keys/:id', async (ctx) => { run('DELETE FROM api_keys WHERE id=? AND user_id=?', Number(ctx.params.id), ctx.user.id); return { ok: true }; });

// ---------------- leads ----------------
on('GET', '/api/leads', async (ctx) => S.listLeads(ctx.user, Object.fromEntries(ctx.url.searchParams)));
on('POST', '/api/leads', async (ctx) => S.createLead(ctx.user, ctx.body));
on('POST', '/api/leads/import', async (ctx) => S.importLeads(ctx.user, ctx.body.csv,ctx.body.skipMatches===true));
on('POST', '/api/leads/rescore', async (ctx) => S.rescoreAll(ctx.user, { useLlm: !!ctx.body.ai }));
on('GET', '/api/leads/:id', async (ctx) => S.leadDetail(ctx.user, ctx.params.id));
on('PATCH', '/api/leads/:id', async (ctx) => { const r = S.patchLead(ctx.user, ctx.params.id, ctx.body); await S.scoreLead(r.id, { useLlm: false }); return S.leadDetail(ctx.user, r.id); });
on('DELETE', '/api/leads/:id', async (ctx) => { S.deleteLead(ctx.user, ctx.params.id); return { ok: true }; });
on('POST', '/api/leads/:id/signals', async (ctx) => {
  const l = S.mustLead(ctx.user, ctx.params.id);
  if (!String(ctx.body.text || '').trim()) throw fail(400, 'Signal text required');
  S.addSignal(l.id, { kind: ctx.body.kind || 'manual', text: ctx.body.text, url: ctx.body.url || null });
  await S.scoreLead(l.id, { useLlm: false });
  return S.leadDetail(ctx.user, l.id);
});
on('POST', '/api/leads/:id/score', async (ctx) => { S.mustLead(ctx.user, ctx.params.id); return S.scoreLead(Number(ctx.params.id), { useLlm: ctx.body.ai !== false }); });
on('POST', '/api/leads/:id/hiring', async (ctx) => {
  S.mustLead(ctx.user, ctx.params.id);
  const r = await S.detectHiring(Number(ctx.params.id), getSetting('icp').roleKeywords);
  await S.scoreLead(Number(ctx.params.id), { useLlm: false }); return r;
});
on('POST', '/api/leads/:id/enrich', async (ctx) => { S.mustLead(ctx.user, ctx.params.id); return S.enrichLead(Number(ctx.params.id), ctx.user.id); });
on('POST', '/api/leads/:id/mx', async (ctx) => {
  const l = S.mustLead(ctx.user, ctx.params.id);
  if (!l.email) throw fail(400, 'Lead has no email');
  return S.checkMx(l.email);
});

on('GET', '/api/discover', async (ctx) => S.discover(ctx.url.searchParams.get('source') || 'hn', ctx.url.searchParams.get('q')));
on('POST', '/api/discover/import', async (ctx) => {
  let n = 0;
  const routeNew = S.newLeadRouter();
  for (const it of (ctx.body.items || []).slice(0, 100)) {
    const r = upsertLead({ company: it.company, domain: it.domain }, ctx.user.id, `discover:${it.source || 'web'}`, { allowCrossOwner: ctx.user.role === 'admin' });
    if (r.error) continue;
    S.addSignal(r.id, { kind: it.kind || 'news', text: it.text || it.company, url: it.url, at: it.at });
    if (r.created) routeNew(r.id, it.kind || 'news');
    await S.scoreLead(r.id, { useLlm: false }); n++;
  }
  return { imported: n };
});

// ---------------- accounts, deals and handoffs ----------------
on('GET', '/api/team', async () => crm.listTeam());
on('GET', '/api/accounts', async (ctx) => crm.listAccounts(ctx.user, ctx.url.searchParams.get('q')));
on('GET', '/api/accounts/:id', async (ctx) => crm.accountDetail(ctx.user, ctx.params.id));
on('GET', '/api/deals', async (ctx) => crm.listDeals(ctx.user));
on('GET', '/api/deals/insights', async (ctx) => crm.dealInsights(ctx.user));
on('GET', '/api/deals/:id', async (ctx) => crm.dealDetail(ctx.user, ctx.params.id));
on('POST', '/api/deals', async (ctx) => ({ status: 201, data: crm.createDeal(ctx.user,ctx.body) }));
on('POST', '/api/deals/:id/notes', async ctx => crm.addDealNote(ctx.user, ctx.params.id, ctx.body));
on('PATCH', '/api/deals/:id', async (ctx) => crm.patchDeal(ctx.user,ctx.params.id,ctx.body));

// ---------------- sequences + queue ----------------
function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 10) throw fail(400, 'A sequence needs 1 to 10 steps');
  let prev = 0;
  steps.forEach((s, i) => {
    if (!['email', 'linkedin', 'call'].includes(s.channel || 'email')) throw fail(400, `Step ${i + 1}: unknown channel`);
    if (!String(s.body || '').trim()) throw fail(400, `Step ${i + 1}: body is empty`);
    const d = Number(s.day ?? 0);
    if (!Number.isInteger(d) || d < prev) throw fail(400, `Step ${i + 1}: day must be a whole number, not earlier than the previous step`);
    prev = d;
  });
  if ((steps[0].channel || 'email') === 'email' && !String(steps[0].subject || '').trim()) throw fail(400, 'Step 1 needs a subject');
  return steps.map((s) => ({ day: Number(s.day ?? 0), channel: s.channel || 'email', subject: s.subject || '', body: s.body, note: s.note || '' }));
}
const listSequences = () => all('SELECT * FROM sequences ORDER BY id').map((s) => ({ ...s, steps: JSON.parse(s.steps), active: get("SELECT count(*) n FROM enrollments WHERE sequence_id=? AND status='active'", s.id).n }));
on('GET','/api/sequences',listSequences);
on('POST', '/api/sequences', async (ctx) => {
  const steps = validateSteps(ctx.body.steps);
  if (!String(ctx.body.name || '').trim()) throw fail(400, 'Name required');
  return { id: Number(run('INSERT INTO sequences(name,steps,created_by,created_at) VALUES(?,?,?,?)', ctx.body.name.trim(), JSON.stringify(steps), ctx.user.id, now()).lastInsertRowid) };
});
on('PUT', '/api/sequences/:id', async (ctx) => {
  const steps = validateSteps(ctx.body.steps);
  run('UPDATE sequences SET name=?, steps=? WHERE id=?', String(ctx.body.name || 'Sequence').trim(), JSON.stringify(steps), Number(ctx.params.id));
  return { ok: true };
});
on('DELETE', '/api/sequences/:id', async (ctx) => {
  if (get("SELECT 1 x FROM enrollments WHERE sequence_id=? AND status='active'", Number(ctx.params.id))) throw fail(409, 'Sequence has active enrollments. Stop them first.');
  run('DELETE FROM enrollments WHERE sequence_id=?', Number(ctx.params.id)); run('DELETE FROM sequences WHERE id=?', Number(ctx.params.id)); return { ok: true };
});
on('POST', '/api/enroll', async (ctx) => {
  const { leadIds, sequenceId, mailboxId } = ctx.body;
  sequences.requireMailboxAccess(ctx.user,mailboxId);
  const out = { enrolled: 0, existing: 0, errors: [] };
  for (const id of leadIds || []) {
    try { S.mustLead(ctx.user, id); const r = S.enroll(Number(id), Number(sequenceId), mailboxId ? Number(mailboxId) : null, ctx.user.id); out[r.existing ? 'existing' : 'enrolled']++; }
    catch (e) { out.errors.push(`lead ${id}: ${e.message}`); }
  }
  return out;
});
on('GET', '/api/queue', async (ctx) => S.dueQueue(ctx.user));
on('POST', '/api/queue/:id/send', async (ctx) => {
  sequences.requireEnrollmentAccess(ctx.user,ctx.params.id);
  return sequences.sendStep(Number(ctx.params.id),ctx.user.id,ctx.body?.step);
});
on('POST', '/api/queue/:id/skip', async (ctx) => { sequences.requireEnrollmentAccess(ctx.user,ctx.params.id); sequences.skipStep(Number(ctx.params.id),ctx.user.id); return { ok: true }; });
on('POST', '/api/queue/:id/stop', async (ctx) => { sequences.requireEnrollmentAccess(ctx.user,ctx.params.id); sequences.stopEnrollment(Number(ctx.params.id)); return { ok: true }; });

// ---------------- mailboxes ----------------
const mailboxView = (m) => ({ id: m.id, provider: m.provider, email: m.email, status: m.status, daily_limit: m.daily_limit, last_sync: m.last_sync, last_error: m.last_error, sent_today: sequences.sentToday(m.id) });
on('GET', '/api/mailboxes', async (ctx) => all(ctx.user.role === 'admin' ? 'SELECT * FROM mailboxes' : 'SELECT * FROM mailboxes WHERE user_id=?', ...(ctx.user.role === 'admin' ? [] : [ctx.user.id])).map(mailboxView));
const ownMailbox = (u, id) => { const m = get('SELECT * FROM mailboxes WHERE id=?', Number(id)); if (!m || (m.user_id !== u.id && u.role !== 'admin')) throw fail(404, 'Mailbox not found'); return m; };
on('PATCH', '/api/mailboxes/:id', async (ctx) => {
  const m = ownMailbox(ctx.user, ctx.params.id);
  const lim = Math.max(1, Math.min(500, Number(ctx.body.daily_limit) || m.daily_limit));
  run('UPDATE mailboxes SET daily_limit=? WHERE id=?', lim, m.id); return { ok: true };
});
on('DELETE', '/api/mailboxes/:id', async (ctx) => { const m = ownMailbox(ctx.user, ctx.params.id); run("UPDATE enrollments SET status='stopped' WHERE mailbox_id=? AND status='active'", m.id); run('DELETE FROM mailboxes WHERE id=?', m.id); return { ok: true }; });
on('POST', '/api/mailboxes/:id/sync', async (ctx) => sequences.syncMailbox(ownMailbox(ctx.user, ctx.params.id)));
on('POST', '/api/mailboxes/:id/test', async (ctx) => {
  const m = ownMailbox(ctx.user, ctx.params.id);
  const { sendVia } = await import('./mail/index.js');
  await sendVia(m, { to: m.email, subject: 'SignalForge test email', text: 'This is a test from SignalForge. Your mailbox can send.', fromName: ctx.user.name });
  return { ok: true, sentTo: m.email };
});
on('POST', '/api/mailboxes/smtp', async (ctx) => {
  const { email, smtp, imap } = ctx.body;
  if (!validEmail(email) || !smtp?.host || !imap?.host) throw fail(400, 'Email, SMTP host and IMAP host are required');
  const secret = {
    smtp: { host: smtp.host, port: Number(smtp.port || 587), secure: !!smtp.secure, user: smtp.user || email, pass: smtp.pass },
    imap: { host: imap.host, port: Number(imap.port || 993), secure: imap.secure !== false, user: imap.user || email, pass: imap.pass },
  };
  try { await providers.smtp.verify(secret); } catch (e) { throw fail(400, `Could not connect: ${e.message}`); }
  return { id: saveMailbox(ctx.user.id, 'smtp', email.toLowerCase(), secret) };
});

for (const [name, mod, key] of [['google', providers.gmail, 'google'], ['outlook', providers.outlook, 'ms']]) {
  const provider = name === 'google' ? 'gmail' : 'outlook';
  on('GET', `/auth/${name}/start`, async (ctx) => {
    const c = cfg();
    if (!c[key].id || !c[key].secret) throw fail(400, `${provider === 'gmail' ? 'Gmail' : 'Outlook'} is not configured on this server. Set the client ID and secret (see README).`);
    return { redirect: mod.authUrl(c, signState({ u: ctx.user.id, p: provider }, c.secret)) };
  });
  on('GET', `/auth/${name}/callback`, async (ctx) => {
    const c = cfg(); const sp = ctx.url.searchParams;
    const back = (q) => ({ redirect: `${c.baseUrl}/#/settings?${q}` });
    if (sp.get('error')) return back(`error=${encodeURIComponent(sp.get('error_description') || sp.get('error'))}`);
    const st = readState(sp.get('state'), c.secret);
    if (!st || st.u !== ctx.user.id || st.p !== provider) return back('error=Sign-in+expired.+Try+connecting+again.');
    try {
      const r = await mod.exchange(c, sp.get('code'));
      saveMailbox(ctx.user.id, provider, r.email, r.secret);
      return back(`connected=${encodeURIComponent(r.email)}`);
    } catch (e) { return back(`error=${encodeURIComponent(e.message)}`); }
  });
}

// ---------------- settings, stats, misc ----------------
const settings = () => Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(k=>[k,getSetting(k)]));
on('GET','/api/settings',settings);
on('PUT', '/api/settings/:key', async (ctx) => {
  const k = ctx.params.key;
  if (!(k in DEFAULT_SETTINGS)) throw fail(404, 'Unknown setting');
  const v = ctx.body;
  if (k === 'routing') {
    if (Array.isArray(v) || !Object.entries(v).every(([kind,id]) =>
      signalTypes.includes(kind) && (id === null || (Number.isSafeInteger(id) && get('SELECT id FROM users WHERE id=?', id)))))
      throw fail(400, 'Choose a supported buying signal and an existing teammate');
  }
  if (k === 'sending') {
    if (!(v.startHour >= 0 && v.endHour <= 24 && v.startHour < v.endHour)) throw fail(400, 'Invalid sending hours');
    try { new Intl.DateTimeFormat('en-US', { timeZone: v.tz }); } catch { throw fail(400, 'Unknown time zone'); }
  }
  setSetting(k, { ...getSetting(k), ...v }); return getSetting(k);
}, { admin: true });
on('GET', '/api/stats', async (ctx) => S.stats(ctx.user));
on('GET', '/api/status', async (ctx) => S.setupStatus(ctx.user));
on('GET', '/api/stages', async () => STAGES);
function recentActivity(ctx) {
  const sc = S.scope(ctx.user);
  return all(`SELECT a.kind,a.text,a.at,a.lead_id,l.company FROM activity a LEFT JOIN leads l ON l.id=a.lead_id WHERE (a.lead_id IS NULL OR ${sc.sql.replace(/owner_id/g, 'l.owner_id')}) ORDER BY a.at DESC LIMIT 80`, ...sc.args);
}
on('GET','/api/activity',recentActivity);
// One consistent, permission-scoped read of the private workspace on startup.
const workspaceOnly = (method,path,fn,opts) => on(method,path,ctx=>{
  if(!ctx.user.space) throw fail(403,'Private workspace required');
  return fn(ctx);
},opts);
const overviewRoute={pattern:'/api/overview',handler:ctx=>({
  accounts:crm.listAccounts(ctx.user,'',true), leads:S.listLeads(ctx.user,{},true), deals:crm.listDeals(ctx.user), team:crm.listTeam(),
  stats:S.stats(ctx.user), activity:recentActivity(ctx), storage:ctx.storage,
  sequences:listSequences(), settings:settings(), tasks:crm.tasks(ctx.user)
})};
workspaceOnly('GET',overviewRoute.pattern,overviewRoute.handler);
workspaceOnly('GET','/api/tasks',ctx=>crm.tasks(ctx.user));
workspaceOnly('POST','/api/tasks',ctx=>crm.saveTask(ctx.user,null,ctx.body));
workspaceOnly('PATCH','/api/tasks/:id',ctx=>crm.saveTask(ctx.user,ctx.params.id,ctx.body));
workspaceOnly('POST','/api/leads/bulk',ctx=>S.bulkLeads(ctx.user,ctx.body));
workspaceOnly('GET','/api/workspaces/export',()=>{}, {admin:true});
on('GET', '/api/suppressions', async () => all('SELECT * FROM suppressions ORDER BY at DESC LIMIT 500'), { admin: true });
on('POST', '/mcp', async (ctx) => {
  const msgs = Array.isArray(ctx.body) ? ctx.body : [ctx.body];
  const out = [];
  for (const m of msgs) { const r = await handleMcp(ctx.user, m); if (r) out.push(r); }
  if (!out.length) return { status: 202, data: '' };
  return Array.isArray(ctx.body) ? out : out[0];
}, { bearerOnly: true });

// Vercel can invoke this route with a Project CRON_SECRET. No schedule is installed by default.
on('GET', '/api/cron', async (ctx) => {
  if (!process.env.CRON_SECRET) throw fail(404, 'Scheduled processing is not configured');
  if (!sameSecret(ctx.req.headers.authorization, `Bearer ${process.env.CRON_SECRET}`)) throw fail(401, 'Not authorized');
  const t = now(); const lease = token();
  const r = run(`INSERT INTO runtime_leases(name,owner,expires_at) VALUES('mail-cron',?,?)
    ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at
    WHERE runtime_leases.expires_at<=?`,lease,t+120000,t);
  if (!Number(r.changes)) return {ok:true,skipped:'already running'};
  try {
    const result = await sequences.tick();
    return {ok:result.errors.length===0, synced:result.synced, sent:result.sent, errorCount:result.errors.length};
  } finally {
    run("DELETE FROM runtime_leases WHERE name='mail-cron' AND owner=?",lease);
  }
}, { public:true });

// ---------------- dispatcher ----------------
export async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://x');
    try {
      const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!route) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw fail(404, 'Not found');
        return serveStatic(url.pathname, res);
      }
      const params = {}; const m = route.re.exec(url.pathname); route.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      let user = null;
      if (!route.public) {
        const a = authenticate(req);
        if (!a) { if (route.bearerOnly) return send(res, 401, { error: 'Bearer API key required' }, { 'www-authenticate': 'Bearer' }); if (url.pathname.startsWith('/auth/')) return send(res, 302, '', { location: '/#/login' }); throw fail(401, 'Sign in required'); }
        if (route.bearerOnly && a.via !== 'key') throw fail(401, 'Bearer API key required');
        // CSRF guard for cookie sessions: state-changing requests must carry our custom header.
        if (a.via === 'cookie' && req.method !== 'GET' && req.headers['x-sf'] !== '1') throw fail(403, 'Missing X-SF header');
        user = a.user;
        const expected=req.headers['x-sf-member'];
        if(expected && expected!==(user.space?'workspace-':'outbound-')+user.id)
          throw fail(401,'Your signed-in account changed. Reload this page.');
        if (route.admin && user.role !== 'admin') throw fail(403, 'Admins only');
      }
      let body = {};
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        const raw = req.readableEnded ? req.body : await readBody(req);
        if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
          if (String(raw).length) { try { body = JSON.parse(raw); } catch { throw fail(400, 'Body must be JSON'); } }
        } else if (raw != null) body = raw;
        if (!body || typeof body !== 'object') throw fail(400, 'Body must be a JSON object or array');
      }
      const context = {req,res,url,params,body,user};
      const out = user?.space ? await spaces.handle(route,context) : await route.handler(context);
      if (out?.redirect) return send(res, 302, '', { location: out.redirect });
      if (out && out.data !== undefined && out.status) return send(res, out.status, out.data, out.headers);
      return send(res, 200, out ?? { ok: true });
    } catch (e) {
      const status = e.status || (e.upstream ? 502 : /connect|ECONN|ENOTFOUND|timeout|SMTP|IMAP|closed/i.test(e.message) && !e.stack?.includes('node:sqlite') ? 502 : 500);
      const hosted = process.env.VERCEL === '1';
      if (status === 500 || (status === 502 && hosted)) console.error('[error]', req.method, url.pathname, hosted ? (e.code || e.name) : e);
      send(res, status, { error: status === 500 ? 'Server error' : status === 502 ? (hosted ? 'A provider or database is temporarily unavailable' : `Mail or API provider error: ${e.message}`) : e.message });
    }
}
export function createApp() { return http.createServer(handleRequest); }

function serveStatic(p, res) {
  const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

export function bootstrapData() {
  run('INSERT INTO sequences(name,steps,created_at) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM sequences)',
    'Proof-first outreach (4 steps)', JSON.stringify(sequences.DEFAULT_SEQUENCE), now());
}

let initialized = false;
export function initializeApp({vercel=false} = {}) {
  if (vercel) process.env.VERCEL = '1';
  if (initialized) return;
  openDb();
  bootstrapData();
  initialized = true;
}

let ticking = false;
export function startScheduler(ms = cfg().schedulerMs) {
  const id = setInterval(async () => {
    if (ticking) return; ticking = true;
    try { const r = await sequences.tick(); if (r.sent || r.errors.length) console.log('[scheduler]', JSON.stringify(r)); }
    catch (e) { console.error('[scheduler]', e.message); } finally { ticking = false; }
  }, ms);
  id.unref?.();
  return id;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const c = cfg();
  initializeApp();
  createApp().listen(c.port, () => console.log(`SignalForge on ${c.baseUrl} (data: ${c.dataDir})`));
  startScheduler();
}
