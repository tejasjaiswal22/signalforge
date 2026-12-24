// This adapter has no network transport. Only fictional workspace records live in this tab.
import {localDate, ruleScore, tier, parseCsv, mapHeaders, cleanDomain, validEmail,
  emailKey, normStatus, routedOwner, signalTypes} from './rules.js';

const storageKey = 'sf.demo.tab.v2';
const team = [
  {id:1,name:'Tejas',email:'tejas@example.test',role:'admin'},
  {id:2,name:'Mira Shah',email:'mira@example.test',role:'rep'},
  {id:3,name:'Sam Roy',email:'sam@example.test',role:'rep'}
];
const owner = id => team.find(u => u.id === Number(id))?.name || 'Unassigned';
const day = 86400000;
const icp = {keywords:['voice ai','saas','outbound','revenue','enrichment'],titles:['founder','ceo','vp sales','head of growth','gtm','revenue'],minSize:2,maxSize:500};
const age = days => Date.now() - days * day;
const dated = n => n == null ? null : localDate(n);
const activity = (kind,text,at=Date.now()) => ({kind,text,at,actor:'Tejas'});
function seed() {
  const data = { leads:[], deals:[], counter:100, routing:{funding:2, hiring:1, launch:3}, sequences:[
    {id:1, name:'Signal follow-up',active:0,steps:[
      {day:0,channel:'email',subject:'{{company}} prospecting',body:'Hi {{first_name|there}},\n\n{{signal}}\n\nWe help sales teams enrich each new account and route it to the right rep. Would a short example using {{company}} be useful?\n\n{{sender_name}}'},
      {day:3,channel:'linkedin',note:'Review their recent post.',body:'Connect with {{first_name|them}} on LinkedIn.'}
    ]}
  ]};
  const samples = [
    ['Juniper Relay','Tara Singh','VP Sales','hiring','Hiring four outbound reps in London.',1,'replied','qualified',4500,'Confirm the pilot team',-2,8,3],
    ['Quartzfield Labs','Noah Lee','Founder','funding','Raised a seed round to expand its revenue team.',1,'meeting','discovery',7000,'Run discovery with the founder',0,12,1],
    ['Cedarline Systems','Eva Roy','Head of Growth','launch','Launched an enterprise plan for SaaS teams.',2,'meeting','proposal',9000,'Review procurement questions',2,-1,16],
    ['Northglass Studio','Aman Dev','CEO','hiring','Opened a GTM engineering role.',3,'won','won',3000,'',null,-4,4],
    ['Mallow Cloud','Nina Chen','Head of Growth','hiring','Hiring its first revenue operations lead.',1,'new'],
    ['Tandem Ridge','Ari Patel','Founder','funding','Raised a Series A for its voice AI product.',2,'new'],
    ['Orbit Works','Ria Lee','GTM Lead','news','Expanded its sales team to India.',1,'replied'],
    ['Silverbay','Mo Patel','Founder','launch','Released an enrichment API.',1,'new'],
    ['Oakwell Data','Leo James','CEO','news','Consolidating its data providers.',1,'lost','lost',5000,'',null,-5,5]
  ];
  samples.forEach(([company,name,title,kind,text,uid,stage,ds,amount,step,due,close,days],i) => {
    const domain = company.toLowerCase().replaceAll(' ','')+'.test';
    const email = name.split(' ')[0].toLowerCase()+'@'+domain;
    const lead = saveLead(data,{company,domain,contact_name:name,title,email,email_status:i===5?'unknown':i===7?'risky':'verified',size:60+i*15,signal:text,signal_kind:kind});
    lead.signals[0].detected_at = age((days || 0)+1);
    lead.activity[0].at = lead.signals[0].detected_at;
    lead.activity[1].text='Assigned to '+owner(uid);
    lead.activity[1].at=lead.activity[0].at;
    Object.assign(lead,{stage,owner_id:uid});
    if (stage === 'replied' || stage === 'meeting') {
      lead.messages.push({direction:'in',subject:'Re: Pilot',snippet:'Can you share the proposed scope this week?',at:age(days||0)});
      lead.activity.unshift(activity('reply','Asked for the pilot scope.',age(days||0)));
    }
    if (ds) {
      const d = saveDeal(data,{lead_id:lead.id,stage:ds,title:company+' / '+['Pilot','Expansion','Annual plan','Onboarding'][i%4],amount,currency:'USD',owner_id:uid,next_step:step,next_step_due:dated(due),expected_close_date:dated(close)});
      Object.assign(d,{stage:ds,updated_at:age(days)});
      d.activity[0].at=d.updated_at;
      if(ds !== 'qualified') d.activity.unshift(activity('stage','Moved to '+ds,d.updated_at));
    }
  });
  return data;
}

