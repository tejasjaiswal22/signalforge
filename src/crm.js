import { all, get, run, tx, now } from './db.js';
import { mustLead } from './service.js';
import { fail } from './errors.js';

export const DEAL_STAGES = ['qualified', 'discovery', 'proposal', 'won', 'lost'];
const leadAccess = (u) => u.role === 'admin'
  ? { sql: '1=1', args: [] } : { sql: '(l.owner_id=? OR l.owner_id IS NULL)', args: [u.id] };
const dealAccess = (u) => u.role === 'admin'
  ? { sql: '1=1', args: [] } : { sql: '(d.owner_id=? OR d.created_by=?)', args: [u.id, u.id] };
const SELECT_DEALS = `SELECT d.*, a.name AS account_name, COALESCE(NULLIF(o.name,''),o.email) AS owner_name
  FROM crm_deals d JOIN crm_accounts a ON a.id=d.account_id JOIN users o ON o.id=d.owner_id`;
const safeJson = (v) => v ? JSON.parse(v) : null;
const canEdit = (u, d) => u.role === 'admin' || d.owner_id === u.id;
const present = (u, d) => {
  const { amount_cents, source_signal, source_contact, source_lead_id, ...fields } = d;
  return { ...fields, amount: amount_cents == null ? null : amount_cents / 100, source_signal: safeJson(source_signal), can_edit: canEdit(u, d) };
};
const text = (v, max, label, required = false) => {
  if (v != null && typeof v !== 'string') throw fail(400, `${label} must be text`);
  const s = v?.trim() || null;
  if ((!s && required) || (s && s.length > max)) throw fail(400, `${label}: ${required ? 'enter 1 to' : 'maximum'} ${max} characters`);
  return s;
};
const date = (v, label) => {
  const s = text(v, 10, label);
  if (!s) return null;
  const d = new Date(s + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(d.valueOf()) || d.toISOString().slice(0,10) !== s)
    throw fail(400, `${label} must be a real date in YYYY-MM-DD format`);
  return s;
};
const amountInCents = (v) => {
  if (v == null || v === '') return null;
  if (!(typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d{1,2})?$/.test(v))) ||
      !Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 1e12 ||
      Math.abs(Number(v) * 100 - Math.round(Number(v) * 100)) > 1e-6)
    throw fail(400, 'Amount must be non-negative, with up to two decimal places');
  return Math.round(Number(v) * 100);
};
const validId = (id) => Number.isSafeInteger(Number(id)) && Number(id) > 0;
function normalize(body, d) {
  const pick = (key, fallback) => Object.hasOwn(body, key) ? body[key] : fallback;
  const owner = pick('owner_id', d.owner_id);
  if (!validId(owner) || !get('SELECT id FROM users WHERE id=?', Number(owner))) throw fail(400, 'Choose a current teammate as deal owner');
  const stage = pick('stage', d.stage);
  if (!DEAL_STAGES.includes(stage)) throw fail(400, 'Unknown deal stage');
  const currency = (text(pick('currency', d.currency), 3, 'Currency', true) || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw fail(400, 'Use a three-letter currency code');
  const nextStep = text(pick('next_step', d.next_step), 500, 'Next step');
  if (!nextStep && !['won', 'lost'].includes(stage)) throw fail(400, 'Add a next step for this open deal');
  return {
    title: text(pick('title', d.title), 160, 'Deal title', true), owner_id: Number(owner), stage, currency,
    amount_cents: Object.hasOwn(body,'amount') ? amountInCents(body.amount) : d.amount_cents,
    expected_close_date: date(pick('expected_close_date', d.expected_close_date), 'Expected close'),
    next_step: nextStep, next_step_due: date(pick('next_step_due', d.next_step_due), 'Next step due'),
  };
}
function mustDeal(u, id) {
  const s = dealAccess(u);
  const d = get(`${SELECT_DEALS} WHERE d.id=? AND ${s.sql}`, Number(id), ...s.args);
  if (!d) throw fail(404, 'Deal not found');
  return d;
}
const change = (dealId, u, kind, note, at) => run(
  'INSERT INTO crm_deal_activity(deal_id,user_id,kind,text,at) VALUES (?,?,?,?,?)', dealId,u.id,kind,note,at
);
export function listDeals(u) {
  const s = dealAccess(u);
  return all(`${SELECT_DEALS} WHERE ${s.sql} ORDER BY d.updated_at DESC,d.id DESC`, ...s.args).map(d => present(u,d));
}
export function dealInsights(u) {
  const d = dealAccess(u);
  const rows = all(`SELECT d.stage,d.amount_cents,d.currency,d.source_signal FROM crm_deals d WHERE ${d.sql}`, ...d.args);
  const grouped = new Map();
  for (const row of rows) {
    const kind = safeJson(row.source_signal)?.kind || 'no recorded signal';
    const g = grouped.get(kind) || { kind, qualified:0, open:0, won:0, lost:0, won_value_cents:new Map() };
    grouped.set(kind,g);
    g.qualified++;
    if (row.stage === 'won') {
      g.won++;
      if (row.amount_cents != null) g.won_value_cents.set(row.currency,(g.won_value_cents.get(row.currency) || 0)+row.amount_cents);
    } else if (row.stage === 'lost') g.lost++;
    else g.open++;
  }
  return [...grouped.values()].map(({won_value_cents,...g}) => ({
    ...g, won_value:[...won_value_cents].sort(([a],[b]) => a.localeCompare(b)).map(([currency,cents]) => ({currency,amount:cents/100})),
  })).sort((a,b) => b.qualified-a.qualified || a.kind.localeCompare(b.kind));
}
export function dealDetail(u, id) {
  const d = mustDeal(u,id);
  const l = d.source_lead_id;
  return { ...present(u,d),
    activity: all(`SELECT e.kind,e.text,e.at,COALESCE(NULLIF(a.name,''),a.email) actor
      FROM crm_deal_activity e JOIN users a ON a.id=e.user_id WHERE e.deal_id=? ORDER BY e.at DESC,e.id DESC LIMIT 50`,d.id),
    source_lead: l == null ? null : safeJson(d.source_contact),
    messages: l == null ? [] : all(`SELECT direction,subject,snippet,at FROM messages
      WHERE lead_id=? AND at<=? ORDER BY at DESC,id DESC LIMIT 15`,l,d.created_at),
  };
}
export function createDeal(u, body) {
  if (!validId(body.lead_id)) throw fail(400, 'Choose a source lead');
  const l = mustLead(u,body.lead_id);
  const link = get('SELECT account_id FROM crm_lead_links WHERE lead_id=?',l.id);
  if (!link) throw fail(409,'The lead is not linked to an account');
  const defaults = { owner_id:u.id, stage:'qualified', currency:'USD', amount_cents:null };
  const clean = normalize({...body,stage:'qualified'},defaults);
  const visible = leadAccess(u);
  const signal = get(`SELECT s.id,s.kind,s.text,s.url,s.detected_at FROM signals s JOIN crm_lead_links x ON x.lead_id=s.lead_id
    JOIN leads l ON l.id=x.lead_id WHERE x.account_id=? AND ${visible.sql} ORDER BY s.detected_at DESC,s.id DESC LIMIT 1`,
    link.account_id,...visible.args);
  const t = now();
  const id = tx(() => {
    const r = run(`INSERT INTO crm_deals(account_id,source_lead_id,source_signal,source_contact,title,stage,owner_id,created_by,
      amount_cents,currency,expected_close_date,next_step,next_step_due,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      link.account_id,l.id,signal ? JSON.stringify(signal) : null,JSON.stringify({id:l.id,contact_name:l.contact_name,email:l.email}),
      clean.title,clean.stage,clean.owner_id,u.id,
      clean.amount_cents,clean.currency,clean.expected_close_date,clean.next_step,clean.next_step_due,t,t);
    const id = Number(r.lastInsertRowid);
    const owner = get("SELECT COALESCE(NULLIF(name,''),email) name FROM users WHERE id=?",clean.owner_id);
    change(id,u,'handoff',`Qualified from outbound and assigned to ${owner.name}.`,t);
    const paused = run("UPDATE enrollments SET status='stopped' WHERE lead_id=? AND status='active'",l.id);
    if (Number(paused.changes)) change(id,u,'outreach','Active outbound sequence stopped at handoff.',t);
    return id;
  });
  return dealDetail(u,id);
}
export function addDealNote(u, id, body) {
  const note = text(body.text, 2000, 'Note', true);
  return tx(() => {
    const d = mustDeal(u, id);
    if (!canEdit(u, d)) throw fail(403, 'Only the owner or an admin can add notes');
    const at = now();
    change(d.id, u, 'note', note, at);
    run('UPDATE crm_deals SET updated_at=? WHERE id=?', at, d.id);
    return {ok:true};
  });
}
export function patchDeal(u, id, body) {
  const d = mustDeal(u,id);
  if (!canEdit(u,d)) throw fail(403, 'Only the owner or an admin can edit this deal');
  const clean = normalize(body,d);
  const changed = Object.keys(clean).filter(k => clean[k] !== d[k]);
  if (!changed.length) return dealDetail(u,d.id);
  const t = now();
  tx(() => {
    run(`UPDATE crm_deals SET ${changed.map(k => k+'=?').join(',')},updated_at=? WHERE id=?`,
      ...changed.map(k => clean[k]),t,d.id);
    if (changed.includes('stage')) change(d.id,u,'stage',`Stage: ${d.stage} → ${clean.stage}`,t);
    if (changed.includes('owner_id')) {
      const assignee = get("SELECT COALESCE(NULLIF(name,''),email) name FROM users WHERE id=?",clean.owner_id);
      change(d.id,u,'handoff',`Reassigned to ${assignee.name}.`,t);
    }
    if (changed.some(k => !['stage','owner_id'].includes(k))) change(d.id,u,'updated', 'Deal details updated.',t);
  });
  if (u.role !== 'admin' && u.id !== clean.owner_id && u.id !== d.created_by) return {id:d.id, reassigned:true};
  return dealDetail(u,d.id);
}
export const listTeam = () => all("SELECT id,name,email FROM users ORDER BY COALESCE(NULLIF(name,''),email),id");

export function listAccounts(u, q, complete=false) {
  const l = leadAccess(u), d = dealAccess(u);
  const term = String(q || '').trim().slice(0,160);
  return all(`SELECT a.id,a.name,a.domain,COALESCE(lc.n,0) contact_count,COALESCE(dc.n,0) deal_count
    FROM crm_accounts a
    LEFT JOIN (SELECT x.account_id,count(DISTINCT x.contact_id)n FROM crm_lead_links x
      JOIN leads l ON l.id=x.lead_id WHERE ${l.sql} GROUP BY x.account_id) lc ON lc.account_id=a.id
    LEFT JOIN (SELECT d.account_id,count(*)n FROM crm_deals d WHERE ${d.sql} GROUP BY d.account_id) dc ON dc.account_id=a.id
    WHERE (lc.account_id IS NOT NULL OR dc.account_id IS NOT NULL)
      AND (?='' OR a.name LIKE ? OR a.domain LIKE ?)
    ORDER BY a.name COLLATE NOCASE,a.id LIMIT ?`,...l.args,...d.args,term,`%${term}%`,`%${term}%`,complete?-1:200);
}
export function accountDetail(u, id) {
  const l = leadAccess(u), d = dealAccess(u);
  id = Number(id);
  const a = get(`SELECT a.id,a.name,a.domain FROM crm_accounts a WHERE a.id=? AND (
    EXISTS(SELECT 1 FROM crm_lead_links x JOIN leads l ON l.id=x.lead_id WHERE x.account_id=a.id AND ${l.sql})
    OR EXISTS(SELECT 1 FROM crm_deals d WHERE d.account_id=a.id AND ${d.sql}))`,id,...l.args,...d.args);
  if (!a) throw fail(404,'Account not found');
  const deals = all(`${SELECT_DEALS} WHERE d.account_id=? AND ${d.sql} ORDER BY d.updated_at DESC,d.id DESC`,id,...d.args).map(x => present(u,x));
  const contacts = all(`SELECT c.id,l.contact_name AS name,l.email,l.title,min(l.id) lead_id FROM crm_lead_links x
    JOIN leads l ON l.id=x.lead_id JOIN crm_contacts c ON c.id=x.contact_id
    WHERE x.account_id=? AND ${l.sql} GROUP BY c.id ORDER BY l.contact_name COLLATE NOCASE,c.id`,id,...l.args);
  const signals = all(`SELECT s.id,s.kind,s.text,s.url,s.detected_at FROM signals s
    JOIN crm_lead_links x ON x.lead_id=s.lead_id JOIN leads l ON l.id=x.lead_id WHERE x.account_id=? AND ${l.sql}
    ORDER BY s.detected_at DESC,s.id DESC LIMIT 100`,id,...l.args);
  for (const deal of deals) if (deal.source_signal && !signals.some(s => s.id === deal.source_signal.id)) signals.push(deal.source_signal);
  return { ...a, contacts, signals: signals.sort((a,b) => b.detected_at-a.detected_at).slice(0,100), deals,
    activity:all(`SELECT e.kind,e.text,e.at FROM activity e JOIN crm_lead_links x ON x.lead_id=e.lead_id
      JOIN leads l ON l.id=x.lead_id WHERE x.account_id=? AND ${l.sql} ORDER BY e.at DESC,e.id DESC LIMIT 30`,id,...l.args) };
}

// Recheck access to the linked record on every read, including after a handoff.
export function tasks(u,id=null) {
  const admin=u.role==='admin';
  const where=admin ? '1=1' : '(t.owner_id=? AND (t.lead_id IS NULL OR l.owner_id IS NULL OR l.owner_id=?) AND (t.deal_id IS NULL OR d.owner_id=? OR d.created_by=?))';
  const args=admin?[]:[u.id,u.id,u.id,u.id];
  if(id!==null) args.push(Number(id));
  return all(`SELECT t.*, COALESCE(NULLIF(o.name,''),o.email) owner_name,
    COALESCE(d.title,NULLIF(l.company,''),NULLIF(l.contact_name,''),l.domain,l.email) linked_name
    FROM crm_tasks t JOIN users o ON o.id=t.owner_id
    LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN crm_deals d ON d.id=t.deal_id
    WHERE ${where} ${id===null?'':'AND t.id=?'} ORDER BY t.completed_at IS NOT NULL,t.due,t.id`,...args);
}
export function saveTask(u,id,body) {
  const old=id===null?null:tasks(u,id)[0];
  if(id!==null && !old) throw fail(404,'Task not found');
  if(old && ('lead_id' in body || 'deal_id' in body)) throw fail(400,'Task links cannot be changed');
  const pick=key=>Object.hasOwn(body,key)?body[key]:old?.[key];
  const title=text(pick('title'),200,'Task',true);
  const due=date(pick('due'),'Due date');
  if(!due) throw fail(400,'Choose a due date');
  if('done' in body && typeof body.done!=='boolean') throw fail(400,'Choose open or done');
  const owner=pick('owner_id')??u.id;
  if(u.role!=='admin' && owner!==u.id) throw fail(403,'Only admins can assign to a teammate');
  const assignee=Number.isSafeInteger(owner) && get('SELECT id,role FROM users WHERE id=?',owner);
  if(!assignee) throw fail(400,'Choose a current teammate');
  const lead=pick('lead_id')??null, deal=pick('deal_id')??null;
  if((lead!==null && deal!==null) || [lead,deal].some(k=>k!==null && (!Number.isSafeInteger(k) || k<=0)))
    throw fail(400,'Choose one lead or deal');
  if(lead) mustLead(u,lead);
  if(deal) mustDeal(u,deal);
  try {
    if(lead) mustLead(assignee,lead);
    if(deal) mustDeal(assignee,deal);
  } catch (e) {
    if(e.status!==404) throw e;
    throw fail(400,'Assign this task to someone with access to the linked record');
  }
  const at=now(), completed=body.done===true?(old?.completed_at||at):body.done===false?null:old?.completed_at??null;
  if(old) {
    run('UPDATE crm_tasks SET title=?,owner_id=?,due=?,completed_at=?,updated_at=? WHERE id=?',title,owner,due,completed,at,old.id);
  } else {
    id=Number(run(`INSERT INTO crm_tasks(title,owner_id,created_by,due,lead_id,deal_id,completed_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`,title,owner,u.id,due,lead,deal,completed,at,at).lastInsertRowid);
  }
  const event=!old?'Created':completed&&!old.completed_at?'Completed':!completed&&old.completed_at?'Reopened':'Updated';
  if(deal) change(deal,u,'task',event+' task · '+title,at);
  if(lead) run('INSERT INTO activity(lead_id,user_id,kind,text,at) VALUES(?,?,?,?,?)',lead,u.id,'task',event+' task · '+title,at);
  return tasks(u,id)[0];
}
