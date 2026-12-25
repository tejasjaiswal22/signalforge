import {test} from 'node:test';
import assert from 'node:assert/strict';
import {boot} from './harness.js';

const creds=name=>({email:name+'@daily.test',password:'workspace-only-fixture'});
async function session(api,name,action='signup') {
  const raw=await api('POST','/api/workspaces/'+action,creds(name),{raw:true});
  assert.equal(raw.status,200);
  return {headers:{cookie:raw.headers.get('set-cookie').split(';')[0]}};
}

test('startup includes only the current private workspace and clears to setup after logout',async t=>{
  const {api,close}=await boot({SETUP_TOKEN:'test-only-setup-token'}); t.after(close);
  const start=options=>api('GET','/api/me?start=1',undefined,options);
  const anonymous=await start();
  assert.deepEqual(anonymous,{user:null,setup:{needsSetup:true,setupTokenRequired:true}});
  const a=await session(api,'first'), b=await session(api,'second');
  const id=(await api('POST','/api/leads',{company:'First workspace lead'},a)).id;
  await api('POST','/api/tasks',{lead_id:id,title:'Check next step',due:'2027-01-04'},a);
  const rep=(await api('POST','/api/users',creds('newrep'),a)).id;
  const c=await session(api,'newrep','login');
  const [full,empty,scoped]=await Promise.all([start(a),start(b),start(c)]);
  assert.equal(full.overview.tasks.length,1);
  assert.deepEqual(full.overview,await api('GET','/api/overview',undefined,a));
  assert.equal(empty.overview.leads.length,0);
  assert.equal(scoped.user.id,rep);
  assert.equal(scoped.overview.leads.length,0);
  assert.equal(scoped.overview.tasks.length,0);
  assert.equal(scoped.overview.activity.length,0);
  assert.equal((await api('GET','/api/me',undefined,a)).overview,undefined);
  assert.doesNotMatch(JSON.stringify(full),/pass_hash|key_hash|token_hash|test-only-setup-token/);
  await api('POST','/api/auth/logout',{},a);
  assert.deepEqual(await start(a),anonymous);
});
