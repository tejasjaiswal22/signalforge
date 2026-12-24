import { all, get, run, now, tx, logActivity, getSetting } from './db.js';
import { employeeCount, suppress, upsertLead, setStage, importCsv, checkMx, STAGES } from './leads.js';
import { scoreLead, tier } from './scoring.js';
import { addSignal, detectHiring, discover, listSignals } from './signals.js';
import { enrichLead } from './enrich.js';
import { enroll, dueQueue, sendStep, skipStep } from './sequences.js';
import { emailKey, routedOwner } from '../public/rules.js';
import { fail } from './errors.js';
import { cfg } from './config.js';

export const scope = (u) => (u.role === 'admin' ? { sql: '1=1', args: [] } : { sql: '(owner_id=? OR owner_id IS NULL)', args: [u.id] });

export function canSee(u, lead) { return u.role === 'admin' || lead.owner_id == null || lead.owner_id === u.id; }
export function mustLead(u, id) {
  const l = get('SELECT * FROM leads WHERE id=?', Number(id));
  if (!l || !canSee(u, l)) throw Object.assign(new Error('Lead not found'), { status: 404 });
  return l;
}

export function listLeads(u, { stage, q, minScore, limit = 300, offset = 0 } = {}, complete = false) {
  const s = scope(u); const w = [s.sql]; const a = [...s.args];
  if (stage) { w.push('stage=?'); a.push(stage); }
  if (minScore) { w.push('score>=?'); a.push(Number(minScore)); }
  if (q) { w.push('(company LIKE ? OR contact_name LIKE ? OR email LIKE ? OR domain LIKE ?)'); a.push(...Array(4).fill(`%${q}%`)); }
  const rows = all(`SELECT leads.*, EXISTS(SELECT 1 FROM suppressions WHERE email=lower(leads.email)) suppressed, (SELECT json_object('text',text,'kind',kind,'detected_at',detected_at,'url',url)
      FROM signals WHERE lead_id=leads.id ORDER BY detected_at DESC,id DESC LIMIT 1) latest_signal,
      (SELECT COALESCE(NULLIF(name,''),email) FROM users WHERE id=leads.owner_id) owner_name
    FROM leads WHERE ${w.join(' AND ')} ORDER BY score DESC, id ASC LIMIT ? OFFSET ?`, ...a,
      complete ? -1 : Math.max(1,Math.min(Math.trunc(Number(limit)) || 300,1000)),
      Number.isSafeInteger(Number(offset)) ? Math.max(0,Number(offset)) : 0);
  const checks=workspaceChecks(u);
  return rows.map(({latest_signal,...l}) => ({ ...l, suppressed:!!l.suppressed,...checks(l), tier: tier(l.score), signal: latest_signal ? JSON.parse(latest_signal) : null }));
}

function workspaceChecks(u) {
  if(!u.space) return ()=>({});
  const deals=new Set(all('SELECT DISTINCT source_lead_id id FROM crm_deals WHERE source_lead_id IS NOT NULL').map(r=>r.id));
  const blocked=new Set(all("SELECT email FROM suppressions UNION SELECT email FROM leads WHERE stage='unsubscribed' AND email IS NOT NULL").map(r=>emailKey(r.email)).filter(Boolean));
  return lead=>({has_deal:deals.has(lead.id),suppressed:blocked.has(emailKey(lead.email))});
}

export function leadDetail(u, id) {
  const l = mustLead(u, id);
  return { ...l, tier: tier(l.score), score_reasons: l.score_reasons ? JSON.parse(l.score_reasons) : [], signals: listSignals(l.id),
    suppressed: !!l.email && !!get('SELECT 1 FROM suppressions WHERE email=?',l.email.toLowerCase()),
    ...workspaceChecks(u)(l),
    messages: all('SELECT id,direction,subject,snippet,at FROM messages WHERE lead_id=? ORDER BY at DESC LIMIT 50', l.id),
    enrollments: all('SELECT e.*, s.name sequence_name FROM enrollments e JOIN sequences s ON s.id=e.sequence_id WHERE lead_id=?', l.id),
    activity: all('SELECT kind,text,at FROM activity WHERE lead_id=? ORDER BY at DESC LIMIT 30', l.id) };
}