function score(lead) {
  const {score,reasons} = ruleScore(lead,lead.signals,icp);
  return {...lead,owner_name:owner(lead.owner_id),score,score_reasons:reasons,tier:tier(score),signal:lead.signals[0]||null};
}
function addSignal(lead,kind,text,url) {
  text=String(text||'').trim();
  if (!text) throw Error('Enter a buying signal.');
  if (!signalTypes.includes(kind)) kind='manual';
  if (lead.signals.some(s => s.kind===kind && s.text===text)) return;
  lead.signals.unshift({kind,text,url,detected_at:Date.now()});
  lead.activity.unshift(activity('signal',text));
}
function saveLead(state,input) {
  const email = input.email?.trim().toLowerCase() || '';
  if (email && !validEmail(email)) throw Error('Enter a valid work email.');
  const domain = cleanDomain(input.domain) || (email && !/@(gmail|yahoo|outlook)\.com$/.test(email) ? email.split('@')[1] : '');
  const company = input.company?.trim() || domain || email;
  if (!company) throw Error('Add a company, domain or email.');
  const name = input.contact_name || [input.first_name,input.last_name].filter(Boolean).join(' ');
  const existing = state.leads.find(l => (email && emailKey(email)===emailKey(l.email)) ||
    (!email && !l.email && (domain||company).toLowerCase()===(l.domain||l.company).toLowerCase() && name.toLowerCase()===(l.contact_name||'').toLowerCase()));
  const lead = existing || { id:++state.counter,stage:'new',messages:[],enrollments:[],signals:[],activity:[],
    owner_id:input.signal ? routedOwner(state.routing,input.signal_kind||'manual',team,1) : 1 };
  for (const [field,v] of Object.entries({...input,company,domain,email,contact_name:name,email_status:email?normStatus(input.email_status):'unknown'})) {
    if (!lead[field] && field!=='signal') lead[field]=v;
    if(field==='email_status' && lead.email===email && lead.email_status==='unknown') lead.email_status=v;
  }
  if (input.signal) addSignal(lead,input.signal_kind,input.signal,input.signal_url);
  if (!existing) {
    lead.activity.push(activity('routing','Assigned to '+owner(lead.owner_id)));
    state.leads.unshift(lead);
  }
  return lead;
}
function saveDeal(state,body,d) {
  if (!d) {
    const l = state.leads.find(x => x.id === body.lead_id);
    if (!l) throw Error('Select an existing lead.');
    d = { id:++state.counter,stage:'qualified',can_edit:true,account_id:l.id,account_name:l.company,
      source_lead:{id:l.id,email:l.email,contact_name:l.contact_name}, source_signal:l.signals[0]||null,
      messages:l.messages.slice(),activity:[activity('handoff','Assigned to '+owner(body.owner_id))]};
    state.deals.unshift(d);
  } else {
    const stage = body.stage && body.stage!==d.stage;
    d.activity.unshift(activity(stage?'stage':'updated',stage ? d.stage+' → '+body.stage : 'Updated deal details'));
    if (body.owner_id && d.owner_id!==body.owner_id) d.activity.unshift(activity('handoff','Reassigned to '+owner(body.owner_id)));
  }
  Object.assign(d,body,{updated_at:Date.now()});
  d.owner_name=owner(d.owner_id);
  d.currency=d.currency.toUpperCase();
  if (!['won','lost'].includes(d.stage) && !d.next_step?.trim()) throw Error('Add a next step for this open deal.');
  return d;
}
function importRows(state,raw) {
  const [head,...rows] = parseCsv(raw);
  if (!rows.length || rows.length>1000) throw Error('Use a header and 1 to 1,000 sample rows.');
  const keys=Object.entries(mapHeaders(head));
  const result={created:0,updated:0,skipped:0,errors:[]};
  for (const row of rows) {
    const count=state.leads.length;
    try {
      saveLead(state,Object.fromEntries(keys.map(([k,i]) => [k,(row[i]||'').trim()])));
      result[count===state.leads.length?'updated':'created']++;
    } catch(e) {result.skipped++; result.errors.push(e.message);}
  }
  return result;
}
function accounts(state) {
  const map=new Map();
  const key=l=>(l.domain||l.company||l.email||String(l.id)).toLowerCase();
  for (const l of state.leads) {
    if (!map.has(key(l))) map.set(key(l),{id:l.id,name:l.company,domain:l.domain,contacts:[],signals:[],deals:[],activity:[]});
    const a=map.get(key(l));
    a.contacts.push({name:l.contact_name,title:l.title,email:l.email,lead_id:l.id});
    a.signals.push(...l.signals);
    a.activity.push(...l.activity);
  }
  for (const d of state.deals) {
    const l = state.leads.find(x=>x.id===d.account_id);
    const ref = l ? key(l) : 'former-'+d.account_id;
    if(!map.has(ref)) map.set(ref,{id:d.account_id,name:d.account_name,contacts:[],signals:[],deals:[],activity:[]});
    map.get(ref).deals.push(d);
  }
  return [...map.values()].map(a=>({...a,contact_count:a.contacts.length,deal_count:a.deals.length}));
}

