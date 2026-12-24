// Pure import, fit and copy rules shared between the server and the offline demo.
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

export const ALIASES = {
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
export const firstOf = (n) => String(n || '').trim().split(/\s+/)[0] || '';
export const normStatus = (s) => {
  const v = String(s || '').trim().toLowerCase();
  if (['verified', 'valid', 'deliverable', 'safe'].includes(v)) return 'verified';
  if (['invalid', 'bounced', 'undeliverable'].includes(v)) return 'invalid';
  if (['catch-all', 'catch all', 'catchall', 'risky', 'accept_all', 'accept-all'].includes(v)) return 'risky';
  return 'unknown';
};


const KIND_WEIGHT = { hiring: 1, funding: 1, launch: 0.85, manual: 0.8, news: 0.6, other: 0.5 };
const HALF_LIFE_DAYS = 21;
const hit = (hay, needles) => needles.some((n) => n && hay.includes(n.toLowerCase()));

// Deterministic score out of 100 with plain-language reasons. Same inputs, same score.
export function ruleScore(lead, signals, icp) {
  const reasons = []; let score = 0;

  // Signal (max 40): strongest signal, decayed by age, small bonus for stacking.
  const t = Date.now();
  const sc = signals.map((s) => (KIND_WEIGHT[s.kind] ?? 0.5) * Math.pow(0.5, (t - s.detected_at) / 86400000 / HALF_LIFE_DAYS));
  if (sc.length) {
    const best = Math.max(...sc);
    const pts = Math.min(40, Math.round(best * 34 + Math.min(sc.length - 1, 3) * 2));
    score += pts;
    const top = signals[sc.indexOf(best)];
    const age = Math.max(0, Math.round((t - top.detected_at) / 86400000));
    reasons.push(`+${pts} signal: ${top.kind} "${top.text.slice(0, 70)}" (${age}d old)`);
  } else reasons.push('+0 no buying signal yet');

  const title = (lead.title || '').toLowerCase();
  if (title && hit(title, icp.titles)) { score += 20; reasons.push(`+20 decision-maker title (${lead.title})`); }
  else if (title) { score += 6; reasons.push(`+6 contact title not in ICP (${lead.title})`); }
  else reasons.push('+0 no contact title');

  const hay = `${lead.industry || ''} ${lead.company || ''} ${lead.notes || ''} ${signals.map((s) => s.text).join(' ')}`.toLowerCase();
  if (hit(hay, icp.keywords)) { score += 20; reasons.push('+20 matches ICP keywords'); }

  if (!icp.countries?.length) score += 5;
  else if (lead.country && hit(lead.country.toLowerCase(), icp.countries)) { score += 10; reasons.push(`+10 target country (${lead.country})`); }
  else reasons.push('+0 outside target countries');

  if (lead.size && lead.size >= icp.minSize && lead.size <= icp.maxSize) { score += 10; reasons.push(`+10 company size ${lead.size} in range`); }
  else if (!lead.size) score += 3;

  return { score: Math.min(100, score), reasons };
}

export const tier = (s) => (s >= 75 ? 'A' : s >= 55 ? 'B' : 'C');


export const wordCount = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

// {{var}} or {{var|fallback}}. Variables with no value and no fallback are reported as missing and block sending.
export function render(tpl, ctx) {
  const missing = new Set();
  const text = String(tpl || '').replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]*))?\}\}/gi, (_, k, fb) => {
    const v = ctx[k.toLowerCase()];
    if (v != null && String(v).trim() !== '') return String(v).trim();
    if (fb != null) return fb.trim();
    missing.add(k); return '';
  });
  return { text, missing: [...missing] };
}


export function emailKey(e) {
  const [l, d] = String(e || '').toLowerCase().trim().split('@');
  if (!d) return '';
  if (d === 'gmail.com' || d === 'googlemail.com') return `${l.split('+')[0].replace(/\./g, '')}@gmail.com`;
  return `${l.split('+')[0]}@${d}`;
}

export const signalTypes = ['hiring','funding','launch','news','manual'];
export function routedOwner(rules, kind, team, fallback) {
  const id = signalTypes.includes(kind) ? rules?.[kind] : null;
  return team.some(user => user.id === id) ? id : fallback;
}
export function localDate(offset = 0, date = new Date()) {
  const d = new Date(date);
  d.setDate(d.getDate() + offset);
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
}
export const isOpen = d => !['won','lost'].includes(d.stage);
export function alerts(d, now = new Date()) {
  if (!isOpen(d)) return [];
  const tags = [];
  const today = localDate(0, now);
  if (d.next_step_due && d.next_step_due < today) tags.push('Overdue');
  if (d.next_step_due === today) tags.push('Due today');
  if (d.expected_close_date && d.expected_close_date < today) tags.push('Past close');
  if (!d.next_step_due) tags.push('Unscheduled');
  if (d.updated_at != null && now.getTime() - d.updated_at >= 14 * 86400000) tags.push('Stale');
  return tags;
}
export function totals(deals) {
  const cents = new Map();
  for (const d of deals) {
    if (d.amount == null || d.amount === '') continue;
    cents.set(d.currency, (cents.get(d.currency) || 0) + Math.round(d.amount * 100));
  }
  return [...cents].sort(([a],[b]) => a.localeCompare(b)).map(([currency,v]) => ({currency, amount:v/100}));
}
export function csv(rows) {
  function cell(value) {
    const s = String(value ?? '');
    const guard = /^[\s\u0000-\u001f]*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(s) ? "'" : '';
    return '"' + guard + s.replaceAll('"','""') + '"';
  }
  return rows.map(row => row.map(cell).join(',')).join('\r\n');
}
