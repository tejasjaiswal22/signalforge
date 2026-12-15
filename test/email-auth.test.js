import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { boot } from './harness.js';

test('verified email onboarding admits only the owner and approved teammates', async (t) => {
  const sent = [];
  const mail = http.createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    sent.push({ body: JSON.parse(payload), authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type':'application/json' }).end('{"id":"mock"}');
  });
  await new Promise(r => mail.listen(0, '127.0.0.1', r));
  t.after(() => mail.close());
  const h = await boot({
    SIGN_IN_MODE:'email', WORKSPACE_OWNER_EMAIL:'owner@example.test', RESEND_API_KEY:'fake-key',
    SIGN_IN_FROM:'SignalForge <signin@example.test>', SIGN_IN_MAIL_API:`http://127.0.0.1:${mail.address().port}`,
  });
  t.after(h.close);
  const { api } = h;
  const request = (email, name) => api('POST', '/api/auth/email/request', { email, name });
  const inspect = (token) => api('POST', '/api/auth/email/inspect', { token });
  const confirm = (token, email) => api('POST', '/api/auth/email/confirm', { token, email });
  const link = (n) => new URL(sent[n].body.text.split('\n').find(l => l.startsWith('http')));
  const code = (n) => new URLSearchParams(link(n).hash.slice(1)).get('sign-in');

  assert.deepEqual(await api('GET','/api/bootstrap'), { authMode:'email', emailSignInReady:true });
  assert.deepEqual(await request('outsider@example.test','Outsider'), { ok:true });
  assert.equal(sent.length, 0);
  await assert.rejects(api('POST','/api/auth/register',{email:'outsider@example.test'}), /403/);
  await assert.rejects(api('POST','/api/auth/email/request',{email:'owner@example.test'},{headers:{'x-sf':'0'}}), /403/);
  await request('  Owner@Example.Test  ','Owner');
  assert.equal(sent[0].body.to[0], 'owner@example.test');
  assert.equal(sent[0].authorization, 'Bearer fake-key');
  assert.equal(link(0).origin, h.base);
  assert.equal(link(0).search, '');
  assert.equal((await api('GET','/api/me')).user, null);
  await request('owner@example.test','Owner');
  assert.equal(sent.length, 1);
  assert.deepEqual(await inspect(code(0)), {email:'owner@example.test'});
  await assert.rejects(confirm(code(0), 'wrong@example.test'), /400/);
  assert.equal((await confirm(code(0), 'owner@example.test')).user.role, 'admin');
  assert.equal((await api('GET','/api/me')).user.name, 'Owner');
  await assert.rejects(confirm(code(0), 'owner@example.test'), /400/);

  const repEmail = 'rep@example.test';
  await request(repEmail,'Rep');
  assert.equal(sent.length, 1);
  await api('POST','/api/users',{ email:repEmail, name:'' });
  h.clearCookie();
  await assert.rejects(api('POST','/api/auth/login',{email:repEmail,password:'whatever'}), /403/);
  await request(repEmail,'Rep');
  assert.equal(sent.length, 2);
  const db = await import('../src/db.js');
  const stored = db.get('SELECT * FROM email_signins WHERE email=?', repEmail);
  assert.notEqual(stored.token_hash, code(1));
  const race = await Promise.allSettled([confirm(code(1), repEmail),confirm(code(1), repEmail)]);
  const rep = race.find(r => r.status === 'fulfilled').value.user;
  assert.equal(rep.role, 'rep');
  assert.equal(rep.name, 'Rep');
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(api('POST','/api/users',{email:'outsider@example.test'}), /403/);
});

test('email sign-in fails closed if delivery has not been configured', async (t) => {
  const h = await boot({SIGN_IN_MODE:'email', RESEND_API_KEY:''});
  t.after(h.close);
  assert.deepEqual(await h.api('GET','/api/bootstrap'), {authMode:'email',emailSignInReady:false});
  await assert.rejects(h.api('POST','/api/auth/email/request',{email:'a@example.test'}), /503/);
  await assert.rejects(h.api('POST','/api/auth/register',{email:'a@example.test',password:'password123'}), /403/);
});