// Only new leads are routed automatically. Never steal an existing account on re-import.
export function newLeadRouter() {
  const rules = getSetting('routing');
  const team = Object.values(rules).some(Boolean) ? all('SELECT id,name,email FROM users') : [];
  return (id,kind) => {
    const who = routedOwner(rules,kind,team,null);
    if (!who) return;
    const owner = team.find(u => u.id === who);
    run('UPDATE leads SET owner_id=? WHERE id=?', who,id);
    logActivity(id,null,'routing',kind + ' routed to ' + (owner.name || owner.email));
  };
}

export async function createLead(u, input) {
  const r = upsertLead(input, u.id, input.source || 'manual', { allowCrossOwner: u.role === 'admin' });
  if (r.error) throw Object.assign(new Error(r.error), { status: 400 });
  if (input.signal) addSignal(r.id, { kind: input.signal_kind || 'manual', text: input.signal, url: input.signal_url || null });
  if (r.created && input.signal) newLeadRouter()(r.id, input.signal_kind || 'manual');
  const score = await scoreLead(r.id, { useLlm: false });
  return { ...r, ...score };
}

const EDITABLE = ['company', 'domain', 'industry', 'size', 'country', 'contact_name', 'first_name', 'title', 'email', 'email_status', 'linkedin', 'phone', 'notes', 'owner_id'];
export function patchLead(u, id, body) {
  const l = mustLead(u, id);
  if (u.role === 'admin' && body.owner_id != null && (!Number.isSafeInteger(body.owner_id) || !get('SELECT id FROM users WHERE id=?',body.owner_id)))
    throw Object.assign(new Error('Choose a current teammate'),{status:400});
  if ('email' in body) {
    const next = String(body.email || '').trim().toLowerCase();
    if (next !== (l.email || '').toLowerCase() && !['invalid','risky'].includes(body.email_status)) body.email_status = 'unknown';
  }
  if(u.space && 'size' in body && String(body.size??'').trim()){
    body.size=employeeCount(body.size);
    if(!body.size) throw fail(400,'Enter a positive whole number of employees');
  }
  if(u.space && 'contact_name' in body && !('first_name' in body) && body.contact_name!==l.contact_name)
    body.first_name=String(body.contact_name||'').trim().split(/\s+/)[0];
  const sets = []; const vals = [];
  for (const k of EDITABLE) if (k in body) {
    if (k === 'owner_id' && u.role !== 'admin') continue;
    if (k === 'email_status' && !['unknown', 'verified', 'risky', 'invalid'].includes(body[k])) continue;
    if (k === 'email') body[k] = body[k] ? String(body[k]).trim().toLowerCase() : null;
    sets.push(`${k}=?`); vals.push(body[k] === '' ? null : body[k]);
  }
  if (sets.length) run(`UPDATE leads SET ${sets.join(',')}, updated_at=? WHERE id=?`, ...vals, now(), l.id);
  if (u.role === 'admin' && 'owner_id' in body && body.owner_id !== l.owner_id) {
    const assignee = body.owner_id ? get('SELECT name,email FROM users WHERE id=?',body.owner_id) : null;
    logActivity(l.id,u.id,'routing',assignee ? 'Assigned to ' + (assignee.name || assignee.email) : 'Unassigned');
  }
  if (body.stage) {
    if(u.space && l.stage==='unsubscribed' && body.stage!=='unsubscribed')
      throw fail(409,'Opted-out leads must stay unsubscribed');
    setStage(l.id, body.stage, u.id);
    if(u.space && body.stage==='unsubscribed'){
      suppress(l.email,'unsubscribed');
      if(body.email && body.email!==l.email) suppress(body.email,'unsubscribed');
    }
  }
  return get('SELECT * FROM leads WHERE id=?', l.id);
}

export function deleteLead(u, id) {
  const l = mustLead(u, id);
  tx(() => {
    for (const t of ['signals', 'enrollments', 'messages', 'activity']) run(`DELETE FROM ${t} WHERE lead_id=?`, l.id);
    run('DELETE FROM leads WHERE id=?', l.id);
  });
}

export async function importLeads(u, csv, skipMatches=false) {
  const r = importCsv(csv, u.id, addSignal, { skipMatches, allowCrossOwner: u.role === 'admin', routeNew: newLeadRouter() });
  if (!r.ids) return r;
  for (const id of r.ids) await scoreLead(id, { useLlm: false });
  return r;
}

