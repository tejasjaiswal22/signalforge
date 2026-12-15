import * as S from './service.js';
import { requireMailboxAccess, requireEnrollmentAccess } from './sequences.js';

// MCP server over Streamable HTTP (JSON responses). Lets Claude, Cursor, Codex etc. drive SignalForge.
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required });
const str = (d) => ({ type: 'string', description: d });
const num = (d) => ({ type: 'number', description: d });

export const TOOLS = [
  { name: 'get_setup_status', description: 'Connected mailboxes, which providers and intelligence sources are configured, current ICP and sending rules, and what to do next.', inputSchema: obj(),
    run: (u) => S.setupStatus(u) },
  { name: 'list_leads', description: 'List leads ordered by fit score. Filter by stage, text query or minimum score.', inputSchema: obj({ stage: str('new|sequenced|contacted|replied|meeting|won|lost|unsubscribed'), q: str('search text'), min_score: num('0-100'), limit: num('max rows') }),
    run: (u, a) => S.listLeads(u, { stage: a.stage, q: a.q, minScore: a.min_score, limit: a.limit }).map((l) => ({ id: l.id, company: l.company, contact: l.contact_name, title: l.title, email: l.email, email_status: l.email_status, stage: l.stage, score: l.score, tier: l.tier, signal: l.signal?.text || null })) },
  { name: 'add_lead', description: 'Add a lead with an optional buying signal. Dedupes by email or domain. Returns its fit score.', inputSchema: obj({ company: str('company name'), domain: str('company domain'), contact_name: str('person'), title: str('job title'), email: str('work email'), email_status: str('verified|risky|invalid|unknown, only if you have verified it'), linkedin: str('profile URL'), signal: str('plain-language buying signal'), signal_url: str('source link') }),
    run: (u, a) => S.createLead(u, a) },
  { name: 'add_signal', description: 'Attach a dated buying signal (hiring, funding, launch, news, manual) to a lead and rescore it.', inputSchema: obj({ lead_id: num('lead id'), kind: str('hiring|funding|launch|news|manual'), text: str('what happened'), url: str('source') }, ['lead_id', 'text']),
    run: async (u, a) => { S.mustLead(u, a.lead_id); S.addSignal(a.lead_id, { kind: a.kind || 'manual', text: a.text, url: a.url }); return S.scoreLead(a.lead_id, { useLlm: false }); } },
  { name: 'score_lead', description: 'Rescore one lead (rules, plus AI fit check when configured) and explain why.', inputSchema: obj({ lead_id: num('lead id') }, ['lead_id']),
    run: async (u, a) => { S.mustLead(u, a.lead_id); return S.scoreLead(a.lead_id); } },
  { name: 'detect_hiring_signals', description: 'Check a lead\'s public Greenhouse, Lever and Ashby job boards for roles matching keywords, and record them as hiring signals.', inputSchema: obj({ lead_id: num('lead id'), keywords: { type: 'array', items: { type: 'string' }, description: 'role keywords' } }, ['lead_id']),
    run: async (u, a) => { S.mustLead(u, a.lead_id); const r = await S.detectHiring(a.lead_id, a.keywords); await S.scoreLead(a.lead_id, { useLlm: false }); return r; } },
  { name: 'discover_signals', description: 'Search for companies showing a buying signal. source: hn (free, Hacker News hiring threads) or exa (web, needs EXA_API_KEY).', inputSchema: obj({ query: str('e.g. "voice AI collections hiring"'), source: str('hn|exa') }, ['query']),
    run: (u, a) => S.discover(a.source || 'hn', a.query) },
  { name: 'enrich_lead', description: 'Find the contact email via Apollo (1 credit, daily cap applies). Only Apollo-verified emails are marked verified.', inputSchema: obj({ lead_id: num('lead id') }, ['lead_id']),
    run: (u, a) => { S.mustLead(u, a.lead_id); return S.enrichLead(a.lead_id, u.id); } },
  { name: 'enroll_lead', description: 'Enroll a lead in a sequence, sending from one of your connected mailboxes. Emails are queued for approval unless auto-send is on.', inputSchema: obj({ lead_id: num('lead id'), sequence_id: num('sequence id'), mailbox_id: num('mailbox id') }, ['lead_id', 'sequence_id']),
    run: (u, a) => { S.mustLead(u, a.lead_id); const mb = requireMailboxAccess(u, a.mailbox_id); return S.enroll(a.lead_id, a.sequence_id, mb?.id, u.id); } },
  { name: 'get_queue', description: 'Steps due now, rendered, with the reason any is blocked. Nothing is sent by this call.', inputSchema: obj(),
    run: (u) => S.dueQueue(u) },
  { name: 'send_queue_item', description: 'Send one due queue item after the user approves its text. This sends a real email.', inputSchema: obj({ enrollment_id: num('from get_queue'), step: num('one-based step number from get_queue') }, ['enrollment_id', 'step']),
    run: (u, a) => { requireEnrollmentAccess(u, a.enrollment_id); if (!Number.isSafeInteger(a.step) || a.step < 1) throw new Error('Provide the step number from get_queue'); return S.sendStep(a.enrollment_id, u.id, a.step); } },
];

export async function handleMcp(user, msg) {
  const id = msg.id;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const bad = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      return ok({ protocolVersion: msg.params?.protocolVersion || '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'signalforge', version: '1.0.0' },
        instructions: 'SignalForge finds buyers with a real buying signal, scores fit, and runs email sequences from the user\'s own mailbox. Check get_setup_status first. Never send without showing the user the rendered text.' });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const t = TOOLS.find((x) => x.name === msg.params?.name);
      if (!t) return bad(-32602, `Unknown tool ${msg.params?.name}`);
      try {
        const r = await t.run(user, msg.params.arguments || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] });
      } catch (e) { return ok({ isError: true, content: [{ type: 'text', text: e.message }] }); }
    }
    default:
      if (String(msg.method).startsWith('notifications/')) return null;
      return bad(-32601, `Method not found: ${msg.method}`);
  }
}
