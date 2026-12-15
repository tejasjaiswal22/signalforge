import dns from 'node:dns/promises';
import { all, get, run, now, logActivity } from './db.js';
import { emailKey } from './mail/util.js';
import { fail } from './errors.js';

export const STAGES = ['new', 'sequenced', 'contacted', 'replied', 'meeting', 'won', 'lost', 'unsubscribed'];
const FREE = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'proton.me', 'protonmail.com', 'aol.com']);

// RFC 4180 CSV parser (quotes, escaped quotes, newlines inside quotes).
export function parseCsv(text) {
  const rows = []; let row = []; let f = ''; let inQ = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else inQ = false; } else f += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some((x) => x.trim())) rows.push(row); row = []; }
    else f += ch;
  }
  row.push(f); if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

const ALIASES = {
  company: ['company', 'company name', 'organization', 'account', 'organisation'],
  domain: ['domain', 'website', 'url', 'company website', 'company domain'],
  first_name: ['first name', 'first_name', 'firstname', 'first'],
  last_name: ['last name', 'last_name', 'lastname', 'last'],
  contact_name: ['name', 'full name', 'contact', 'contact name', 'person'],
  title: ['title', 'job title', 'role', 'position'],
  email: ['email', 'email address', 'work email', 'e-mail'],
  email_status: ['email status', 'email_status', 'verification', 'email verification'],
  linkedin: ['linkedin', 'linkedin url', 'linkedin profile', 'person linkedin url'],
  phone: ['phone', 'mobile', 'phone number'],
  country: ['country', 'location', 'geo'],
  industry: ['industry', 'vertical', 'sector'],
  size: ['size', 'employees', 'company size', 'headcount', '# employees'],
  signal: ['signal', 'buying signal', 'trigger'],
  signal_kind: ['signal kind', 'signal_kind', 'signal type', 'buying signal type', 'trigger type'],
  signal_url: ['signal url', 'signal_url', 'signal link', 'source url'],
  notes: ['notes', 'note', 'comment'],
};

export function mapHeaders(headers) {
  const m = {};
  headers.forEach((h, i) => {
    const k = h.trim().toLowerCase();
    for (const [field, names] of Object.entries(ALIASES)) if (names.includes(k) && m[field] === undefined) m[field] = i;
  });
  return m;
}

export const cleanDomain = (v) => {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return '';
  return s.replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
};
export const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '').trim());
const firstOf = (n) => String(n || '').trim().split(/\s+/)[0] || '';
const normStatus = (s) => {
  const v = String(s || '').trim().toLowerCase();
  if (['verified', 'valid', 'deliverable', 'safe'].includes(v)) return 'verified';
  if (['invalid', 'bounced', 'undeliverable'].includes(v)) return 'invalid';
  if (['catch-all', 'catch all', 'catchall', 'risky', 'accept_all', 'accept-all'].includes(v)) return 'risky';
  return 'unknown';
};

export function findExisting({ email, domain, contact_name, company }) {
  if (email) {
    const key = emailKey(email);
    const hit = all('SELECT * FROM leads WHERE email IS NOT NULL').find((l) => emailKey(l.email) === key);
    if (hit) return hit;
  }
  if (domain && contact_name) return get('SELECT * FROM leads WHERE domain=? AND lower(contact_name)=lower(?)', domain, contact_name);
  if (domain && !contact_name && !email) return get("SELECT * FROM leads WHERE domain=? AND (contact_name IS NULL OR contact_name='') AND (email IS NULL OR email='')", domain);
  if (company && !email && !contact_name) return get("SELECT * FROM leads WHERE lower(company)=lower(?) AND (email IS NULL OR email='')", company);
  return null;
}

