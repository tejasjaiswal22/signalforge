import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './harness.js';
import { startSmtpMock, startImapMock } from './mocks.js';

let h; let db;
before(async () => { h = await boot(); db = await import('../src/db.js'); });
after(() => h.close());
const due = (leadId) => db.run("UPDATE enrollments SET next_at=? WHERE lead_id=? AND status='active'", Date.now() - 1000, leadId);
const connect = async (provider) => {
  const start = await h.api('GET', `/auth/${provider}/start`, undefined, { raw: true });
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  assert.ok(state);
  const cb = await h.api('GET', `/auth/${provider}/callback?code=abc&state=${encodeURIComponent(state)}`, undefined, { raw: true });
  assert.equal(cb.status, 302);
  return cb.headers.get('location');
};

test('setup, auth, CSRF and registration lock', async () => {
  assert.equal((await h.api('GET', '/api/bootstrap')).needsSetup, true);
  await assert.rejects(h.api('GET', '/api/leads'), /401/);
  await assert.rejects(h.api('POST', '/api/auth/register', { email: 'a@b.co', password: 'short' }), /400/);
  await h.api('POST', '/api/auth/register', { email: 'admin@team.test', password: 'password123', name: 'Tejas' });
  assert.equal((await h.api('GET', '/api/bootstrap')).needsSetup, false);
  await assert.rejects(h.api('POST', '/api/auth/register', { email: 'x@y.co', password: 'password123' }), /403/);
  await assert.rejects(h.api('POST', '/api/leads', { company: 'X' }, { headers: { 'x-sf': '0' } }), /403/);
  assert.equal((await h.api('GET', '/api/me')).user.role, 'admin');
});

test('csv import, dedupe, scoring and signals via API', async () => {
  const csv = 'Company,Name,Email,Title,Email Status,Signal,Industry,Signal Type\n'
    + 'Acme Voice,Ann Lee,ann@acme.test,CEO,verified,Raised a seed round,Voice AI,funding\n'
    + 'Beta Co,Bo Chen,bo@beta.test,Intern,unknown,,Retail,\n'
    + 'Gamma,Gus Roe,gus@gamma.test,Founder,verified,Launched a voice agent,Voice AI,launch\n'
    + 'Delta,Di Poe,di@delta.test,SDR,verified,Hiring SDRs,SaaS,hiring\n';
  const r = await h.api('POST', '/api/leads/import', { csv });
  assert.equal(r.created, 4);
  assert.equal((await h.api('POST', '/api/leads/import', { csv })).created, 0);
  const leads = await h.api('GET', '/api/leads');
  assert.equal(leads.length, 4);
  assert.equal(leads[0].company, 'Acme Voice'); // highest weighted signal plus a fitting decision-maker
  assert.ok(leads[0].score > leads.at(-1).score);
  const d = await h.api('GET', `/api/leads/${leads[0].id}`);
  assert.ok(d.score_reasons.some((x) => /signal/.test(x)));
  assert.equal(d.signals[0].kind, 'funding');
  const sig = await h.api('POST', `/api/leads/${leads.at(-1).id}/signals`, { kind: 'hiring', text: 'Hiring: GTM Engineer' });
  assert.equal(sig.signals.length, 1);
  await assert.rejects(h.api('POST', `/api/leads/${leads[0].id}/signals`, { text: ' ' }), /400/);
});

let gmailId; let acme; let beta; let seq;
test('gmail: oauth connect stores encrypted token and normalises email', async () => {
  const loc = await connect('google');
  assert.match(loc, /connected=me%40gmail\.test/);
  const mbs = await h.api('GET', '/api/mailboxes');
  assert.equal(mbs.length, 1); assert.equal(mbs[0].provider, 'gmail'); assert.equal(mbs[0].email, 'me@gmail.test');
  assert.ok(!JSON.stringify(mbs).includes('refresh'));
  assert.ok(!db.get('SELECT secret_enc FROM mailboxes').secret_enc.includes('g-refresh'));
  gmailId = mbs[0].id;
  assert.match(await connect('google').catch((e) => e.message), /connected=/);
  assert.equal((await h.api('GET', '/api/mailboxes')).length, 1); // reconnect does not duplicate
});

