import { get, run, now, logActivity, getSetting } from './db.js';
import { cfg } from './config.js';
import { http } from './mail/util.js';
import { fail } from './errors.js';

const startOfDay = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const enrichedToday = () => get("SELECT count(*) n FROM activity WHERE kind='enrich' AND at>=?", startOfDay()).n;

// Apollo people match. Costs a credit per match, so it is capped per day and only runs on demand.
export async function enrichLead(leadId, userId) {
  const a = cfg().apollo;
  if (!a.key) throw fail(400, 'APOLLO_API_KEY is not set');
  const cap = getSetting('enrich').maxPerDay;
  if (enrichedToday() >= cap) throw fail(429, `Daily enrichment cap reached (${cap}). Raise it in Settings.`);
  const lead = get('SELECT * FROM leads WHERE id=?', leadId);
  if (!lead) throw fail(404, 'Lead not found');
  if (!lead.contact_name && !lead.email && !lead.linkedin) throw fail(400, 'Add a contact name, email or LinkedIn URL first.');
  const [first, ...rest] = (lead.contact_name || '').split(/\s+/);
  const r = await http(a.url, { method: 'POST', headers: { 'x-api-key': a.key },
    json: { first_name: first || undefined, last_name: rest.join(' ') || undefined, organization_name: lead.company || undefined,
      domain: lead.domain || undefined, email: lead.email || undefined, linkedin_url: lead.linkedin || undefined } });
  const p = r.person;
  logActivity(leadId, userId, 'enrich', p ? 'Apollo match' : 'Apollo: no match');
  if (!p) return { matched: false };
  // Only Apollo's own "verified" counts as verified. Anything else stays unverified.
  const status = p.email && p.email_status === 'verified' ? 'verified' : p.email ? (p.email_status === 'invalid' ? 'invalid' : 'risky') : 'unknown';
  const sets = ['updated_at=?']; const vals = [now()];
  const fill = (col, v) => { if (v && !get(`SELECT ${col} v FROM leads WHERE id=?`, leadId).v) { sets.push(`${col}=?`); vals.push(v); } };
  fill('title', p.title); fill('linkedin', p.linkedin_url); fill('contact_name', p.name); fill('first_name', p.first_name);
  if (p.email && (!lead.email || lead.email === p.email)) { fill('email', p.email.toLowerCase()); sets.push('email_status=?'); vals.push(status); }
  run(`UPDATE leads SET ${sets.join(',')} WHERE id=?`, ...vals, leadId);
  return { matched: true, email: p.email || null, email_status: status };
}
