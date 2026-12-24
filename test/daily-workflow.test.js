import {test} from 'node:test';
import assert from 'node:assert/strict';
import {boot} from './harness.js';
import {get,run} from '../src/db.js';

const creds=name=>({email:name+'@daily.test',password:'workspace-only-fixture'});
async function session(api,name,action='signup') {
  const raw=await api('POST','/api/workspaces/'+action,creds(name),{raw:true});
  assert.equal(raw.status,200);
  return {headers:{cookie:raw.headers.get('set-cookie').split(';')[0]}};
}

test('workspace overview reads all visible leads and paginated API has stable boundaries',async t=>{
  const {api,close}=await boot();t.after(close);
  const admin=await session(api,'daily');
  const leads=Array.from({length:1002},(_,i)=>({id:i+1,owner_id:1,company:'test'+i,email_status:'unknown',
    score:1,stage:'new',created_at:1,updated_at:1}));
  run('UPDATE sf_workspaces SET data=?',JSON.stringify({leads}));
  const data=await api('GET','/api/overview',undefined,admin);
  assert.equal(data.leads.length,1002);
  assert.equal(data.stats.total,1002);
  assert.deepEqual(data.tasks,[]);
  assert.ok(data.storage.used<data.storage.limit);
  const page=await api('GET','/api/leads?limit=1000&offset=1000',undefined,admin);
  assert.deepEqual(page.map(l=>l.id),[1001,1002]);
  await assert.rejects(api('GET','/api/overview',undefined,{headers:{...admin.headers,'x-sf-member':'workspace-999'}}),/401/);
  const backup=await api('GET','/api/workspaces/export',undefined,admin);
  assert.equal(backup.records.leads.length,1002);
  assert.doesNotMatch(JSON.stringify(backup),/pass_hash|key_hash|token_hash/);
  assert.equal(get('SELECT count(*) n FROM leads').n,0);
});

test('task lifecycle, links, team permissions, reassignment and isolated exports',async t=>{
  const {api,close}=await boot();t.after(close);
  const owner=await session(api,'admin'), other=await session(api,'other');
  const me=(await api('GET','/api/me',undefined,owner)).user;
  const repId=(await api('POST','/api/users',creds('rep'),owner)).id;
  const rep=await session(api,'rep','login');
  const lead=await api('POST','/api/leads',{company:'Buyer',signal:'New role'},owner);
  const deal=await api('POST','/api/deals',{lead_id:lead.id,title:'Pilot',next_step:'Send invite'},owner);
  const data={title:'Call',due:'2027-01-01',lead_id:lead.id};
  const add=(body,opts=owner)=>api('POST','/api/tasks',body,opts);
  await assert.rejects(add({...data,due:'2027-02-30'}),/400/);
  await assert.rejects(add({...data,owner_id:repId}),/400/);
  await assert.rejects(add(data,rep),/404/);
  await assert.rejects(add({...data,owner_id:me.id},rep),/403/);
  await assert.rejects(add({...data,deal_id:deal.id}),/400/);
  await api('POST','/api/leads/bulk',{ids:[lead.id],owner_id:repId},owner);
  const task=await add({...data,owner_id:repId});
  assert.equal(task.linked_name,'Buyer');
  const path='/api/tasks/'+task.id;
  const patch=body=>api('PATCH',path,body,rep);
  assert.deepEqual(await api('GET','/api/tasks',undefined,other),[]);
  await assert.rejects(api('PATCH',path,{done:true},other),/404/);
  await assert.rejects(api('GET','/api/workspaces/export',undefined,rep),/403/);
  const overview=await api('GET','/api/overview',undefined,rep);
  assert.equal(overview.leads.length,1);
  assert.equal(overview.deals.length,0);
  assert.equal(overview.tasks[0].id,task.id);
  assert.equal((await patch({due:'2027-01-02'})).due,'2027-01-02');
  assert.ok((await patch({done:true})).completed_at);
  assert.equal((await patch({done:false})).completed_at,null);
  assert.ok((await api('GET','/api/leads/'+lead.id,undefined,rep)).activity.some(a=>a.kind==='task'));
  await api('POST','/api/leads/bulk',{ids:[lead.id],owner_id:me.id},owner);
  assert.deepEqual((await api('GET','/api/overview',undefined,rep)).tasks,[]);
  await assert.rejects(patch({done:true}),/404/);
  assert.equal((await add({title:'Meet',deal_id:deal.id,due:data.due})).linked_name,'Pilot');
  assert.equal((await api('GET','/api/deals/'+deal.id,undefined,owner)).activity[0].kind,'task');
  await api('DELETE','/api/leads/'+lead.id,undefined,owner);
  assert.equal((await api('GET','/api/tasks',undefined,owner)).length,1);
});

test('bulk updates are scoped, all-or-nothing, and cannot reset opt-outs',async t=>{
  const {api,close}=await boot(); t.after(close);
  const owner=await session(api,'bulk');
  const repId=(await api('POST','/api/users',creds('sales'),owner)).id;
  const rep=await session(api,'sales','login');
  const lead=await api('POST','/api/leads',{company:'First',email:'first@corp.test'},rep);
  const privateLead=await api('POST','/api/leads',{company:'Second'},owner);
  const bulk=(body,opts=rep)=>api('POST','/api/leads/bulk',body,opts);
  const ids=[lead.id,privateLead.id];
  await assert.rejects(bulk({ids,stage:'meeting'}),/404/);
  await assert.rejects(bulk({ids:[lead.id],owner_id:repId}),/403/);
  await assert.rejects(bulk({ids,stage:'sequenced'},owner),/400/);
  assert.equal((await api('GET','/api/leads',undefined,rep))[0].stage,'new');
  assert.equal((await bulk({ids,stage:'contacted'},owner)).changed,2);
  await api('PATCH','/api/leads/'+lead.id,{stage:'unsubscribed'},rep);
  await assert.rejects(bulk({ids,stage:'new'},owner),/409/);
  const rows=(await api('GET','/api/overview',undefined,owner)).leads;
  assert.ok(rows.find(l=>l.id===lead.id).suppressed);
  assert.equal(rows.find(l=>l.id===privateLead.id).stage,'contacted');
});