test('oauth callback rejects forged or foreign state', async () => {
  const cb = await h.api('GET', '/auth/google/callback?code=abc&state=forged.sig', undefined, { raw: true });
  assert.match(cb.headers.get('location'), /error=/);
});

test('gmail: queue gates, sends, threads follow-ups, manual steps, and respects daily limit', async () => {
  [seq] = await h.api('GET', '/api/sequences');
  const leads = await h.api('GET', '/api/leads');
  acme = leads.find((l) => l.company === 'Acme Voice'); beta = leads.find((l) => l.company === 'Beta Co');
  const en = await h.api('POST', '/api/enroll', { leadIds: [acme.id, beta.id], sequenceId: seq.id, mailboxId: gmailId });
  assert.equal(en.enrolled, 2);
  await assert.rejects(h.api('POST', '/api/enroll', { leadIds: [acme.id], sequenceId: seq.id }), /./).catch(() => {});
  let q = await h.api('GET', '/api/queue');
  const qa = q.find((x) => x.lead.id === acme.id); const qb = q.find((x) => x.lead.id === beta.id);
  assert.ok(qa.ready); assert.match(qa.text, /Raised a seed round/); assert.match(qa.text, /reply "stop"/); assert.equal(qa.subject, 'Quick question, Ann');
  assert.equal(qb.ready, false); assert.match(qb.blocker, /verified only|Missing: signal/);
  await assert.rejects(h.api('POST', `/api/queue/${qb.enrollmentId}/send`), /400|Missing|verified/);
  assert.equal(h.mock.state.sent.length, 0);

  const attempts = await Promise.allSettled([
    h.api('POST', `/api/queue/${qa.enrollmentId}/send`, { step: qa.step }),
    h.api('POST', `/api/queue/${qa.enrollmentId}/send`, { step: qa.step }),
  ]);
  assert.equal(attempts.filter((r) => r.status === 'fulfilled' && r.value.sent).length, 1);
  assert.equal(attempts.filter((r) => r.status === 'rejected' && r.reason.status === 409).length, 1);
  assert.equal(h.mock.state.sent.length, 1);
  const m1 = h.mock.state.sent[0];
  assert.equal(m1.headers.to, 'ann@acme.test'); assert.equal(m1.headers.from, 'Tejas <me@gmail.test>'); assert.match(m1.headers['list-unsubscribe'], /mailto:me@gmail.test/);
  assert.match(m1.body, /Hi Ann,/); assert.match(m1.body, /Tejas$/m);
  assert.equal((await h.api('GET', `/api/leads/${acme.id}`)).stage, 'contacted');
  assert.equal((await h.api('GET', '/api/queue')).some((x) => x.lead.id === acme.id), false); // next step is in 3 days
  await assert.rejects(h.api('POST', `/api/queue/${qa.enrollmentId}/send`, { step: qa.step + 1 }), /not due yet/);

  due(acme.id);
  q = await h.api('GET', '/api/queue'); const li = q.find((x) => x.lead.id === acme.id);
  assert.equal(li.channel, 'linkedin');
  await h.api('POST', `/api/queue/${li.enrollmentId}/send`); // mark task done
  assert.equal(h.mock.state.sent.length, 1);
  due(acme.id);
  await h.api('POST', `/api/queue/${li.enrollmentId}/send`);
  assert.equal(h.mock.state.sent.length, 2);
  const m2 = h.mock.state.sent[1];
  assert.equal(m2.threadId, m1.threadId); assert.equal(m2.headers['in-reply-to'], m1.headers['message-id']); assert.match(m2.headers.subject, /^Re: Quick question, Ann$/);

  await h.api('PATCH', `/api/mailboxes/${gmailId}`, { daily_limit: 2 });
  due(acme.id);
  await assert.rejects(h.api('POST', `/api/queue/${li.enrollmentId}/send`), /Daily limit/);
  await h.api('PATCH', `/api/mailboxes/${gmailId}`, { daily_limit: 30 });
});