export async function rescoreAll(u, { useLlm = false } = {}) {
  let n = 0;
  for (const l of all(`SELECT id FROM leads WHERE ${scope(u).sql}`, ...scope(u).args)) { await scoreLead(l.id, { useLlm }); n++; }
  return { rescored: n };
}

export const stats = (u) => {
  const s = scope(u);
  const leadsByStage = Object.fromEntries(STAGES.map((st) => [st, 0]));
  for (const r of all(`SELECT stage, count(*) n FROM leads WHERE ${s.sql} GROUP BY stage`, ...s.args)) leadsByStage[r.stage] = r.n;
  const mine = u.role === 'admin' ? '' : 'AND mailbox_id IN (SELECT id FROM mailboxes WHERE user_id=?)';
  const ma = u.role === 'admin' ? [] : [u.id];
  const since = now() - 30 * 86400000;
  const sent = get(`SELECT count(*) n FROM messages WHERE direction='out' AND at>=? ${mine}`, since, ...ma).n;
  // Cohort: replied leads must be among those contacted in the same window and mailbox.
  const replies = get(`SELECT count(DISTINCT lead_id) n FROM messages
    WHERE direction='out' AND at>=? ${mine} AND EXISTS(SELECT 1 FROM messages reply
      WHERE reply.lead_id=messages.lead_id AND reply.mailbox_id=messages.mailbox_id
        AND reply.direction='in' AND reply.at>=messages.at)`, since, ...ma).n;
  const contacted = get(`SELECT count(DISTINCT lead_id) n FROM messages WHERE direction='out' AND at>=? ${mine}`, since, ...ma).n;
  return { leadsByStage, total: Object.values(leadsByStage).reduce((a, b) => a + b, 0), sent30d: sent, replied30d: replies,
    replyRate: contacted ? Math.round((replies / contacted) * 1000) / 10 : null,
    tierA: get(`SELECT count(*) n FROM leads WHERE score>=75 AND ${s.sql}`, ...s.args).n,
    queueDue: dueQueue(u).length };
};

export function setupStatus(u) {
  const c = cfg();
  const mbs = all(u.role === 'admin' ? 'SELECT id,provider,email,status FROM mailboxes' : 'SELECT id,provider,email,status FROM mailboxes WHERE user_id=?', ...(u.role === 'admin' ? [] : [u.id]));
  return {
    mailboxes: mbs,
    providers: { gmail: !!(c.google.id && c.google.secret), outlook: !!(c.ms.id && c.ms.secret), smtp_imap: true },
    intelligence: { ai_fit: !!c.anthropic.key, exa_discovery: !!c.exa.key, apollo_enrichment: !!c.apollo.key, hn_discovery: true, job_board_hiring_signals: true },
    sending: getSetting('sending'), icp: getSetting('icp'),
    next: [!mbs.length && 'Connect a mailbox (Gmail, Outlook or SMTP/IMAP)', !get('SELECT 1 x FROM leads') && 'Import leads or add one', 'Add a buying signal to each lead before sending'].filter(Boolean),
  };
}

export { addSignal, detectHiring, discover, enrichLead, enroll, dueQueue, sendStep, skipStep, scoreLead, checkMx, logActivity };

// A single private workspace write, with no enrollment or provider side effects.
export function bulkLeads(user,{ids,stage,owner_id}) {
  if(!Array.isArray(ids) || !ids.length || ids.length>100 || new Set(ids).size!==ids.length ||
    !ids.every(id=>Number.isSafeInteger(id) && id>0)) throw fail(400,'Select 1 to 100 different leads');
  if((stage===undefined)===(owner_id===undefined)) throw fail(400,'Choose one change');
  if(stage!==undefined && !['new','contacted','replied','meeting','won','lost'].includes(stage))
    throw fail(400,'Choose a manual stage');
  if(owner_id!==undefined && user.role!=='admin') throw fail(403,'Only admins can assign leads');
  return tx(()=>{
    const rows=ids.map(id=>mustLead(user,id));
    if(stage && rows.some(l=>l.stage==='unsubscribed')) throw fail(409,'Deselect opted-out leads first');
    const changes=rows.filter(l=>stage ? l.stage!==stage : l.owner_id!==owner_id);
    for(const row of changes) patchLead(user,row.id,stage?{stage}:{owner_id});
    return {changed:changes.length};
  });
}