export function demoRequest(state,method,path,body={}) {
  const url=new URL(path,'https://demo.invalid');
  const [,,type,num,sub] = url.pathname.split('/');
  const id=Number(num);
  const query=(url.searchParams.get('q')||'').toLowerCase(), stage=url.searchParams.get('stage');
  const match=(...fields)=>fields.join(' ').toLowerCase().includes(query);
  switch(type) {
    case 'me': return {user:team[0]};
    case 'status': return {mailboxes:[],next:[],intelligence:{},icp,sending:{autoSend:false}};
    case 'team': return team;
    case 'settings':
      if (method==='PUT' && num==='routing') state.routing=body;
      return {routing:state.routing,sender:{name:'Tejas'}};
    case 'stats': {
      const leadsByStage={};
      for (const l of state.leads) leadsByStage[l.stage]=(leadsByStage[l.stage]||0)+1;
      return {total:state.leads.length,tierA:state.leads.filter(l=>score(l).tier==='A').length,leadsByStage,queueDue:0};
    }
    case 'activity':
      return [...state.leads.flatMap(l=>l.activity.map(a=>({...a,company:l.company}))),
        ...state.deals.flatMap(d=>d.activity.map(a=>({...a,company:d.account_name})))].sort((a,b)=>b.at-a.at);
    case 'accounts': {
      const list=accounts(state);
      return id ? list.find(a=>a.id===id || a.contacts.some(c=>c.lead_id===id)) : list.filter(a=>match(a.name,a.domain));
    }
    case 'deals': {
      const d=state.deals.find(x=>x.id===id);
      if (method==='GET') return id ? d : state.deals;
      if (method==='POST' && d && sub==='notes') {
        const text=body.text?.trim();
        if (!text || text.length>2000) throw Error('Enter a note of 1 to 2,000 characters.');
        d.activity.unshift(activity('note',text));d.updated_at=Date.now();
        return {ok:true};
      }
      if (method==='POST' || (method==='PATCH' && d)) return saveDeal(state,body,d);
      break;
    }
    case 'leads': {
      if (num==='import') return importRows(state,body.csv);
      if (num==='rescore') return {rescored:state.leads.length};
      if (!num && method==='POST') return score(saveLead(state,body));
      if (!num) return state.leads.filter(l=>(!stage || l.stage===stage) && match(l.company,l.domain,l.contact_name,l.email))
        .map(score).sort((a,b)=>b.score-a.score);
      const l=state.leads.find(x=>x.id===id);
      if(!l) throw Error('Lead not found.');
      if(method==='DELETE') {
        state.leads=state.leads.filter(x=>x!==l);
        for (const d of state.deals) if (d.source_lead?.id===id) Object.assign(d,{source_lead:null,source_signal:null,messages:[]});
        return {ok:true};
      }
      if(method==='PATCH'){
        if(body.email && !validEmail(body.email)) throw Error('Check the email address.');
        if(body.email!==undefined && body.email!==l.email && !['invalid','risky'].includes(body.email_status)) body.email_status='unknown';
        Object.assign(l,body);
        if(!l.company && !l.domain && !l.email) throw Error('Add a company, domain or email.');
        l.activity.unshift(activity('updated','Lead updated · '+owner(l.owner_id)));
      }
      if(sub==='signals') addSignal(l,body.kind,body.text);
      return score(l);
    }
    case 'sequences': {
      if (method==='GET') return state.sequences;
      if (method==='DELETE') {state.sequences=state.sequences.filter(s=>s.id!==id); return {ok:true};}
      if (!body.name.trim() || !body.steps.length || body.steps.length>10 || body.steps.some((s,i)=>!s.body?.trim() || s.day < (body.steps[i-1]?.day || 0)) ||
          (body.steps[0].channel==='email' && !body.steps[0].subject?.trim())) throw Error('Check the name, subject, step order and body.');
      if (method==='POST') state.sequences.push({...body,id:++state.counter,active:0});
      else Object.assign(state.sequences.find(s=>s.id===id),body);
      return {ok:true};
    }
  }
  throw Error('This action requires a connected team workspace.');
}
export function startDemo(storage=sessionStorage) {
  let data=JSON.parse(storage.getItem(storageKey) || 'null') || seed();
  const persist = next => {
    try {storage.setItem(storageKey,JSON.stringify(next));}
    catch {throw Error('Demo storage is full. Export your changes and try a smaller list.');}
  };
  persist(data);
  return (method,path,body) => {
    if (path==='/api/auth/logout') {storage.removeItem(storageKey); return;}
    const copy=method==='GET'?data:structuredClone(data);
    const result=demoRequest(copy,method,path,body);
    if (method!=='GET') {persist(copy);data=copy;}
    return structuredClone(result);
  };
}
export const hasSession=()=>!!sessionStorage.getItem(storageKey);