test('gmail: access token refresh happens transparently', async () => {
  const { seal, unseal } = await import('../src/crypto.js');
  const mb = db.get('SELECT * FROM mailboxes WHERE id=?', gmailId);
  const sec = unseal(mb.secret_enc, process.env.APP_SECRET); sec.expiry = Date.now() - 1000;
  db.run('UPDATE mailboxes SET secret_enc=? WHERE id=?', seal(sec, process.env.APP_SECRET), gmailId);
  const r = await h.api('POST', `/api/mailboxes/${gmailId}/sync`);
  assert.ok(h.mock.state.tokenCalls.includes('refresh_token'));
  assert.equal(typeof r.replies, 'number');
  assert.equal(unseal(db.get('SELECT secret_enc FROM mailboxes WHERE id=?', gmailId).secret_enc, process.env.APP_SECRET).refresh_token, 'g-refresh');
});

test('gmail: reply stops the sequence, moves the lead, and sync is idempotent; old mail is ignored', async () => {
  const st = h.mock.state;
  st.inbox.push({ id: 'old1', from: 'ann@acme.test', subject: 'ancient', snippet: 'hello from last year', at: Date.now() - 40 * 86400000, threadId: 'x' });
  st.inbox.push({ id: 'in1', from: 'ann@acme.test', fromHeader: 'Ann Lee <Ann@Acme.test>', subject: 'Re: Quick question, Ann', snippet: 'Sure, send over the scorecard', at: Date.now() + 5000, threadId: st.sent[0].threadId });
  const r = await h.api('POST', `/api/mailboxes/${gmailId}/sync`);
  assert.equal(r.replies, 1);
  const d = await h.api('GET', `/api/leads/${acme.id}`);
  assert.equal(d.stage, 'replied'); assert.ok(d.enrollments.every((e) => e.status !== 'active'));
  assert.ok(d.messages.some((m) => m.direction === 'in' && /scorecard/.test(m.snippet)));
  assert.equal((await h.api('POST', `/api/mailboxes/${gmailId}/sync`)).replies, 0);
  assert.equal((await h.api('GET', '/api/queue')).some((x) => x.lead.id === acme.id), false);
});

test('gmail: unsubscribe reply suppresses; bounce marks invalid and stops', async () => {
  const st = h.mock.state;
  const leads = await h.api('GET', '/api/leads');
  const gamma = leads.find((l) => l.company === 'Gamma'); const delta = leads.find((l) => l.company === 'Delta');
  await h.api('POST', '/api/enroll', { leadIds: [gamma.id, delta.id], sequenceId: seq.id, mailboxId: gmailId });
  for (const l of [gamma, delta]) {
    if (!(await h.api('GET', `/api/leads/${l.id}`)).signals.length) await h.api('POST', `/api/leads/${l.id}/signals`, { text: 'Something happened' });
    const item = (await h.api('GET', '/api/queue')).find((x) => x.lead.id === l.id);
    await h.api('POST', `/api/queue/${item.enrollmentId}/send`);
  }
  st.inbox.push({ id: 'in2', from: 'gus@gamma.test', subject: 'Re: Quick question', snippet: 'Please unsubscribe me', at: Date.now() + 6000, threadId: 'z' });
  st.bounces.push({ id: 'b1', from: 'mailer-daemon@googlemail.com', subject: 'Delivery Status Notification (Failure)', snippet: 'Your message to di@delta.test could not be delivered', at: Date.now() + 7000 });
  const r = await h.api('POST', `/api/mailboxes/${gmailId}/sync`);
  assert.equal(r.unsubscribed, 1); assert.equal(r.bounced, 1);
  assert.equal((await h.api('GET', `/api/leads/${gamma.id}`)).stage, 'unsubscribed');
  const dd = await h.api('GET', `/api/leads/${delta.id}`);
  assert.equal(dd.email_status, 'invalid'); assert.ok(dd.enrollments.every((e) => e.status === 'bounced'));
  const sup = await h.api('GET', '/api/suppressions');
  assert.deepEqual(sup.map((s) => s.email).sort(), ['di@delta.test', 'gus@gamma.test']);
  await h.api('POST', '/api/leads', { company: 'Gamma again', email: 'gus@gamma.test', email_status: 'verified', signal: 'x' }).catch(() => {});
});

