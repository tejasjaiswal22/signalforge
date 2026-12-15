import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { boot } from './harness.js';

test('Google onboarding verifies claims, limits access, and keeps Gmail permissions out', async t => {
  let response, captured, tokenCalls = 0;
  const endpoint = http.createServer(async (req,res) => {
    tokenCalls++;
    let raw = '';
    for await (const c of req) raw += c;
    captured = new URLSearchParams(raw);
    res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify(response));
  });
  await new Promise(r => endpoint.listen(0,'127.0.0.1',r)); t.after(() => endpoint.close());
  const id = 'mock-client', iss = 'https://accounts.google.com';
  const h = await boot({SIGN_IN_MODE:'google', WORKSPACE_OWNER_EMAIL:'owner@gmail.com', SIGN_IN_GOOGLE_CLIENT_ID:id,
    SIGN_IN_GOOGLE_CLIENT_SECRET:'mock-secret', SIGN_IN_GOOGLE_TOKEN_URL:'http://127.0.0.1:'+endpoint.address().port});
  t.after(h.close);
  const { api } = h;
  assert.deepEqual(await api('GET','/api/bootstrap'), {authMode:'google',googleReady:true});
  await assert.rejects(api('POST','/api/auth/register',{email:'owner@gmail.com',password:'example123'}),/403/);
  await assert.rejects(api('POST','/api/auth/login',{email:'owner@gmail.com',password:'example123'}),/403/);

  const make = async (claims) => {
    const r = await fetch(h.base+'/auth/team-google/start',{redirect:'manual'});
    assert.equal(r.status,302);
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie,/HttpOnly; SameSite=Lax; Path=\/auth\/team-google; Max-Age=600/);
    const a = new URL(r.headers.get('location')).searchParams;
    assert.equal(a.get('scope'),'openid email profile');
    assert.equal(a.get('code_challenge_method'),'S256');
    assert.equal(a.get('redirect_uri'),h.base+'/auth/team-google/callback');
    const p = {iss,aud:id,nonce:a.get('nonce'),exp:Math.floor(Date.now()/1000)+300,email_verified:true,...claims};
    response = {id_token:'header.'+Buffer.from(JSON.stringify(p)).toString('base64url')+'.mock-signature'};
    return {a,cookie:cookie.split(';')[0], go: ({state = a.get('state'), cookieHeader = cookie.split(';')[0], code = 'test-code'} = {}) =>
      fetch(h.base+'/auth/team-google/callback?'+new URLSearchParams({code,state}),{redirect:'manual',headers:{cookie:cookieHeader}})};
  };
  const owner = {sub:'owner-id',email:'owner@gmail.com',name:'Owner'};
  const initial = await make(owner);
  assert.equal((await initial.go({cookieHeader:''})).headers.get('location'),'/#signin=retry');
  assert.equal((await initial.go({state:'not-issued'})).headers.get('location'),'/#signin=retry');
  assert.equal(tokenCalls,0);
  const wrongAudience = await make({...owner,aud:'unrelated-client'});
  assert.equal((await wrongAudience.go()).headers.get('location'),'/#signin=retry');
  const mismatch = await make({...owner,nonce:'wrong'});
  assert.equal((await mismatch.go()).headers.get('location'),'/#signin=retry');
  const outsider = await make({sub:'out-id',email:'unapproved@gmail.com'});
  assert.equal((await outsider.go()).headers.get('location'),'/#signin=not-approved');
  const invalidOwner = await make({...owner,email_verified:false});
  assert.equal((await invalidOwner.go()).headers.get('location'),'/#signin=not-approved');

  const successFlow=await make(owner);
  const success = await successFlow.go();
  assert.equal(success.headers.get('location'),'/');
  const cookies = success.headers.getSetCookie();
  assert.match(cookies[0],/Max-Age=0/);
  const auth = cookies[1].split(';')[0];
  assert.equal(createHash('sha256').update(captured.get('code_verifier')).digest('base64url'),successFlow.a.get('code_challenge'));
  const me = await api('GET','/api/me',undefined,{headers:{cookie:auth}});
  assert.equal(me.user.role,'admin');
  assert.equal(me.user.name,'Owner');
  const otherSubject = await make({...owner,sub:'another-id'});
  assert.equal((await otherSubject.go()).headers.get('location'),'/#signin=not-approved');

  await api('POST','/api/users',{email:'rep@gmail.com'},{headers:{cookie:auth}});
  const repFlow = await make({sub:'rep-id',email:'rep@gmail.com',name:'Rep Name'});
  const repRes = await repFlow.go();
  assert.equal(repRes.headers.get('location'),'/');
  const repAuth = repRes.headers.getSetCookie()[1].split(';')[0];
  assert.equal((await api('GET','/api/me',undefined,{headers:{cookie:repAuth}})).user.name,'Rep Name');
  assert.equal((await api('GET','/api/me',undefined,{headers:{cookie:repAuth}})).user.role,'rep');
  await assert.rejects(api('POST','/api/users',{email:'unapproved@gmail.com'},{headers:{cookie:repAuth}}),/403/);
});

test('Google sign-in disabled by missing credentials never opens legacy registration', async t => {
  const h = await boot({SIGN_IN_MODE:'google',SIGN_IN_GOOGLE_CLIENT_ID:'',SIGN_IN_GOOGLE_CLIENT_SECRET:''}); t.after(h.close);
  assert.deepEqual(await h.api('GET','/api/bootstrap'),{authMode:'google',googleReady:false});
  await assert.rejects(h.api('POST','/api/auth/register',{email:'owner@gmail.com',password:'password123'}),/403/);
});
