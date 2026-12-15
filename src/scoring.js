import { all, get, run, now, getSetting } from './db.js';
import { cfg } from './config.js';
import { http } from './mail/util.js';
import { fail } from './errors.js';

const KIND_WEIGHT = { hiring: 1, funding: 1, launch: 0.85, manual: 0.8, news: 0.6, other: 0.5 };
const HALF_LIFE_DAYS = 21;
const hit = (hay, needles) => needles.some((n) => n && hay.includes(n.toLowerCase()));

// Deterministic score out of 100 with plain-language reasons. Same inputs, same score.
export function ruleScore(lead, signals, icp) {
  const reasons = []; let score = 0;

  // Signal (max 40): strongest signal, decayed by age, small bonus for stacking.
  const t = now();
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

// Optional LLM fit check. Never required; failure just falls back to the rule score.
export async function llmFit(lead, signals) {
  const k = cfg().anthropic;
  if (!k.key) return null;
  const prompt = `You qualify B2B outbound leads. ICP keywords: ${getSetting('icp').keywords.join(', ')}.
Company: ${lead.company} (${lead.domain || 'no domain'}); industry: ${lead.industry || 'unknown'}; size: ${lead.size || 'unknown'}.
Contact: ${lead.contact_name || 'unknown'}, ${lead.title || 'unknown title'}.
Signals: ${signals.map((s) => `${s.kind}: ${s.text}`).join(' | ') || 'none'}.
Reply with ONLY JSON: {"fit": <0-100 integer>, "reason": "<one sentence, no fluff>"}`;
  try {
    const r = await http(k.url, { method: 'POST', headers: { 'x-api-key': k.key, 'anthropic-version': '2023-06-01' },
      json: { model: k.model, max_tokens: 200, messages: [{ role: 'user', content: prompt }] }, timeoutMs: 30000 });
    const txt = r.content?.map((c) => c.text || '').join('') || '';
    const j = JSON.parse(txt.match(/\{[\s\S]*\}/)[0]);
    return { fit: Math.max(0, Math.min(100, Math.round(Number(j.fit)))), reason: String(j.reason || '').slice(0, 300) };
  } catch { return null; }
}

export async function scoreLead(id, { useLlm = true } = {}) {
  const lead = get('SELECT * FROM leads WHERE id=?', id);
  if (!lead) throw fail(404, 'Lead not found');
  const signals = all('SELECT * FROM signals WHERE lead_id=? ORDER BY detected_at DESC', id);
  const r = ruleScore(lead, signals, getSetting('icp'));
  let final = r.score; let fit_reason = null; const reasons = [...r.reasons];
  const llm = useLlm ? await llmFit(lead, signals) : null;
  if (llm) { final = Math.round(r.score * 0.7 + llm.fit * 0.3); fit_reason = llm.reason; reasons.push(`AI fit ${llm.fit}/100: ${llm.reason}`); }
  run('UPDATE leads SET score=?, score_reasons=?, fit_reason=?, updated_at=? WHERE id=?', final, JSON.stringify(reasons), fit_reason, now(), id);
  return { score: final, tier: tier(final), reasons };
}