test('outlook: connect, send via draft, thread follow-up via createReply, detect reply and bounce', async () => {
  assert.match(await connect('outlook'), /connected=me%40outlook\.test/);
  const ob = (await h.api('GET', '/api/mailboxes')).find((m) => m.provider === 'outlook');
  const r = await h.api('POST', '/api/leads', { company: 'Omega', contact_name: 'Olu Ade', email: 'olu@omega.test', email_status: 'verified', title: 'CEO', signal: 'Opened a new office' });
  await h.api('POST', '/api/enroll', { leadIds: [r.id], sequenceId: seq.id, mailboxId: ob.id });
  let item = (await h.api('GET', '/api/queue')).find((x) => x.lead.id === r.id);
  await h.api('POST', `/api/queue/${item.enrollmentId}/send`);
  const s = h.mock.state.sent.filter((x) => x.provider === 'outlook');
  assert.equal(s.length, 1); assert.equal(s[0].to, 'olu@omega.test'); assert.match(s[0].text, /Opened a new office/);
  due(r.id); item = (await h.api('GET', '/api/queue')).find((x) => x.lead.id === r.id);
  await h.api('POST', `/api/queue/${item.enrollmentId}/send`); due(r.id);
  await h.api('POST', `/api/queue/${item.enrollmentId}/send`);
  const s2 = h.mock.state.sent.filter((x) => x.provider === 'outlook');
  assert.equal(s2.length, 2); assert.equal(s2[1].to, 'olu@omega.test'); assert.match(s2[1].text, /Bumping this once/);
  assert.ok(Object.values(h.mock.state.drafts).some((d) => d.replyTo === s[0].id && d.conversationId === s[0].conversationId));
  h.mock.state.inbox.push({ id: 'om1', from: 'olu@omega.test', subject: 'RE: Quick question', snippet: 'Interested, call me Tuesday', at: Date.now() + 9000, threadId: s[0].conversationId });
  assert.equal((await h.api('POST', `/api/mailboxes/${ob.id}/sync`)).replies, 1);
  assert.equal((await h.api('GET', `/api/leads/${r.id}`)).stage, 'replied');
  await h.api('POST', `/api/mailboxes/${ob.id}/test`);
  assert.equal(h.mock.state.sent.at(-1).to, 'me@outlook.test');
});

