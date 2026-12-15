import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
process.env.DATA_DIR = os.tmpdir() + '/sf-unit';
process.env.APP_SECRET = 'unit-secret-unit-secret';
const { openDb, now } = await import('../src/db.js');
const { parseCsv, mapHeaders, upsertLead, importCsv, validEmail } = await import('../src/leads.js');
const { render, inWindow, wordCount, DEFAULT_SEQUENCE } = await import('../src/sequences.js');
const { ruleScore, tier } = await import('../src/scoring.js');
const { seal, unseal, signState, readState, hashPassword, checkPassword } = await import('../src/crypto.js');
const { emailKey, buildMime } = await import('../src/mail/util.js');
const { DEFAULT_SETTINGS } = await import('../src/db.js');
openDb(':memory:');

test('csv handles quotes, commas, newlines and BOM', () => {
  const rows = parseCsv('﻿Company,Notes\r\n"Acme, Inc","line1\nline2"\r\n"Say ""hi""",x\r\n');
  assert.deepEqual(rows, [['Company', 'Notes'], ['Acme, Inc', 'line1\nline2'], ['Say "hi"', 'x']]);
});

test('csv header aliases map', () => {
  const m = mapHeaders(['Company Name', 'Work Email', 'Job Title', 'Website', 'Buying Signal']);
  assert.equal(m.company, 0); assert.equal(m.email, 1); assert.equal(m.title, 2); assert.equal(m.domain, 3); assert.equal(m.signal, 4);
});

test('import dedupes by gmail dots/plus and fills gaps without overwriting', () => {
  const added = [];
  const r1 = importCsv('Company,Name,Email,Title,Signal\nAcme,Ann Lee,ann.lee@acme.com,CEO,Raised seed\nBeta,Bo,b.o+x@gmail.com,,\n', 1, (id, s) => added.push([id, s.text]));
  assert.equal(r1.created, 2); assert.deepEqual(added, [[1, 'Raised seed']]);
  const r2 = importCsv('Company,Name,Email,Title\nAcme Renamed,Ann Lee,ann.lee@acme.com,Founder\nBeta,Bo,bo@gmail.com,CTO\n', 1, () => {});
  assert.equal(r2.created, 0); assert.equal(r2.updated, 2);
  const out = upsertLead({ email: 'ann.lee@acme.com' }, 1);
  assert.equal(out.created, false);
});

test('import reports unusable csv clearly', () => {
  assert.match(importCsv('foo,bar\n1,2\n', 1, () => {}).errors[0], /No recognised columns/);
  assert.match(importCsv('company\n', 1, () => {}).errors[0], /header row/);
});

test('duplicate handling keeps records private across owners', async () => {
  const { createLead, importLeads } = await import('../src/service.js');
  const { get } = await import('../src/db.js');
  const owner = { id: 701, role: 'rep' };
  const colleague = { id: 702, role: 'rep' };
  const lead = await createLead(owner, { company: 'Private Lead Fixture', email: 'ada@import-fixture.test' });
  await assert.rejects(createLead(colleague, { email: 'ada@import-fixture.test', notes: 'Shared notes' }), /cannot be modified/);
  const report = await importLeads(colleague, 'Email,Title,Signal\nada@import-fixture.test,Founder,New office\n');
  assert.equal(report.skipped, 1);
  assert.deepEqual(report.ids, []);
  const untouched = get('SELECT notes,title FROM leads WHERE id=?', lead.id);
  assert.equal(untouched.notes, null);
  assert.equal(untouched.title, null);
  assert.equal(get('SELECT count(*) AS n FROM signals WHERE lead_id=?', lead.id).n, 0);
});

test('email validation', () => {
  assert.ok(validEmail('a@b.co')); assert.ok(!validEmail('a@b')); assert.ok(!validEmail('a b@c.com'));
  assert.equal(emailKey('J.Doe+tag@Gmail.com'), 'jdoe@gmail.com'); assert.equal(emailKey('J.Doe+tag@corp.com'), 'j.doe@corp.com');
});

test('templates: fallback, missing, and the default sequence is under 80 words with no em dashes', () => {
  assert.deepEqual(render('Hi {{first_name|there}} at {{company}}', { company: 'Acme' }), { text: 'Hi there at Acme', missing: [] });
  assert.deepEqual(render('{{signal}}', {}).missing, ['signal']);
  for (const s of DEFAULT_SEQUENCE.filter((x) => x.channel === 'email')) {
    assert.ok(wordCount(s.body) < 80, `${wordCount(s.body)} words`); assert.ok(!/[—–]/.test(s.body + (s.subject || '')));
  }
});

test('scoring: fresh strong signal beats stale; decision-maker title matters; deterministic', () => {
  const icp = DEFAULT_SETTINGS.icp; const lead = { title: 'Founder', industry: 'Voice AI', company: 'X', size: 20 };
  const fresh = ruleScore(lead, [{ kind: 'hiring', text: 'Hiring GTM', detected_at: now() }], icp);
  const stale = ruleScore(lead, [{ kind: 'hiring', text: 'Hiring GTM', detected_at: now() - 120 * 86400000 }], icp);
  const none = ruleScore(lead, [], icp);
  assert.ok(fresh.score > stale.score && stale.score > none.score, `${fresh.score} ${stale.score} ${none.score}`);
  assert.equal(ruleScore(lead, [], icp).score, none.score);
  assert.ok(ruleScore({ ...lead, title: 'Intern' }, [], icp).score < none.score);
  assert.equal(tier(75), 'A'); assert.equal(tier(55), 'B'); assert.equal(tier(54), 'C'); assert.ok(fresh.score <= 100);
});

test('sending window respects tz, weekday and hours', () => {
  const s = { tz: 'Asia/Kolkata', startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] };
  assert.ok(inWindow(s, new Date('2026-12-07T05:00:00Z'))); // Mon 10:30 IST
  assert.ok(!inWindow(s, new Date('2026-12-07T13:00:00Z'))); // Mon 18:30 IST
  assert.ok(!inWindow(s, new Date('2026-12-06T05:00:00Z'))); // Sunday
});

test('crypto: seal round trip, tamper detection, signed state expiry, passwords', () => {
  const o = { refresh_token: 'r' }; const s = seal(o, 'k');
  assert.deepEqual(unseal(s, 'k'), o);
  assert.throws(() => unseal(s, 'other'));
  const st = signState({ u: 1 }, 'k'); assert.equal(readState(st, 'k').u, 1);
  assert.equal(readState(st + 'x', 'k'), null); assert.equal(readState(signState({ u: 1 }, 'k', -1), 'k'), null);
  const h = hashPassword('hunter22'); assert.ok(checkPassword('hunter22', h)); assert.ok(!checkPassword('nope', h));
});

test('MIME is valid, utf-8 safe and threads', () => {
  const m = buildMime({ from: 'a@b.com', fromName: 'Ünï', to: 'c@d.com', subject: 'Héllo', text: 'Hi\nthere', messageId: '<1@b.com>', inReplyTo: '<0@b.com>', references: '<0@b.com>', listUnsubscribe: 'a@b.com' });
  assert.match(m, /Subject: =\?UTF-8\?B\?/); assert.match(m, /In-Reply-To: <0@b.com>/); assert.match(m, /List-Unsubscribe: <mailto:a@b.com/);
  const body = m.split('\r\n\r\n')[1].replace(/\r\n/g, '');
  assert.equal(Buffer.from(body, 'base64').toString(), 'Hi\r\nthere');
});