export function upsertLead(input, ownerId, source = 'manual', { allowCrossOwner = false } = {}) {
  const email = validEmail(input.email) ? input.email.trim().toLowerCase() : null;
  const domain = cleanDomain(input.domain) || (email && !FREE.has(email.split('@')[1]) ? email.split('@')[1] : '');
  const contact_name = (input.contact_name || [input.first_name, input.last_name].filter(Boolean).join(' ')).trim();
  const rec = {
    company: (input.company || '').trim(), domain, industry: input.industry || null, country: input.country || null,
    size: input.size ? Number(String(input.size).replace(/[^\d]/g, '')) || null : null,
    contact_name: contact_name || null, first_name: input.first_name?.trim() || firstOf(contact_name) || null,
    title: input.title?.trim() || null, email, email_status: input.email_status ? normStatus(input.email_status) : null,
    linkedin: input.linkedin?.trim() || null, phone: input.phone?.trim() || null, notes: input.notes?.trim() || null,
  };
  if (!rec.company && !rec.domain && !rec.email) return { error: 'needs a company, domain or email' };
  const ex = findExisting({ email, domain, contact_name, company: rec.company });
  const t = now();
  if (ex) {
    if (!allowCrossOwner && ex.owner_id != null && ex.owner_id !== ownerId) return { error: 'Matching lead cannot be modified' };
    // Fill gaps only; never overwrite what a human already set.
    const sets = []; const vals = [];
    for (const [k, v] of Object.entries(rec)) {
      if (v == null || v === '') continue;
      if (k === 'email_status') { if (ex.email_status === 'unknown' || !ex.email_status) { sets.push('email_status=?'); vals.push(v); } continue; }
      if (ex[k] == null || ex[k] === '') { sets.push(`${k}=?`); vals.push(v); }
    }
    if (sets.length) run(`UPDATE leads SET ${sets.join(',')}, updated_at=? WHERE id=?`, ...vals, t, ex.id);
    return { id: ex.id, created: false };
  }
  const r = run(`INSERT INTO leads(owner_id,company,domain,industry,size,country,contact_name,first_name,title,email,email_status,linkedin,phone,notes,source,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ownerId ?? null, rec.company, rec.domain, rec.industry, rec.size, rec.country, rec.contact_name, rec.first_name, rec.title, rec.email,
  rec.email_status || 'unknown', rec.linkedin, rec.phone, rec.notes, source, t, t);
  return { id: Number(r.lastInsertRowid), created: true };
}

export function importCsv(text, ownerId, addSignal, options) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { created: 0, updated: 0, skipped: 0, errors: ['CSV needs a header row and at least one data row'] };
  const m = mapHeaders(rows[0]);
  if (m.company === undefined && m.domain === undefined && m.email === undefined)
    return { created: 0, updated: 0, skipped: 0, errors: [`No recognised columns. Found: ${rows[0].join(', ')}. Need at least one of company, domain, email.`] };
  const res = { created: 0, updated: 0, skipped: 0, errors: [], ids: [] };
  rows.slice(1).forEach((r, idx) => {
    const g = (k) => (m[k] === undefined ? '' : (r[m[k]] || '').trim());
    const obj = Object.fromEntries(Object.keys(ALIASES).map((k) => [k, g(k)]));
    const out = upsertLead(obj, ownerId, 'csv', options);
    if (out.error) { res.skipped++; res.errors.push(`row ${idx + 2}: ${out.error}`); return; }
    res[out.created ? 'created' : 'updated']++; res.ids.push(out.id);
    if (obj.signal) {
      const kind = obj.signal_kind.toLowerCase();
      addSignal(out.id, { kind: ['hiring', 'funding', 'launch', 'news'].includes(kind) ? kind : 'manual', text: obj.signal, url: obj.signal_url || null });
    }
  });
  return res;
}

export async function checkMx(email) {
  const domain = String(email).split('@')[1];
  if (!domain) return { ok: false, reason: 'bad address' };
  try {
    const mx = await dns.resolveMx(domain);
    return mx?.length ? { ok: true, reason: `MX: ${mx.sort((a, b) => a.priority - b.priority)[0].exchange}` } : { ok: false, reason: 'no MX records' };
  } catch (e) { return { ok: false, reason: e.code || 'dns error' }; }
}

export function setStage(leadId, stage, userId) {
  if (!STAGES.includes(stage)) throw fail(400, 'bad stage');
  run('UPDATE leads SET stage=?, updated_at=? WHERE id=?', stage, now(), leadId);
  logActivity(leadId, userId, 'stage', `Stage set to ${stage}`);
}

export const isSuppressed = (email) => !!email && !!get('SELECT 1 x FROM suppressions WHERE email=?', String(email).toLowerCase());
export function suppress(email, reason) {
  if (!email) return;
  run('INSERT INTO suppressions(email,reason,at) VALUES(?,?,?) ON CONFLICT(email) DO UPDATE SET reason=excluded.reason', email.toLowerCase(), reason, now());
}