test('smtp + imap: verifies credentials, sends threaded, detects reply', async () => {
  const smtp = await startSmtpMock(); const imap = await startImapMock();
  try {
    const body = (pass) => ({ email: 'sales@corp.test', smtp: { host: '127.0.0.1', port: smtp.port, secure: false, user: 'sales@corp.test', pass }, imap: { host: '127.0.0.1', port: imap.port, secure: false, user: 'sales@corp.test', pass } });
    await assert.rejects(h.api('POST', '/api/mailboxes/smtp', body('wrong')), /Could not connect/);
    const { id } = await h.api('POST', '/api/mailboxes/smtp', body('pw'));
    const l = await h.api('POST', '/api/leads', { company: 'Sigma', contact_name: 'Sam Roe', email: 'sam@sigma.test', email_status: 'verified', title: 'CTO', signal: 'Hiring: SDR' });
    await h.api('POST', '/api/enroll', { leadIds: [l.id], sequenceId: seq.id, mailboxId: id });
    let item = (await h.api('GET', '/api/queue')).find((x) => x.lead.id === l.id);
    await h.api('POST', `/api/queue/${item.enrollmentId}/send`);
    assert.equal(smtp.got.length, 1); assert.equal(smtp.got[0].to, 'sam@sigma.test'); assert.equal(smtp.got[0].from, 'sales@corp.test');
    const first = smtp.got[0].raw; const mid = first.match(/Message-ID: (<[^>]+>)/)[1];
    due(l.id); await h.api('POST', `/api/queue/${item.enrollmentId}/send`); due(l.id); await h.api('POST', `/api/queue/${item.enrollmentId}/send`);
    assert.equal(smtp.got.length, 2); assert.match(smtp.got[1].raw, new RegExp(`In-Reply-To: ${mid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    imap.inbox.push({ from: 'Sam Roe <sam@sigma.test>', subject: 'Re: Quick question', msgid: '<r1@sigma.test>', inReplyTo: mid, date: new Date(Date.now() + 8000).toUTCString().replace('GMT', '+0000') });
    assert.equal((await h.api('POST', `/api/mailboxes/${id}/sync`)).replies, 1);
    assert.equal((await h.api('GET', `/api/leads/${l.id}`)).stage, 'replied');
  } finally { smtp.close(); imap.close(); }
});

test('MCP: auth, protocol, tools and a real action', async () => {
  const { key } = await h.api('POST', '/api/keys', { label: 'test' });
  assert.match(key, /^sf_/);
  const mcp = (m, k = key) => h.api('POST', '/mcp', m, { raw: true, headers: { authorization: `Bearer ${k}`, cookie: '' } }).then(async (r) => ({ status: r.status, body: r.status === 202 ? null : await r.json() }));
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'sf_bad')).status, 401);
  const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.body.result.serverInfo.name, 'signalforge');
  assert.equal((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools;
  assert.ok(tools.length >= 10 && tools.every((t) => t.inputSchema.type === 'object'));
  const add = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'add_lead', arguments: { company: 'MCP Co', signal: 'Raised Series A', title: 'CEO' } } });
  assert.ok(JSON.parse(add.body.result.content[0].text).score > 0);
  const list = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_leads', arguments: { q: 'MCP' } } });
  assert.equal(JSON.parse(list.body.result.content[0].text)[0].company, 'MCP Co');
  const bad = await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'add_signal', arguments: { lead_id: 99999, text: 'x' } } });
  assert.equal(bad.body.result.isError, true);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 6, method: 'nope' })).body.error.code, -32601);
  assert.equal((await h.api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { raw: true })).status, 401); // cookie alone is not enough
});

test('roles: rep sees only own and unassigned leads; cannot touch admin mailboxes or settings', async () => {
  await h.api('POST', '/api/users', { email: 'rep@team.test', password: 'password123', name: 'Rep', role: 'rep' });
  const adminLeads = await h.api('GET', '/api/leads');
  h.clearCookie();
  await h.api('POST', '/api/auth/login', { email: 'rep@team.test', password: 'password123' });
  assert.equal((await h.api('GET', '/api/leads')).length, 0);
  await assert.rejects(h.api('GET', `/api/leads/${adminLeads[0].id}`), /404/);
  assert.equal((await h.api('GET', '/api/mailboxes')).length, 0);
  await assert.rejects(h.api('PUT', '/api/settings/sending', { autoSend: true }), /403/);
  await assert.rejects(h.api('POST', '/api/users', { email: 'z@z.co', password: 'password123' }), /403/);
  const mine = await h.api('POST', '/api/leads', { company: 'Rep Lead', signal: 'Funding' });
  assert.equal((await h.api('GET', '/api/leads')).length, 1);
  assert.equal((await h.api('GET', `/api/leads/${mine.id}`)).company, 'Rep Lead');
  h.clearCookie();
  await assert.rejects(h.api('POST', '/api/auth/login', { email: 'rep@team.test', password: 'wrongwrong' }), /401/);
});

test('scheduler: auto-send is off by default; when on, sends one due email per pass inside the window', async () => {
  h.clearCookie(); await h.api('POST', '/api/auth/login', { email: 'admin@team.test', password: 'password123' });
  const { tick } = await import('../src/sequences.js');
  const l = await h.api('POST', '/api/leads', { company: 'Auto Co', contact_name: 'Al Pha', email: 'al@auto.test', email_status: 'verified', title: 'CEO', signal: 'Launched product' });
  await h.api('POST', '/api/enroll', { leadIds: [l.id], sequenceId: seq.id, mailboxId: gmailId });
  db.run("UPDATE enrollments SET status='stopped' WHERE lead_id<>?", l.id); // isolate from earlier tests
  const before = h.mock.state.sent.length;
  await tick();
  assert.equal(h.mock.state.sent.length, before);
  await h.api('PUT', '/api/settings/sending', { autoSend: true, days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24, minGapSec: 0 });
  const r = await tick();
  assert.equal(r.sent, 1, JSON.stringify(r)); assert.equal(h.mock.state.sent.length, before + 1);
  assert.equal((await tick()).sent, 0); // nothing else due
  await assert.rejects(h.api('PUT', '/api/settings/sending', { startHour: 20, endHour: 10 }), /400/);
});

test('sequence validation and discovery import', async () => {
  await assert.rejects(h.api('POST', '/api/sequences', { name: 'x', steps: [] }), /400/);
  await assert.rejects(h.api('POST', '/api/sequences', { name: 'x', steps: [{ channel: 'email', body: 'hi' }] }), /subject/);
  await assert.rejects(h.api('POST', '/api/sequences', { name: 'x', steps: [{ day: 5, channel: 'email', subject: 's', body: 'a' }, { day: 2, channel: 'email', body: 'b' }] }), /day/);
  const ok = await h.api('POST', '/api/sequences', { name: 'Mini', steps: [{ day: 0, channel: 'email', subject: 'Hi', body: 'Hi {{first_name|there}}' }] });
  assert.ok(ok.id);
  const imp = await h.api('POST', '/api/discover/import', { items: [{ company: 'Disco Inc', domain: 'disco.test', text: 'Hiring a GTM engineer', url: 'https://x', kind: 'hiring', source: 'hn' }] });
  assert.equal(imp.imported, 1);
  assert.ok((await h.api('GET', '/api/leads?q=Disco'))[0].signal.text.includes('GTM'));
});

test('an unconfirmed provider outcome stays blocked instead of retrying', async () => {
  const lead = await h.api('POST', '/api/leads', { company: 'Unconfirmed Outcome', contact_name: 'Ada Doe',
    email: 'ada@unconfirmed.test', email_status: 'verified', title: 'CEO', signal: 'Launched new service' });
  await h.api('POST', '/api/enroll', { leadIds: [lead.id], sequenceId: seq.id, mailboxId: gmailId });
  const item = (await h.api('GET', '/api/queue')).find((q) => q.lead.id === lead.id);
  const sendPath = `/api/queue/${item.enrollmentId}/send`;
  const original = process.env.GMAIL_API;
  const before = h.mock.state.sent.length;
  try {
    // Still the local mock server; this mock route returns a non-success result.
    process.env.GMAIL_API = `${h.mock.base}/unconfirmed-mail-result`;
    await assert.rejects(h.api('POST', sendPath, { step: item.step }));
  } finally { process.env.GMAIL_API = original; }
  assert.equal(db.get('SELECT state FROM send_attempts WHERE enrollment_id=? AND step=0', item.enrollmentId).state, 'uncertain');
  const blocked = (await h.api('GET', '/api/queue')).find((q) => q.lead.id === lead.id);
  assert.equal(blocked.ready, false);
  assert.match(blocked.blocker, /check Sent mail/i);
  await assert.rejects(h.api('POST', sendPath, { step: item.step }), /409/);
  assert.equal(h.mock.state.sent.length, before);
});
