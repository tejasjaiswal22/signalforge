import { all, get, run, now, getSetting } from './db.js';
import { cfg } from './config.js';
import { http } from './mail/util.js';
import { fail } from './errors.js';

import { ruleScore, tier } from '../public/rules.js';
export { ruleScore, tier };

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
