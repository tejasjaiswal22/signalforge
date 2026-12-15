import { all, get, run, now, logActivity } from './db.js';
import { cfg } from './config.js';
import { http } from './mail/util.js';
import { fail } from './errors.js';

export function addSignal(leadId, { kind = 'manual', text, url = null, at = null }) {
  if (!text) throw fail(400, 'signal text required');
  const r = run('INSERT OR IGNORE INTO signals(lead_id,kind,text,url,detected_at,created_at) VALUES(?,?,?,?,?,?)',
    leadId, kind, String(text).slice(0, 300), url, at || now(), now());
  if (Number(r.changes)) logActivity(leadId, null, 'signal', `${kind}: ${String(text).slice(0, 120)}`);
  return Number(r.changes) > 0;
}

const slugs = (lead) => {
  const out = new Set();
  const dom = (lead.domain || '').split('.')[0];
  if (dom) out.add(dom);
  const c = (lead.company || '').toLowerCase().replace(/\b(inc|llc|ltd|pvt|technologies|labs|ai)\b\.?/g, '').trim();
  if (c) { out.add(c.replace(/[^a-z0-9]+/g, '')); out.add(c.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')); }
  return [...out].filter(Boolean);
};

const safe = async (fn) => { try { return await fn(); } catch { return null; } };

// Public job-board APIs: no key needed. A lead hiring for a role your product replaces or supports is a real signal.
export async function fetchJobs(lead) {
  const c = cfg().atsBase; const jobs = [];
  for (const slug of slugs(lead).slice(0, 3)) {
    const gh = await safe(() => http(`${c.greenhouse}/${slug}/jobs`, { timeoutMs: 8000 }));
    if (gh?.jobs) jobs.push(...gh.jobs.map((j) => ({ title: j.title, url: j.absolute_url, source: 'greenhouse', at: Date.parse(j.updated_at) || now() })));
    const lv = await safe(() => http(`${c.lever}/${slug}?mode=json`, { timeoutMs: 8000 }));
    if (Array.isArray(lv)) jobs.push(...lv.map((j) => ({ title: j.text, url: j.hostedUrl, source: 'lever', at: j.createdAt || now() })));
    const ab = await safe(() => http(`${c.ashby}/${slug}`, { timeoutMs: 8000 }));
    if (ab?.jobs) jobs.push(...ab.jobs.map((j) => ({ title: j.title, url: j.jobUrl, source: 'ashby', at: Date.parse(j.publishedAt) || now() })));
    if (jobs.length) break;
  }
  return jobs;
}

export async function detectHiring(leadId, keywords) {
  const lead = get('SELECT * FROM leads WHERE id=?', leadId);
  if (!lead) throw fail(404, 'Lead not found');
  const kws = (keywords?.length ? keywords : ['gtm', 'growth', 'sales', 'revenue', 'outbound', 'sdr', 'bdr']).map((k) => k.toLowerCase());
  const jobs = await fetchJobs(lead);
  const matched = jobs.filter((j) => kws.some((k) => j.title.toLowerCase().includes(k)));
  let added = 0;
  for (const j of matched.slice(0, 5)) if (addSignal(leadId, { kind: 'hiring', text: `Hiring: ${j.title}`, url: j.url, at: j.at })) added++;
  return { openRoles: jobs.length, matched: matched.length, added };
}

// ---- Discovery: find companies showing a buying signal, before they are leads ----
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const strip = (h) => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x2F;/g, '/').replace(/\s+/g, ' ').trim();

export async function discoverHN(query, limit = 20) {
  const url = `${cfg().hnUrl}?query=${encodeURIComponent(query)}&tags=comment&hitsPerPage=${limit}`;
  const r = await http(url, { timeoutMs: 12000 });
  return (r.hits || []).map((h) => {
    const text = strip(h.comment_text);
    const first = text.split(/\s[|•–-]\s|\.\s/)[0].slice(0, 60);
    return { company: first, text: text.slice(0, 280), url: `https://news.ycombinator.com/item?id=${h.objectID}`, source: 'hn', kind: 'hiring', at: Date.parse(h.created_at) || now() };
  });
}

export async function discoverExa(query, limit = 15) {
  const k = cfg().exa;
  if (!k.key) throw fail(400, 'EXA_API_KEY is not set');
  const r = await http(k.url, { method: 'POST', headers: { 'x-api-key': k.key },
    json: { query, numResults: limit, contents: { text: { maxCharacters: 400 } } }, timeoutMs: 25000 });
  return (r.results || []).map((x) => ({
    company: (x.title || host(x.url)).split(/\s[|–-]\s/)[0].slice(0, 60), domain: host(x.url), text: strip(x.text || x.title).slice(0, 280),
    url: x.url, source: 'exa', kind: 'news', at: Date.parse(x.publishedDate) || now() }));
}

export async function discover(source, query) {
  if (!query?.trim()) throw fail(400, 'query required');
  return source === 'exa' ? discoverExa(query) : discoverHN(query);
}

export const listSignals = (leadId) => all('SELECT * FROM signals WHERE lead_id=? ORDER BY detected_at DESC', leadId);