import {parseCsv,clayMapping,prepareImport,readiness} from '../public/rules.js';
test('Clay mapping pairs statuses with addresses and reports rejected or duplicate rows',async t=>{
  const rows=parseCsv('Company Name,First Name,Last Name,Work Email,Email Status,Fallback Email,Fallback Status,Recent News,Notes\n'+
    'Acme,Rae,Lee,wrong@acme.test,risky,rae@acme.test,valid,Hiring,"a,b"\n'+
    'Acme,Rae,Lee,rae+alias@acme.test,valid,,,,\n'+
    'Beta,Test,Buyer,,verified,b@beta.test,,Hiring,\n'+
    'Bad,Ty,Lee,not-mail,valid,,,,\n'+
    'Wrong,width\n'+
    'Alpha,Alex,Ray,ar@example.test,verified,ar2@example.test,verified,Funding,');
  const map=clayMapping(rows[0]);
  const existing=[{company:'Alpha',email:'ar@example.test'}];
  const data=prepareImport(rows,map,existing);
  assert.equal(data.fallback,2);
  assert.equal(data.checked,2);
  assert.equal(data.matched,1);
  assert.equal(data.issues.length,3);
  assert.equal(prepareImport(rows,map,existing,true).count,2);
  assert.throws(()=>parseCsv('a,b\n"bad',true),/unclosed/);
  const {api,close}=await boot(); t.after(close);
  const admin=await session(api,'clay');
  const res=await api('POST','/api/leads/import',{csv:data.text},admin);
  assert.equal(res.created,3);
  const leads=(await api('GET','/api/overview',undefined,admin)).leads;
  const acme=leads.find(l=>l.company==='Acme');
  assert.equal(acme.email,'rae@acme.test');
  assert.equal(acme.notes,'a,b');
  assert.equal(acme.contact_name,'Rae Lee');
  assert.equal(readiness(acme)[0],'ready');
  assert.equal(readiness({...acme,suppressed:true})[0],'blocked');
  assert.equal(readiness({...acme,signal:null})[0],'signal');
  const beta=leads.find(l=>l.company==='Beta');
  assert.equal(beta.email_status,'unknown');
  assert.equal(readiness(beta)[0],'verify');
  const again=await api('POST','/api/leads/import',{csv:data.text,skipMatches:true},admin);
  assert.equal(again.skipped,3);
  assert.equal(again.updated,0);
});

import {reviewDraft,clayPrompt} from '../public/rules.js';
test('first-touch drafts require saved identity, signal and valid placeholders',()=>{
  const l={email:'ann@example.test',email_status:'verified',stage:'new',company:'Acme',contact_name:'Ann Liu',signal:{text:'New roles'}};
  const step={channel:'email',day:0,subject:'{{company}} hiring',body:'Hi {{first_name}}, {{signal}}. Two roles?'};
  const draft=reviewDraft(step,l,'Sam');
  assert.deepEqual(draft.issues,[]);
  assert.equal(draft.body,'Hi Ann, New roles. Two roles?');
  assert.ok(reviewDraft({...step,body:'{{unknown}}'},l,'Sam').issues.length);
  assert.ok(reviewDraft({...step,body:'{{bad-tag}}'},l,'Sam').issues.length);
  for(const patch of [{stage:'replied'},{suppressed:true},{has_deal:true},{email_status:'risky'},{contact_name:''},{signal:null}])
    assert.ok(reviewDraft(step,{...l,...patch},'Sam').issues.length);
  const prompt=clayPrompt('email checks','wasted research');
  for(const field of ['email checks','wasted research','{{first_name}}','{{company_name}}','{{recent_news}}','20 words','SKIP'])
    assert.ok(prompt.includes(field));
});

test('a handoff prevents first-touch drafts and opted-out aliases stay blocked after a new import',async t=>{
  const {api,close}=await boot();t.after(close);
  const a=await session(api,'prevent');
  const lead={company:'Acme',email:'ann+sales@example.test',contact_name:'Ann Lin',email_status:'verified',signal:'Updated funding'};
  const {id}=await api('POST','/api/leads',lead,a);
  const detail=()=>api('GET','/api/leads/'+id,undefined,a);
  const initial=await detail();
  assert.equal(initial.has_deal,false);
  await api('POST','/api/deals',{lead_id:id,title:'Acme',next_step:'Review pilot'},a);
  assert.equal((await detail()).has_deal,true);
  await api('PATCH','/api/leads/'+id,{stage:'unsubscribed'},a);
  await api('DELETE','/api/leads/'+id,undefined,a);
  await api('POST','/api/leads',{...lead,email:'ann@example.test'},a);
  const rows=(await api('GET','/api/overview',undefined,a)).leads;
  assert.equal(readiness(rows[0])[0],'blocked');
});
