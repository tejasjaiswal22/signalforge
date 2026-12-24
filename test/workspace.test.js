import {test} from 'node:test';
import assert from 'node:assert/strict';
import {boot} from './harness.js';
import {alerts,localDate,totals,csv,parseCsv} from '../public/rules.js';
import {startDemo} from '../public/demo.js';
import {readFileSync} from 'node:fs';

test('first admin setup stays private while the demo blocks form submission and network data requests',()=>{
  const html=readFileSync(new URL('../public/demo.html',import.meta.url),'utf8');
  assert.match(html,/connect-src 'none'/);
  assert.match(html,/form-action 'none'/);
  assert.match(html,/data-demo/);
});

test('deal alerts use calendar days and ignore closed records',()=>{
  const today=new Date(2026,0,1,0,10);
  assert.equal(localDate(-1,today),'2025-12-31');
  const row={stage:'discovery',next_step_due:'2025-12-31',expected_close_date:'2025-12-10',updated_at:today-14*86400000};
  assert.deepEqual(alerts(row,today),['Overdue','Past close','Stale']);
  assert.deepEqual(alerts({...row,stage:'won'},today),[]);
  assert.deepEqual(alerts({stage:'qualified',next_step_due:'2026-01-01'},today),['Due today']);
  assert.deepEqual(alerts({stage:'qualified'},today),['Unscheduled']);
});

test('pipeline keeps currencies separate and CSV escapes spreadsheet formulas and quotes',()=>{
  const rows=[['USD',0.1],['USD',0.2],['INR',100],['EUR',null]].map(([currency,amount])=>({currency,amount}));
  assert.deepEqual(totals(rows),[{currency:'INR',amount:100},{currency:'USD',amount:0.3}]);
  assert.deepEqual(parseCsv(csv([['Name','Note'],[' =1+2','hello, "Ray"\nthere']])),[['Name','Note'],["' =1+2",'hello, "Ray"\nthere']]);
});

test('demo can route, score, import, assign, annotate, move, reload and reset without server calls',()=>{
  const map=new Map();
  const tab={getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
  let api=startDemo(tab);
  const initial=api('GET','/api/leads').length;
  api('PUT','/api/settings/routing',{funding:3});
  const csv='Company,Name,Email,Signal Type,Signal\nExample,Test User,one@example.test,funding,New round';
  assert.equal(api('POST','/api/leads/import',{csv}).created,1);
  assert.equal(api('POST','/api/leads/import',{csv}).updated,1);
  const lead=api('GET','/api/leads?q=one%40example.test')[0];
  assert.equal(lead.owner_id,3);
  assert.ok(lead.score>0);
  const d=api('POST','/api/deals',{title:'Test deal',lead_id:lead.id,owner_id:2,next_step:'Call tomorrow',currency:'inr'});
  const path='/api/deals/'+d.id;
  api('POST',path+'/notes',{text:'Spoke with founder'});
  api('PATCH',path,{stage:'won'});
  api=startDemo(tab);
  const updated=api('GET',path);
  assert.equal(updated.stage,'won');
  assert.equal(updated.source_signal.text,'New round');
  assert.ok(updated.activity.some(a=>a.text==='Spoke with founder'));
  assert.equal(updated.currency,'INR');
  assert.throws(()=>api('POST','/api/queue/1/send',{}));
  assert.throws(()=>api('POST','/api/deals',{lead_id:lead.id,currency:'USD'}));
  api('POST','/api/auth/logout');
  assert.equal(startDemo(tab)('GET','/api/leads').length,initial);
});
test('admin-controlled routing applies only on creation and deal notes follow access rules',async t=>{
  const h=await boot(); t.after(h.close);
  const {api}=h;
  const password='test-only-password';
  const login=name=>api('POST','/api/auth/login',{email:name+'@sf.test',password});
  const admin=(await api('POST','/api/auth/register',{name:'Admin',email:'admin@sf.test',password})).user;
  const add=async name=>(await api('POST','/api/users',{name,email:name+'@sf.test',password})).id;
  const ae=await add('ae'),other=await add('second');
  await assert.rejects(api('PUT','/api/settings/routing',{hiring:999}),/400/);
  await api('PUT','/api/settings/routing',{hiring:ae,launch:other});
  const r=await api('POST','/api/leads',{company:'Milo',signal:'Adding reps',signal_kind:'hiring',email:'one@example.test',email_status:'verified'});
  const csv='Company,Email,Signal Type,Signal\nMilo,one@example.test,launch,Launch day\nDot,dot@example.test,launch,Free trial';
  await api('POST','/api/leads/import',{csv});
  assert.ok((await api('POST','/api/leads/import',{csv:'wrong\nheaders'})).errors.length);
  const rows=await api('GET','/api/leads');
  assert.equal(rows.length,2);
  assert.equal(rows.find(l=>l.id===r.id).owner_id,ae);
  assert.equal(rows.find(l=>l.company==='Dot').owner_id,other);
  const edited=await api('PATCH','/api/leads/'+r.id,{email:'changed@example.test',email_status:'verified'});
  assert.equal(edited.email_status,'unknown');
  await login('ae');
  await assert.rejects(api('PUT','/api/settings/routing',{launch:ae}),/403/);
  assert.equal((await api('GET','/api/leads')).length,1);
  const d=await api('POST','/api/deals',{lead_id:r.id,owner_id:admin.id,title:'Pilot',next_step:'Meet'});
  const path='/api/deals/'+d.id+'/notes';
  await assert.rejects(api('POST',path,{text:'Blocked'}),/403/);
  await login('second');
  await assert.rejects(api('POST',path,{text:'Inaccessible'}),/404/);
  await login('admin');
  await assert.rejects(api('POST',path,{text:'  '}),/400/);
  await api('POST',path,{text:'Confirmed seats'});
  assert.equal((await api('GET','/api/deals/'+d.id)).activity[0].text,'Confirmed seats');
});
test('CSV verification applies only to the matching address',async t=>{
  const h=await boot(); t.after(h.close);
  const {api}=h;
  await api('POST','/api/auth/register',{email:'admin@sf.test',password:'test-only-password'});
  const csv='Company,Name,Email,Email Status\nEcho,John,original@echo.test,unknown\nEcho,John,other@echo.test,verified';
  await api('POST','/api/leads/import',{csv});
  const [lead]=await api('GET','/api/leads');
  assert.equal(lead.email,'original@echo.test');
  assert.equal(lead.email_status,'unknown');
  await api('POST','/api/leads/import',{csv:'Email,Email Status\noriginal@echo.test,verified'});
  assert.equal((await api('GET','/api/leads/'+lead.id)).email_status,'verified');
});
