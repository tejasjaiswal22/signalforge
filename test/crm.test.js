import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { boot } from './harness.js';
import { openDb, all, get, run } from '../src/db.js';

test('migration backfills accounts and contacts without changing legacy leads, and is repeatable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sf-crm-test-'));
  const file = path.join(dir,'existing.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, owner_id INTEGER, company TEXT, domain TEXT, email TEXT,
    contact_name TEXT, title TEXT, stage TEXT, created_at INTEGER, updated_at INTEGER);
    INSERT INTO leads VALUES (41,NULL,'Acme','acme.test','one@acme.test','One','CEO','replied',1,2);
    INSERT INTO leads VALUES (42,NULL,'ACME Inc','acme.test','two@acme.test','Two','AE','contacted',1,3);`);
  db.close();
  openDb(file);
  assert.equal(all('SELECT * FROM crm_accounts').length,1);
  assert.equal(all('SELECT * FROM crm_contacts').length,2);
  assert.equal(get('SELECT stage FROM leads WHERE id=41').stage,'replied');
  openDb(file);
  assert.equal(all('SELECT * FROM crm_lead_links').length,2);
  openDb(':memory:');
  fs.rmSync(dir,{recursive:true,force:true});
});

test('SDR hands off a sourced deal, AE updates it, other reps cannot access it', async (t) => {
  const h = await boot(); t.after(h.close);
  const { api } = h;
  const password = 'test-password-only';
  await api('POST','/api/auth/register',{email:'admin@sf.test',password,name:'Admin'});
  const add = async (slug) => (await api('POST','/api/users',{email:slug+'@sf.test',password,name:slug})).id;
  const sdr = await add('sdr'), ae = await add('ae'), other = await add('other');
  const login = (name) => api('POST','/api/auth/login',{email:name+'@sf.test',password});
  await login('sdr');
  const lead = await api('POST','/api/leads',{company:'Cardinal',domain:'cardinal.test',email:'contact@cardinal.test',contact_name:'Contact'});
  const sibling = await api('POST','/api/leads',{company:'Cardinal',domain:'cardinal.test',email:'founder@cardinal.test',
    contact_name:'Founder',signal:'Hiring a sales team',signal_kind:'hiring'});
  const [account] = await api('GET','/api/accounts?q=cardinal');
  assert.equal(account.contact_count,2);
  assert.equal((await api('GET','/api/accounts/'+account.id)).signals.length,1);
  // Synthetic recorded message, no mail providers are called.
  run("INSERT INTO messages(lead_id,direction,subject,snippet,at) VALUES(?, 'in', 'Re: Hiring', 'Open to a chat',?)",lead.id,Date.now()-1000);
  await assert.rejects(api('POST','/api/deals',{lead_id:lead.id,owner_id:ae,title:'Expansion'}),/next step/i);
  const deal = await api('POST','/api/deals',{lead_id:lead.id,owner_id:ae,title:'Expansion',next_step:'Book discovery',amount:1250.50,currency:'usd'});
  assert.equal(deal.stage,'qualified'); assert.equal(deal.owner_id,ae);
  assert.equal(deal.can_edit,false); assert.equal(deal.source_signal.kind,'hiring');
  assert.equal(deal.messages[0].snippet,'Open to a chat');
  assert.notEqual(sibling.id,lead.id);
  await assert.rejects(api('PATCH','/api/deals/'+deal.id,{stage:'won'}),/403/);
  await login('other');
  assert.deepEqual(await api('GET','/api/deals'),[]);
  assert.deepEqual(await api('GET','/api/accounts?q=cardinal'),[]);
  await assert.rejects(api('GET','/api/deals/'+deal.id),/404/);
  await assert.rejects(api('GET','/api/accounts/'+account.id),/404/);
  await login('ae');
  await assert.rejects(api('GET','/api/leads/'+lead.id),/404/);
  assert.equal((await api('GET','/api/accounts/'+account.id)).deals.length,1);
  assert.deepEqual((await api('GET','/api/accounts/'+account.id)).contacts,[]);
  assert.equal((await api('GET','/api/deals/'+deal.id)).source_lead.email,'contact@cardinal.test');
  await assert.rejects(api('PATCH','/api/deals/'+deal.id,{next_step_due:'2026-02-30'}),/400/);
  await assert.rejects(api('PATCH','/api/deals/'+deal.id,{amount:'nope'}),/400/);
  assert.equal((await api('PATCH','/api/deals/'+deal.id,{stage:'discovery',next_step:'Send proposal'})).stage,'discovery');
  const won = await api('PATCH','/api/deals/'+deal.id,{stage:'won',next_step:null});
  assert.equal(won.stage,'won'); assert.equal(won.amount,1250.5);
  assert.ok(won.activity.some(a => a.kind === 'stage' && /won/.test(a.text)));
  assert.deepEqual(await api('GET','/api/deals/insights'),[{kind:'hiring',qualified:1,open:0,won:1,lost:0,won_value:[{currency:'USD',amount:1250.5}]}]);
  assert.deepEqual(await api('PATCH','/api/deals/'+deal.id,{owner_id:other}),{id:deal.id,reassigned:true});
  await assert.rejects(api('GET','/api/deals/'+deal.id),/404/);
  await login('sdr'); assert.equal((await api('GET','/api/deals/'+deal.id)).owner_id,other);
  assert.equal((await api('GET','/api/deals/'+deal.id)).created_by,sdr);
});
