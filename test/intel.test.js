import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';

let srv; let base; const calls = [];
before(async () => {
  srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); calls.push(`${req.method} ${u.pathname}`);
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const j = (d, c = 200) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
      if (u.pathname === '/gh/acme/jobs') return j({ jobs: [{ title: 'GTM Engineer', absolute_url: 'https://gh/1', updated_at: '2026-12-01T00:00:00Z' }, { title: 'Office Manager', absolute_url: 'https://gh/2', updated_at: '2026-12-01T00:00:00Z' }] });
      if (u.pathname.startsWith('/gh/')) return j({ error: 'nope' }, 404);
      if (u.pathname.startsWith('/lv/')) return j({ error: 'nope' }, 404);
      if (u.pathname.startsWith('/ab/')) return j({ error: 'nope' }, 404);
      if (u.pathname === '/hn') return j({ hits: [{ objectID: '42', created_at: '2026-12-02T00:00:00Z', comment_text: 'Acme Voice | Hiring GTM engineer | Remote &amp; India' }] });
      if (u.pathname === '/exa') { assert.equal(req.headers['x-api-key'], 'exa-key'); return j({ results: [{ title: 'Beta raises seed - TechNews', url: 'https://www.beta.test/news', text: 'Beta raised $3M', publishedDate: '2026-12-03T00:00:00Z' }] }); }
      if (u.pathname === '/apollo') {
        assert.equal(req.headers['x-api-key'], 'ap-key'); const q = JSON.parse(b);
        if (q.first_name === 'Nobody') return j({ person: null });
        return j({ person: { name: 'Ann Lee', first_name: 'Ann', title: 'CEO', email: 'ann@acme.test', email_status: q.domain === 'risky.test' ? 'extrapolated' : 'verified', linkedin_url: 'https://linkedin.com/in/ann' } });
      }
      if (u.pathname === '/llm') { assert.equal(req.headers['x-api-key'], 'an-key'); return j({ content: [{ type: 'text', text: 'Sure: {"fit": 90, "reason": "Voice agent company hiring GTM."}' }] }); }
      j({}, 404);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`;
  Object.assign(process.env, { DATA_DIR: os.tmpdir() + '/sf-intel', APP_SECRET: 'intel-secret-intel-secret', GREENHOUSE_URL: `${base}/gh`, LEVER_URL: `${base}/lv`, ASHBY_URL: `${base}/ab`, HN_URL: `${base}/hn`, EXA_URL: `${base}/exa`, EXA_API_KEY: 'exa-key', APOLLO_URL: `${base}/apollo`, APOLLO_API_KEY: 'ap-key' });
});
after(() => srv.close());

test('hiring signals from public job boards, filtered by keyword, deduped, and rescored', async () => {
  const { openDb, all } = await import('../src/db.js'); openDb(':memory:');
  const { upsertLead } = await import('../src/leads.js'); const { detectHiring } = await import('../src/signals.js'); const { scoreLead } = await import('../src/scoring.js');
  const { id } = upsertLead({ company: 'Acme', domain: 'acme.com', title: 'CEO', industry: 'voice ai' }, 1);
  const before = (await scoreLead(id, { useLlm: false })).score;
  const r = await detectHiring(id);
  assert.deepEqual(r, { openRoles: 2, matched: 1, added: 1 });
  assert.equal(all('SELECT text FROM signals WHERE lead_id=?', id)[0].text, 'Hiring: GTM Engineer');
  assert.equal((await detectHiring(id)).added, 0);
  assert.ok((await scoreLead(id, { useLlm: false })).score > before);
  const none = upsertLead({ company: 'Ghost', domain: 'ghost.io' }, 1);
  assert.deepEqual(await detectHiring(none.id), { openRoles: 0, matched: 0, added: 0 });
});

test('discovery: Hacker News (keyless) and Exa', async () => {
  const { discover } = await import('../src/signals.js');
  const hn = await discover('hn', 'voice ai');
  assert.equal(hn[0].company, 'Acme Voice'); assert.match(hn[0].text, /Remote & India/); assert.equal(hn[0].url, 'https://news.ycombinator.com/item?id=42');
  const ex = await discover('exa', 'seed round');
  assert.equal(ex[0].domain, 'beta.test'); assert.equal(ex[0].company, 'Beta raises seed');
  await assert.rejects(discover('hn', ' '), /query/);
});

test('apollo enrichment: only provider-verified emails become verified; cap and no-match handled', async () => {
  const { openDb, run } = await import('../src/db.js'); const { upsertLead } = await import('../src/leads.js'); const { enrichLead } = await import('../src/enrich.js'); const { get, setSetting } = await import('../src/db.js');
  openDb(':memory:');
  const a = upsertLead({ company: 'Acme', domain: 'acme.test', contact_name: 'Ann Lee' }, 1);
  assert.deepEqual(await enrichLead(a.id, 1), { matched: true, email: 'ann@acme.test', email_status: 'verified' });
  assert.equal(get('SELECT title FROM leads WHERE id=?', a.id).title, 'CEO');
  const r = upsertLead({ company: 'Risky', domain: 'risky.test', contact_name: 'Ann Lee' }, 1);
  assert.equal((await enrichLead(r.id, 1)).email_status, 'risky');
  const n = upsertLead({ company: 'N', domain: 'n.test', contact_name: 'Nobody Here' }, 1);
  assert.deepEqual(await enrichLead(n.id, 1), { matched: false });
  setSetting('enrich', { maxPerDay: 3 });
  const x = upsertLead({ company: 'X', domain: 'x.test', contact_name: 'X Y' }, 1);
  await assert.rejects(enrichLead(x.id, 1), /cap reached/);
  const nm = upsertLead({ company: 'NoName', domain: 'nn.test' }, 1);
  setSetting('enrich', { maxPerDay: 99 });
  await assert.rejects(enrichLead(nm.id, 1), /contact name/);
});

test('AI fit check blends into the score and fails soft', async () => {
  process.env.ANTHROPIC_API_KEY = 'an-key'; process.env.ANTHROPIC_URL = `${base}/llm`;
  const { openDb } = await import('../src/db.js'); const { upsertLead } = await import('../src/leads.js'); const { scoreLead } = await import('../src/scoring.js');
  openDb(':memory:');
  const l = upsertLead({ company: 'Acme', title: 'CEO' }, 1);
  const rules = await scoreLead(l.id, { useLlm: false });
  const blended = await scoreLead(l.id, { useLlm: true });
  assert.equal(blended.score, Math.round(rules.score * 0.7 + 90 * 0.3)); assert.ok(blended.reasons.some((r) => /AI fit 90/.test(r)));
  process.env.ANTHROPIC_URL = `${base}/missing`;
  assert.equal((await scoreLead(l.id, { useLlm: true })).score, rules.score);
  delete process.env.ANTHROPIC_API_KEY;
});
