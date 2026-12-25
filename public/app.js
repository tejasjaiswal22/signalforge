'use strict';
// SignalForge UI. Plain DOM, no build step. All data goes through textContent, never innerHTML.
// The first-admin setup link carries its secret in the fragment, never the
// server URL. Remove it from the address bar before making any requests.
const setupParams = new URLSearchParams(location.hash.slice(1));
let privateSetupToken = setupParams.get('admin-setup');
if (setupParams.has('admin-setup')) history.replaceState(null, '', location.pathname + location.search);
const demo = document.documentElement?.hasAttribute('data-demo') || location.pathname === '/demo.html';
let demoApi, rules;
const S = { user:null, status:null, seqs:[], senderName:'' };

function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}
const kids = (a) => a.flat(Infinity).filter((k) => k != null && k !== false);
const put = (el, ...a) => el.append(...kids(a));
const fill = (el, ...a) => el.replaceChildren(...kids(a));
const svgLogo = () => { const d = document.createElement('div'); d.innerHTML = '<svg viewBox="0 0 32 32"><path d="M9 20l5-8 4 5 5-9"/></svg>'; return d.firstChild; };

// Cache only the active user's in-memory read, sharing in-flight requests.
let snapshot;
const overviewPaths = new Map(['deals','activity','team','stats','settings','sequences','tasks'].map(k=>['/api/'+k,k]));
overviewPaths.set('/api/leads?limit=1000','leads');
function applyOverview(data) {
  S.seqs=data.sequences;
  S.senderName=data.settings.sender?.name;
  taskBadge(data.tasks);
}
async function overview() {
  if (!snapshot || snapshot.user!==S.user || Date.now()-snapshot.at>15000) {
    const read={user:S.user,at:Date.now()};
    snapshot=read;
    read.result=request('GET','/api/overview').then(data=>{
      if(snapshot===read) {
        read.at=Date.now();
        applyOverview(data);
      }
      return data;
    }).catch(err=>{if(snapshot===read) snapshot=null;throw err;});
  }
  return snapshot.result;
}
async function api(method,path,body) {
  if (method==='GET' && S.user?.workspace && overviewPaths.has(path))
    return (await overview())[overviewPaths.get(path)];
  if (method!=='GET') snapshot=null;
  try { return await request(method,path,body); }
  finally { if(method!=='GET') snapshot=null; }
}
async function request(method, path, body) {
  if (demo) return demoApi(method,path,body);
  const headers={'content-type':'application/json','x-sf':'1'};
  if(S.user) headers['x-sf-member']=(S.user.workspace?'workspace-':'outbound-')+S.user.id;
  const r = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch { d = t; }
  if (!r.ok) { if (r.status === 401 && S.user) { S.user = null; boot(); } throw new Error((d && d.error) || `Request failed (${r.status})`); }
  return d;
}
function toast(msg, bad) { const t = h('div', { class: `toast${bad ? ' err' : ''}` }, msg); $('#toasts').append(t); setTimeout(() => t.remove(), bad ? 7000 : 3500); }
const $ = (s, r = document) => r.querySelector(s);
const run = async (btn, fn, ok) => { if (btn) btn.disabled = true; try { const r = await fn(); if (ok) toast(typeof ok === 'function' ? ok(r) : ok); return r; } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; } };
const ago = (ms) => { if (!ms) return 'never'; const s = Math.round((Date.now() - ms) / 1000); if (s < 60) return 'just now'; if (s < 3600) return `${Math.round(s / 60)}m ago`; if (s < 86400) return `${Math.round(s / 3600)}h ago`; return `${Math.round(s / 86400)}d ago`; };
const field = (label,input) => {
  if(!input.id) input.setAttribute('id','sf-field-'+(++fieldId));
  return h('div',{class:'f'},h('label',{for:input.id},label),input);
};
let fieldId = 0;
const pill = (txt, cls) => h('span', { class: `pill ${cls || ''}` }, txt);
const scoreEl = (l) => h('span', { class: 'score' }, l.score, pill(l.tier, l.tier));
const STAGES = ['new', 'sequenced', 'contacted', 'replied', 'meeting', 'won', 'lost', 'unsubscribed'];

// ---------------- boot + auth ----------------
async function boot() {
  snapshot=null; S.user=null; S.status=null; S.seqs=[]; S.senderName='';
  document.querySelectorAll('.drawer,.drawer-bg').forEach(el=>el.remove());
  const app = $('#app');
  fill(app,h('div',{class:'login',role:'status'},h('div',{class:'brand'},h('i',null,svgLogo()),'SignalForge'),h('p',{class:'muted'},'Loading workspace…')));
  try {
    // Start network and client-side rule loading together.
    const [module,start]=await Promise.all([import('./rules.js'),demo?null:api('GET','/api/me?start=1')]);
    rules=module;
    if (demo && !demoApi) {
      const local = await import('./demo.js');
      const open = () => { demoApi = local.startDemo(); boot(); };
      if (!local.hasSession() && !new URLSearchParams(location.search).has('start')) return demoEntry(open);
      demoApi = local.startDemo();
    }
    await enter(app,start);
  } catch(e) {
    fill(app,h('div',{class:'login'},h('h1',null,'SignalForge'),h('p',{class:'notice err'},e.message),
      h('button',{class:'btn',onclick:boot},'Retry')));
  }
}
async function enter(app,start) {
  S.user=(start || await api('GET','/api/me')).user;
  if (!S.user) {
    try { await authScreen(start?.setup); }
    catch (err) { put(app, h('div', { class: 'login' }, h('h1', null, 'SignalForge'), h('div', { class: 'notice err' }, err.message),
      h('button',{ class:'btn',onclick:boot },'Retry'))); }
    return;
  }
  if(S.user.workspace){
    S.status={mailboxes:[],providers:{},intelligence:{},next:[],sending:{autoSend:false}};
    if(start?.overview) snapshot={user:S.user,at:Date.now(),result:Promise.resolve(start.overview)};
    const data=await overview();
    shell(); applyOverview(data); route();
    return;
  }
  const [status, seqs, cfg] = await Promise.all([api('GET', '/api/status'), api('GET', '/api/sequences'), api('GET','/api/settings')]);
  S.senderName=cfg.sender?.name;
  S.status = status; S.seqs = seqs;
  shell(); route();
}

async function authScreen(setup) {
  const { needsSetup,setupTokenRequired } = setup || await api('GET', '/api/bootstrap');
  $('#app').replaceChildren();
  const labelField = (label, input) => h('div', { class: 'f' }, h('label', { for:input.id }, label), input);
  const title = needsSetup ? 'Set up your workspace' : 'Welcome back';
  const brand = h('div', { class:'brand', style:'padding-left:0' }, h('i',null,svgLogo()), 'SignalForge');
  const frame = (...body) => put($('#app'), h('div', { class:'login' }, brand, h('h1',null,title), ...body));
  const query = new URLSearchParams(location.search);
  if (!privateSetupToken && (query.has('signup') || query.has('login') ||
      (needsSetup && setupTokenRequired) || (!needsSetup && !query.has('outbound')))) {
    const signup = query.has('signup');
    const email = h('input',{id:'auth-email',type:'email',required:true,maxlength:254,placeholder:'you@company.com',autocomplete:'username'});
    const password = h('input',{id:'auth-password',type:'password',required:true,minlength:8,maxlength:256,
      placeholder:signup?'At least 8 characters':'Your password',autocomplete:signup?'new-password':'current-password'});
    const submit = h('button',{class:'btn pri start',type:'submit'},signup?'Create workspace':'Sign in');
    const error = h('p',{class:'notice err small',role:'alert',hidden:true});
    const signIn = async e=>{
      e.preventDefault();
      if (submit.disabled) return;
      submit.disabled=true;
      error.hidden=true;
      try {
        await api('POST',signup?'/api/workspaces/signup':'/api/workspaces/login',{email:email.value.trim(),password:password.value});
        password.value='';
        history.replaceState(null,'','/');
        await boot();
      } catch(err) {
        error.textContent=err.message;
        error.hidden=false;
      } finally {submit.disabled=false;}
    };
    put($('#app'),h('div',{class:'login welcome'},brand,
      h('h1',null,signup?'Create your workspace':'Welcome back'),
      h('p',{class:'sub'},signup?'Start a private CRM for your contacts, deals and follow-ups.':'Sign in to your SignalForge workspace.'),
      h('form',{onsubmit:signIn},labelField('Email',email),labelField('Password',password),error,submit),
      h('a',{class:'crm-link',href:signup?'/?login=1':'/?signup=1'},signup?'Already have a workspace? Sign in':'Create a workspace'),
      !needsSetup && h('p',{class:'private'},h('a',{class:'crm-link small',href:'/?outbound=1'},'Outbound installation sign-in'))));
    return;
  }
  if (!needsSetup) privateSetupToken = null;
  const email = h('input', { id:'auth-email', type:'email', required:true, placeholder:'you@company.com', autocomplete:'username' });
  const pw = h('input', { id:'auth-password', type:'password', required:true, minlength:needsSetup ? 8 : undefined,
    placeholder:needsSetup ? 'At least 8 characters' : 'Password', autocomplete:needsSetup ? 'new-password' : 'current-password' });
  const name = h('input', { id:'auth-name', autocomplete:'name', placeholder:'Your name' });
  const btn = h('button', { class:'btn pri', style:'width:100%', type:'submit' }, needsSetup ? 'Create admin account' : 'Sign in');
  const message = h('p', { role:'alert', hidden:true });
  const submit = async (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    btn.disabled = true; message.hidden = true;
    try {
      await api('POST', needsSetup ? '/api/auth/register' : '/api/auth/login',
        { email:email.value, password:pw.value, name:name.value, ...(setupTokenRequired ? {setupToken:privateSetupToken} : {}) });
      privateSetupToken = null;
      await boot();
    } catch (err) {
      message.textContent = err.message === 'Invalid setup token' ? 'This setup link is no longer valid. Ask for a fresh link.' : err.message;
      message.hidden = false;
    } finally { btn.disabled = false; }
  };
  frame(h('p', { class:'sub' }, needsSetup ? 'You’ll be the workspace admin. Add teammates later in Settings.' : 'Sign in to your outbound workspace.'),
    h('form', { class:'card', onsubmit:submit }, needsSetup && labelField('Name',name), labelField('Email',email), labelField('Password',pw), btn, message));
}

function canView(key) {
  if(key==='tasks') return !!S.user?.workspace;
  if(demo && key==='settings') return false;
  return !(demo || S.user?.workspace) || !['discover','queue'].includes(key);
}
function shell() {
  const nav = [['work', 'My work'], ['tasks','Tasks'], ['dashboard', 'Reports'], ['leads', 'Leads'], ['accounts', 'Accounts'], ['deals', 'Deals'], ['discover', 'Discover'], ['queue', 'Queue'], ['sequences', 'Sequences'], ['activity', 'Activity'], ['routing', 'Routing'], ['settings', 'Settings']].filter(([key])=>canView(key));
  $('#app').replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' }, h('div', { class: 'brand' }, h('i', null, svgLogo()), 'SignalForge'),
      S.user.workspace && h('button',{class:'btn quick-search',title:'Search workspace (Ctrl or ⌘ + K)',onclick:e=>run(e.currentTarget,quickSearch)},
        'Search',h('kbd',null,'Ctrl K')),
      h('nav', { class: 'nav' }, nav.map(([k, l]) => h('a', { href: `#/${k}`, 'data-k': k }, navIcon(k), h('span',{class:'grow'},l), k==='tasks' ? h('span',{class:'badge',id:'tbadge',hidden:true}) : k === 'queue' ? h('span', { class: 'badge', id: 'qbadge', hidden: true }) : null))),
      h('div', { class: 'me' }, h('b', null, S.user.name || S.user.email), h('div', null, demo?'Demo · This tab only':S.user.role),
        h('button', { class:'btn sm', style:'margin-top:8px', onclick:async()=>{
          if (demo && !confirm('Reset all sample data in this tab?')) return;
          await api('POST','/api/auth/logout');
          if (demo) {sessionStorage.removeItem('sf.demo.views'); location.replace('/demo.html');}
          else location.replace('/');
        }},demo?'Reset demo':'Sign out'))),
    h('main', { class: 'main', id: 'main' })));
  window.onhashchange = route;
  if (!demo && location.hash && !location.hash.startsWith('#/work')) api('GET', '/api/stats').then((s) => { const b = $('#qbadge'); if (b && s.queueDue) { b.textContent = s.queueDue; b.hidden = false; } }).catch(() => {});
}

const views = { tasks:(...args)=>tasksView(...args), work:(...args)=>myWork(...args), routing:(...args)=>routingView(...args), dashboard, leads, accounts, deals, discover, queue, sequences, activity, settings };
function route() {
  const [, k = 'work', qs] = location.hash.match(/^#\/([a-z]+)(?:\?(.*))?/) || [];
  document.querySelectorAll('.nav a').forEach((a) => a.classList.toggle('on', a.dataset.k === k));
  const root = $('#main'); if (!root) return;
  const main = h('div');
  root.replaceChildren(main);
  if (demo) main.append(h('div',{class:'demo-flag'},pill('Demo','ok'),'Samples only · Saved in this tab · Sending disabled',h('a',{class:'crm-link',href:'/'},'Exit')));
  const waiting=h('p',{class:'muted small',role:'status'},'Loading records…');
  const timer=setTimeout(()=>{if(main.isConnected) main.append(waiting);},250);
  (Object.hasOwn(views,k) && canView(k) ? views[k] : views.work)(main,new URLSearchParams(qs||''))
    .catch(e=>main.append(h('div',{class:'notice err'},e.message,' ',
      h('button',{class:'btn sm',onclick:()=>{snapshot=null;route();}},'Retry'))))
    .finally(()=>{clearTimeout(timer);waiting.remove();});
}
const head = (title, sub, ...actions) => h('div', { class: 'head' }, h('div', null, h('h1', null, title), sub && h('div', { class: 'sub' }, sub)), h('div', { class: 'row' }, actions));

// ---------------- dashboard ----------------
async function dashboard(m) {
  const [s, act, rows] = await Promise.all([api('GET', '/api/stats'), api('GET', '/api/activity'), api('GET','/api/deals')]);
  put(m,head('Reports','Pipeline value and outcomes by original buying signal.'),pipelineStats(rows),signalReport(rows),S.user.workspace && teamReport(await overview()));
  const st = S.status; const max = Math.max(1, ...Object.values(s.leadsByStage));
  put(m, head('Outbound', demo?'Sample lead stages and activity.':S.user.workspace?'Lead stages and recent activity.':'Email metrics cover the last 30 days.'),
    !demo && !S.user.workspace && (st.next.length > 1 || !st.mailboxes.length) ? h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Get set up'),
      h('div', { class: 'grid' }, st.next.map((n) => h('div', { class: 'row' }, pill('todo', 'warn'), n)))) : null,
    !demo && !S.user.workspace && h('div', { class: 'grid g4' }, [[s.total, 'Leads'], [s.tierA, 'Tier A (75+)'], [s.sent30d, 'Emails sent'], [s.replyRate == null ? '–' : `${s.replyRate}%`, `Reply rate (${s.replied30d} replied)`], [s.queueDue, 'Due in queue']]
      .map(([v, l]) => h('div', { class: 'card stat' }, h('b', null, v), h('span', null, l)))),
    h('div', { class: 'grid g2', style: 'margin-top:14px' },
      h('div', { class: 'card' }, h('h2', null, 'Pipeline'), STAGES.map((k) => h('div', { style: 'margin-bottom:10px' }, h('div', { class: 'row small' }, h('span', { class: 'grow' }, k), h('b', null, (s.leadsByStage[k]||0))), h('div', { class: 'bar' }, h('i', { style: `width:${((s.leadsByStage[k]||0) / max) * 100}%` }))))),
      h('div', { class: 'card' }, h('h2', null, 'Recent activity'), act.length ? feed(act.slice(0, 12)) : h('div', { class: 'muted' }, 'Nothing yet.'))));
}
const feed = (rows) => h('div', { class: 'tl' }, rows.map((a) => h('div', null, h('div', null, a.company ? h('b', null, `${a.company}: `) : null, a.text), h('div', { class: 'muted small' }, `${a.kind}${a.actor ? ` · ${a.actor}` : ''} · ${ago(a.at)}`))));

// ---------------- leads ----------------
async function leads(m,qs) {
  let rows=[], active=[], generation=0, page=0, last='';
  const selected=new Set();
  const out=h('div'), info=h('div',{class:'row section small muted'});
  async function load() {
    const n=++generation;
    const result=await api('GET','/api/leads?limit=1000');
    if (n!==generation || !m.isConnected) return;
    rows=result; selected.clear(); f.render();
  }
  const exportButton=h('button',{class:'btn',onclick:()=>downloadCsv('leads',[
    ['Company','Domain','Name','Title','Email','Email Status','LinkedIn','Signal Type','Signal','Signal URL','Owner','Score','Stage','Notes','Phone','Country','Industry','Employees','Outreach check'],
    ...active.map(l=>[l.company,l.domain,l.contact_name,l.title,l.email,l.email_status,l.linkedin,l.signal?.kind,l.signal?.text,l.signal?.url,l.owner_name,l.score,l.stage,l.notes,l.phone,l.country,l.industry,l.size,rules.readiness(l)[1]])
  ])},'Export CSV');
  put(m,head('Leads','Ranked by fit. Open a lead to preview copy or hand off a deal.',
    h('button',{class:'btn',onclick:e=>run(e.target,async()=>{await api('POST','/api/leads/rescore',{});await load();},'Fit scores refreshed')},'Rescore all'),
    exportButton,h('button',{class:'btn',onclick:importDialog},'Import CSV'),h('button',{class:'btn pri',onclick:()=>addLeadDialog(()=>route())},'+ Add lead')));
  const team=await api('GET','/api/team');
  const f=filters(m,qs,{
    ...(S.user.workspace?{ready:choice(qs,'ready','Outreach readiness',[['','Outreach checks'],['ready','Ready to review'],['verify','Check address'],['signal','Missing signal'],['details','Missing details'],['blocked','Opted out'],['active','Already in pipeline']])}:{}),
    stage:choice(qs,'stage','Lead stage',[['','All stages'],...STAGES.map(s=>[s,stageName(s)])]),
    status:choice(qs,'status','Email status',[['','All emails'],['verified','Verified'],['check','Needs verification'],['missing','No email'],['risky','Risky'],['invalid','Invalid']]),
    signal:choice(qs,'signal','Signal type',[['','All signals'],...rules.signalTypes.map(k=>[k,stageName(k)]),['none','No signal']]),
    owner:choice(qs,'owner','Lead owner',ownerOptions(team.map(u=>({owner_id:u.id,owner_name:u.name||u.email})))),
    tier:choice(qs,'tier','Fit tier',[['','All tiers'],['A','Tier A'],['B','Tier B'],['C','Tier C']])
  },opts=>{
    active=rows.filter(l=>(!opts.stage || opts.stage===l.stage) && (!opts.tier || opts.tier===l.tier) &&
      (!opts.signal || (l.signal?.kind||'none')===opts.signal) &&
      (owned(l,opts.owner) || (opts.owner==='mine' && l.owner_id==null)) &&
      (!opts.status || (opts.status==='check' ? (!l.email || l.email_status!=='verified') : opts.status===(l.email?l.email_status:'missing'))) &&
      (!opts.ready || rules.readiness(l)[0]===opts.ready) &&
      includesText(opts.q,l.company,l.contact_name,l.email,l.domain,l.title,l.signal?.text,l.notes,l.phone,l.industry,l.country));
    exportButton.disabled=!active.length;
    const signature=JSON.stringify(opts);
    if(signature!==last){page=0;last=signature;selected.clear();}
    const pages=Math.max(1,Math.ceil(active.length/50));
    page=Math.min(page,pages-1);
    const visible=active.slice(page*50,page*50+50);
    const next=(label,diff)=>h('button',{class:'btn sm',disabled:page+diff<0||page+diff>=pages,
      onclick:()=>{page+=diff;f.render();}},label);
    fill(info,h('span',{class:'grow'},active.length+' of '+rows.length+' leads'+
      (!S.user.workspace&&rows.length>=1000?' · Top 1,000 by fit':'')),
      pages>1 && [next('Previous',-1),'Page '+(page+1)+' of '+pages,next('Next',1)]);
    if(!active.length) return fill(out,h('div',{class:'card empty'},h('b',null,'No matching leads'),'Clear filters, import a CSV or add a lead.'));
    const toggle=(id,yes)=>{if(yes) selected.add(id);else selected.delete(id);};
    const all=h('input',{type:'checkbox','aria-label':'Select page',checked:visible.every(l=>selected.has(l.id)),onchange:e=>{
      if(e.target.checked && new Set([...selected,...visible.map(l=>l.id)]).size>100) toast('Select up to 100 leads at a time.',true);
      else visible.forEach(l=>toggle(l.id,e.target.checked));
      f.render();
    }});
    all.indeterminate=!all.checked && visible.some(l=>selected.has(l.id));
    const check=l=>h('input',{type:'checkbox','aria-label':'Select '+(l.company||l.email||l.domain),checked:selected.has(l.id),
      onchange:e=>{
        if(e.target.checked && selected.size>=100) toast('Select up to 100 leads at a time.',true);
        else toggle(l.id,e.target.checked);
        f.render();
      }});
    const multi=!!S.user.workspace;
    fill(out,multi && selected.size>0 && bulkBar(selected,team,async()=>{selected.clear();await load();},f.render),
      table([...(multi?[all]:[]),'Fit','Company','Contact','Email','Latest signal','Owner','Stage'],visible.map(l=>[
      ...(multi?[check(l)]:[]),scoreEl(l),h('button',{class:'text-btn',onclick:()=>leadDrawer(l.id,load)},l.company||l.domain||l.email),
      [l.contact_name||'—',h('div',{class:'muted small'},l.title)],multi?[l.email||'—',h('div',null,readinessPill(l))]:
        l.email?[l.email,' ',pill(l.email_status,l.email_status)]:'—',
      l.signal?h('div',{class:'lead-signal'},pill(l.signal.kind),' ',l.signal.text):'—',l.owner_name||'Unassigned',pill(l.stage)
    ])));
  });
  savedViews(m,f.values,'leads');
  put(m,info,out);await load();
}
function modal(title, content, wide) {
  const bg = h('div', { class: 'drawer-bg', onclick: () => close() });
  const box = h('div', { class: 'drawer', style: wide ? 'width:min(760px,100vw)' : '' }, h('div', { class: 'row', style: 'margin-bottom:14px' }, h('h1', { class: 'grow' }, title), h('button', { class: 'btn sm', onclick: () => close() }, 'Close')), content);
  const close = () => { bg.remove(); box.remove(); };
  const layer=document.querySelectorAll('.drawer').length*2;
  bg.style.zIndex=20+layer; box.style.zIndex=21+layer;
  box.setAttribute('role','dialog');box.setAttribute('aria-label',title);
  document.body.append(bg, box); return close;
}

function addLeadDialog(done) {
  const f = {}; const inp = (k, l, ph) => (f[k] = h('input', { placeholder: ph || '' }), field(l, f[k]));
  const close = modal('Add lead', h('div', null, h('div', { class: 'two' }, inp('company', 'Company'), inp('domain', 'Website', 'acme.com')), h('div', { class: 'two' }, inp('contact_name', 'Contact'), inp('title', 'Title')),
    h('div', { class: 'two' }, inp('email', 'Work email'), field('Email status', (f.email_status = h('select', null, ['unknown', 'verified', 'risky', 'invalid'].map((x) => h('option', { value: x }, x)))))),
    S.user.workspace && h('details',{class:'section'},h('summary',null,'More contact and company details'),
      h('div',{class:'two section'},inp('phone','Phone'),inp('country','Country'),inp('industry','Industry'),inp('size','Employees'))),
    inp('linkedin', 'LinkedIn URL'),field('Signal type', f.signal_kind=selectValue(rules.signalTypes.map(k=>[k,stageName(k)]),'manual')), inp('signal', 'Buying signal (what happened, in plain words)', 'Raised a seed round last week'),
    h('p', { class: 'muted small' }, S.user.workspace?'Only mark an address verified after you or your provider have checked it.':'Only mark an email verified if a verifier like Apollo or a manual check confirmed it. Verified emails are the only ones SignalForge will send to by default.'),
    h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const b = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value])); if(b.email && !rules.validEmail(b.email)) throw Error('Check the email address.'); const r = await api('POST', '/api/leads', b); close(); done(); return r; }, (r) => `Added. Fit score ${r.score}`) }, 'Add lead')));
}

function importDialog() {
  if(S.user.workspace) return run(null,clayDialog);
  const ta = h('textarea', { placeholder: 'Company,Name,Email,Title,Email Status,Signal Type,Signal\nAcme,Ann Lee,ann@acme.com,CEO,verified,funding,Raised a seed round', style: 'min-height:200px;font-family:ui-monospace,monospace;font-size:12.5px' });
  const file = h('input', { type: 'file', accept: '.csv,text/csv', onchange: async (e) => { ta.value = await e.target.files[0].text(); } });
  const close = modal('Import CSV', h('div', null, h('p', { class: 'muted' }, 'Recognised columns: company, domain or website, name, title, email, email status, linkedin, country, industry, size, signal type, signal, signal url. Duplicates are merged by email, never overwritten.'),
    field('Choose a file', file), field('…or paste CSV', ta),
    h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const r = await api('POST', '/api/leads/import', { csv: ta.value }); if (r.errors?.length && !r.created && !r.updated) throw new Error(r.errors[0]); close(); route(); return r; }, (r) => `${r.created} added, ${r.updated} updated${r.skipped ? `, ${r.skipped} skipped` : ''}`) }, 'Import')));
}

async function leadDrawer(id, done) {
  const body = h('div'); const close = modal('Lead', body, true);
  async function render() {
    const [l,team]=await Promise.all([api('GET',`/api/leads/${id}`),api('GET','/api/team')]); const f={};
    const tasks=S.user.workspace?(await api('GET','/api/tasks')).filter(t=>t.lead_id===l.id && !t.completed_at):[];
    const reloadTasks=async()=>{await render(); await done();};
    const owner=selectValue([['','Unassigned'], ...team.map(u=>[u.id,u.name||u.email])],l.owner_id);
    owner.disabled=S.user.role!=='admin';
    const inp = (k, lab) => (f[k] = h('input', { value: l[k] ?? '' }), field(lab, f[k]));
    const hasSeq = S.seqs.length && S.status.mailboxes.length;
    const sig = h('input', { placeholder: 'What happened? e.g. Hiring a GTM engineer' }); const kind = h('select', { style: 'max-width:130px' }, ['manual', 'hiring', 'funding', 'launch', 'news'].map((k) => h('option', { value: k }, k)));
    const seqSel = h('select', null, S.seqs.map((s) => h('option', { value: s.id }, s.name))); const mbSel = h('select', null, S.status.mailboxes.filter((x) => x.status === 'active').map((x) => h('option', { value: x.id }, `${x.email} (${x.provider})`)));
    fill(body,
      h('div', { class: 'row' }, h('h2', { class: 'grow', style: 'margin:0' }, l.company || l.domain), scoreEl(l), pill(l.stage)),
      h('div', { class: 'card', style: 'margin:14px 0' }, h('div', { class: 'small' }, l.score_reasons.map((r) => h('div', null, r))), l.fit_reason ? h('div', { class: 'muted small', style: 'margin-top:6px' }, l.fit_reason) : null),
      h('div', { class: 'row', style: 'margin-bottom:6px' },
        h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => { await api('POST', `/api/leads/${id}/score`, { ai: true }); render(); done(); }, 'Rescored') }, demo || S.user.workspace?'Rescore':'Rescore (AI if set up)'),
        !demo && !S.user.workspace && h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => { const r = await api('POST', `/api/leads/${id}/hiring`); render(); done(); return r; }, (r) => (r.openRoles ? `${r.openRoles} open roles, ${r.added} new hiring signals` : 'No public job board found for this company')) }, 'Check hiring'),
        !demo && !S.user.workspace && h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => { const r = await api('POST', `/api/leads/${id}/enrich`); render(); done(); return r; }, (r) => (r.matched ? `Found ${r.email || 'profile'} (${r.email_status})` : 'No match found')) }, 'Find email (Apollo)'),
        !demo && !S.user.workspace && h('button', { class: 'btn sm', onclick: (e) => run(e.target, async () => api('POST', `/api/leads/${id}/mx`), (r) => (r.ok ? `Domain can receive mail (${r.reason})` : `Problem: ${r.reason}`)) }, 'Check domain')),
      h('div', { class: 'row' }, h('button', { class: 'btn pri', type: 'button', onclick: (e) => run(e.currentTarget, async () => { await dealForm({ lead: l }); close(); }) }, 'Create / hand off deal'),
        S.user.workspace && taskButton({lead_id:l.id,linked_name:l.company||l.email,owner_id:l.owner_id},reloadTasks)),
      tasks.map(t=>taskLine(t,reloadTasks,false)),
      copyPreview(l),
      h('h3', null, 'Details'),field('Lead owner',owner),
      h('div', { class: 'two' }, inp('company', 'Company'), inp('domain', 'Website')), h('div', { class: 'two' }, inp('contact_name', 'Contact'), inp('title', 'Title')),
      h('div', { class: 'two' }, inp('email', 'Email'), field('Email status', (f.email_status = h('select', null, ['unknown', 'verified', 'risky', 'invalid'].map((x) => h('option', { value: x, selected: x === l.email_status }, x)))))),
      h('div', { class: 'two' }, inp('linkedin', 'LinkedIn'), field('Stage', (f.stage = h('select', null, STAGES.map((x) => h('option', { value: x, selected: x === l.stage }, x)))))),
      S.user.workspace && h('div',{class:'two'},inp('phone','Phone'),inp('country','Country'),inp('industry','Industry'),inp('size','Employees')),
      field('Notes', (f.notes = h('textarea', { style: 'min-height:70px', value: l.notes ?? '' }))),
      h('div', { class: 'row' }, h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const b = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value])); if(S.user.role==='admin' && String(l.owner_id??'')!==owner.value) b.owner_id=Number(owner.value)||null;
        if(b.email && !rules.validEmail(b.email)) throw Error('Check the email address.');
        if(b.email.trim().toLowerCase()!==(l.email||'').toLowerCase() && b.email_status==='verified') {
          b.email_status='unknown'; toast('Email changed. Verify the new address before sending.');
        }
        if (b.stage === l.stage) delete b.stage; await api('PATCH', `/api/leads/${id}`, b); render(); done(); }, 'Saved') }, 'Save'),
        h('button', { class: 'btn bad', onclick: async () => { if (confirm('Delete this lead, its linked tasks and its history?')) { await run(null, () => api('DELETE', `/api/leads/${id}`)); close(); done(); } } }, 'Delete')),
      h('h3', null, 'Buying signals'),
      l.signals.length ? l.signals.map(signalLine) : h('div', { class: 'muted' }, 'None yet. A lead with no signal scores low and cannot fill a signal-based email.'),
      h('div', { class: 'row', style: 'margin-top:8px' }, kind, h('div', { class: 'grow' }, sig), h('button', { class: 'btn', onclick: (e) => run(e.target, async () => { await api('POST', `/api/leads/${id}/signals`, { kind: kind.value, text: sig.value }); render(); done(); }, 'Signal added') }, 'Add')),
      h('h3', null, 'Sequence'),
      l.enrollments.map((e) => h('div', { class: 'row small' }, pill(e.status, e.status === 'active' ? 'ok' : ''), `${e.sequence_name}, step ${Math.min(e.step + 1, 99)}`)),
      hasSeq ? h('div', { class: 'row', style: 'margin-top:8px' }, h('div', { class: 'grow' }, seqSel), h('div', { class: 'grow' }, mbSel), h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { const r = await api('POST', '/api/enroll', { leadIds: [id], sequenceId: Number(seqSel.value), mailboxId: Number(mbSel.value) }); render(); done(); if (r.errors.length) throw new Error(r.errors[0]); return r; }, 'Enrolled. First step is in your Queue') }, 'Enroll'))
        : h('div', { class: 'notice', style: 'margin-top:8px' }, demo?'Draft and preview emails here. Sending is disabled in the demo.':S.user.workspace?'Preview sequence drafts here. Email sending requires the outbound installation.':'Connect a mailbox in Settings to enroll leads.'),
      h('h3', null, 'Conversation'),
      l.messages.length ? h('div', { class: 'tl' }, l.messages.map((x) => h('div', null, h('b', null, x.direction === 'out' ? 'Sent: ' : 'Reply: '), x.subject, x.snippet ? h('div', { class: 'muted small' }, x.snippet.slice(0, 160)) : null, h('div', { class: 'muted small' }, ago(x.at))))) : h('div', { class: 'muted' }, 'No emails yet.'),
      h('h3', null, 'Timeline'), feed(l.activity.map((a) => ({ ...a }))));
  }
  await render().catch((e) => body.append(h('div', { class: 'notice err' }, e.message)));
}

// ---------------- accounts + deals ----------------

const DEAL_STAGES = ['qualified', 'discovery', 'proposal', 'won', 'lost'];
const stageName = (stage) => stage ? stage[0].toUpperCase() + stage.slice(1) : 'Unknown';
const dealLink = (d) => `#/deals?id=${encodeURIComponent(d.id)}`;
const accountLink = (id) => `#/accounts?id=${encodeURIComponent(id)}`;
const dateValue = (v) => typeof v === 'number' && Number.isFinite(v)
  ? new Date(v).toISOString().slice(0, 10) : String(v || '').slice(0, 10);
const money = (d) => {
  if (d.amount == null || d.amount === '') return null;
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: d.currency || 'USD' }).format(d.amount); }
  catch { return `${d.currency || ''} ${d.amount}`.trim(); }
};
function safeWebUrl(value) {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) ? u.href : null; }
  catch { return null; }
}
function signalLine(s) {
  const url = safeWebUrl(s.url);
  return h('div', { class: 'crm-signal' }, pill(s.kind || 'signal'), ' ',
    url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, s.text) : s.text,
    s.detected_at && h('div', { class: 'muted small' }, ago(s.detected_at)));
}
function selectValue(options, selected) {
  const el = h('select', null, options.map(([v, label]) => h('option', { value: v }, label)));
  el.value = String(selected ?? '');
  return el;
}
function dealCard(d) {
  return h('article', { class: 'crm-deal' },
    h('a', { class: 'crm-link', href: dealLink(d) }, d.title),
    h('div', { class: 'small muted' }, d.account_name || 'Account'),
    h('div', { class: 'small' }, [d.owner_name || 'Unassigned', money(d)].filter(Boolean).join(' · ')),
    d.next_step && h('div', { class: 'crm-next small' }, d.next_step, d.next_step_due && ` · Due ${dateValue(d.next_step_due)}`));
}
async function deals(m, qs) {
  const id = qs.get('id');
  if (id) {
    const d = await api('GET', `/api/deals/${encodeURIComponent(id)}`);
    const tasks=S.user.workspace?(await api('GET','/api/tasks')).filter(t=>t.deal_id===d.id && !t.completed_at):[];
    const section = h('div', { class: 'crm-detail grid' });
    put(m, head(d.title, 'Deal details and handoff history', h('a', { class: 'btn', href: '#/deals' }, 'Back to deals')), section);
    put(section, h('div', { class: 'card' }, h('div', { class: 'row' }, pill(stageName(d.stage), d.stage === 'won' ? 'ok' : d.stage === 'lost' ? 'err' : ''),
      d.account_id ? h('a', { class: 'crm-link', href: accountLink(d.account_id) }, d.account_name || 'View account') : d.account_name),
    h('p', { class: 'small muted' }, [d.owner_name || 'Unassigned', money(d), dateValue(d.expected_close_date) && `Expected close ${dateValue(d.expected_close_date)}`].filter(Boolean).join(' · ')),
    h('div',{class:'row'},rules.alerts(d).map(flag)),h('h3', null, 'Next step'), h('p', null, d.next_step || 'No next step yet'),
    d.next_step_due && h('p', { class: 'small muted' }, `Due ${dateValue(d.next_step_due)}`),
    d.can_edit !== false && h('button', { class: 'btn pri', onclick: (e) => run(e.currentTarget, () => dealForm({ deal: d })) }, 'Update deal'),
    S.user.workspace && h('div',{class:'section'},taskButton({deal_id:d.id,linked_name:d.title,owner_id:d.owner_id,title:d.next_step,due:d.next_step_due}),tasks.map(t=>taskLine(t,route,false)))),
    h('div', { class: 'card' }, h('h2', null, 'Handoff context'),
      d.source_lead && h('p', null, [d.source_lead.contact_name, d.source_lead.email].filter(Boolean).join(' · ')),
      d.source_signal ? signalLine(d.source_signal) : h('p', { class: 'muted' }, 'No original signal recorded.'),
      ...(d.messages || []).map((x) => h('div', { class: 'crm-signal' }, h('b', null, `${x.direction === 'in' ? 'Reply' : 'Sent'}: ${x.subject || '(No subject)'}`), h('div', { class: 'small' }, x.snippet), h('div', { class: 'muted small' }, ago(x.at))))),
    h('div', { class: 'card' }, h('h2', null, 'Activity'), d.can_edit && noteForm(d), d.activity?.length ? feed(d.activity) : h('p', { class: 'muted' }, 'No updates yet.')));
    return;
  }
  await dealWorkspace(m,qs);
}
async function dealForm({ lead, deal }) {
  const team = await api('GET', '/api/team');
  const defaults = deal || {};
  const form = h('form', { class: 'crm-form' });
  const owner = selectValue(team.map((u) => [String(u.id), u.name && u.email ? `${u.name} (${u.email})` : u.name || u.email || `User ${u.id}`]), defaults.owner_id ?? lead?.owner_id ?? S.user.id);
  owner.required = true;
  const stage = selectValue(DEAL_STAGES.map((s) => [s, stageName(s)]), defaults.stage || 'qualified');
  const title = h('input', { required: true, maxlength: 160, value: defaults.title || (lead && (lead.company || lead.domain || lead.contact_name)) || '' });
  const amount = h('input', { type: 'number', min: 0, step: '0.01', value: defaults.amount ?? '' });
  const currency = h('input', { required: true, pattern: '[A-Za-z]{3}', maxlength: 3, value: defaults.currency || 'USD', placeholder: 'USD' });
  const closeDate = h('input', { type: 'date', value: dateValue(defaults.expected_close_date) });
  const next = h('textarea', { rows: 3, maxlength: 500, value: defaults.next_step || '', placeholder: 'e.g. Confirm the discovery call' });
  const due = h('input', { type: 'date', value: dateValue(defaults.next_step_due) });
  const setNextRequired = () => { next.required = !['won', 'lost'].includes(stage.value); };
  setNextRequired();
  stage.addEventListener('change', setNextRequired);
  const label = (caption, el) => h('label', { class: 'crm-field' }, caption, el);
  const submit = h('button', { class: 'btn pri', type: 'submit' }, deal ? 'Save deal' : 'Create deal');
  put(form, h('p', { class: 'muted' }, deal ? 'Update the owner, next step, or stage.' : 'Assign an owner and capture the next step. Any active sequence for this lead stops at handoff. The original lead and buying signal stay linked.'),
    label('Deal title', title), h('div', { class: 'two' }, label('Owner', owner), deal && label('Stage', stage)),
    h('div', { class: 'two' }, label('Value', amount), label('Currency (3-letter code)', currency)), label('Expected close', closeDate),
    label('Next step', next), label('Next step due', due), submit);
  const close = modal(deal ? 'Update deal' : 'Create / hand off deal', form, true);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    run(submit, async () => {
      const nextDeal = {
        title: title.value.trim(), owner_id: Number(owner.value), amount: amount.value === '' ? null : Number(amount.value),
        currency: currency.value.trim().toUpperCase(), expected_close_date: closeDate.value || null,
        next_step: next.value.trim(), next_step_due: due.value || null
      };
      if (!nextDeal.title) throw new Error('Enter a deal title.');
      if (deal) {
        nextDeal.stage = stage.value;
        await api('PATCH', `/api/deals/${encodeURIComponent(deal.id)}`, nextDeal);
      } else {
        await api('POST', '/api/deals', { ...nextDeal, lead_id: lead.id });
      }
      close();
      if (!deal || (S.user.role !== 'admin' && String(nextDeal.owner_id) !== String(S.user.id))) location.hash = '#/deals';
      else route();
    }, deal ? 'Deal updated' : 'Deal created and assigned');
  });
  title.focus();
}

async function accounts(m, qs) {
  const id = qs.get('id');
  if (id) {
    const a = await api('GET', `/api/accounts/${encodeURIComponent(id)}`);
    const contacts = a.contacts || [], signals = a.signals || [], opportunities = a.deals || [];
    put(m, head(a.name || a.domain || 'Account', a.domain || 'Company profile', h('a', { class: 'btn', href: '#/accounts' }, 'Back to accounts')),
      h('div', { class: 'crm-detail grid' },
        h('div', { class: 'card' }, h('h2', null, 'Contacts'),
          contacts.length ? contacts.map((c) => h('div', { class: 'crm-signal' },
            c.lead_id ? h('button', { type: 'button', class: 'btn sm', onclick: () => leadDrawer(c.lead_id, () => route()) }, c.name || c.email || 'View lead') : h('b', null, c.name || c.email || 'Unnamed contact'),
            h('div', { class: 'small muted' }, [c.title, c.email && c.email !== c.name && c.email].filter(Boolean).join(' · ')))) : h('p', { class: 'muted' }, 'No contacts yet.')),
        h('div', { class: 'card' }, h('h2', null, 'Buying signals'), signals.length ? signals.map(signalLine) : h('p', { class: 'muted' }, 'No signals yet.')),
        h('div', { class: 'card' }, h('h2', null, 'Deals'), opportunities.length ? opportunities.map((d) => dealCard({ ...d, account_name: a.name || a.domain })) : h('p', { class: 'muted' }, 'No deals yet.')),
        h('div', { class: 'card' }, h('h2', null, 'Recent activity'), a.activity?.length ? feed(a.activity) : h('p', { class: 'muted' }, 'No activity yet.'))));
    return;
  }
  const query = h('input', { type: 'search', placeholder: 'Search by company or domain', 'aria-label': 'Search accounts' });
  const result = h('div', { 'aria-live': 'polite' });
  put(m, head('Accounts', 'See a company’s contacts, buying signals, and deals in one place.', query), result);
  let request = 0, timer;
  const load = async () => {
    const current = ++request;
    try {
      const rows=S.user.workspace?(await overview()).accounts.filter(a=>includesText(query.value,a.name,a.domain)):
        await api('GET', `/api/accounts?q=${encodeURIComponent(query.value.trim())}`);
      if (current !== request) return;
      if (!rows.length) return fill(result, h('div', { class: 'card empty' }, h('b', null, 'No accounts found'), 'Accounts appear when you add or import leads.'));
      fill(result, h('div', { class: 'card tbl' }, h('table', null,
        h('thead', null, h('tr', null, ['Account', 'Domain', 'Contacts', 'Deals'].map((label) => h('th', { scope: 'col' }, label)))),
        h('tbody', null, rows.map((a) => h('tr', null,
          h('td', null, h('a', { class: 'crm-link', href: accountLink(a.id) }, a.name || a.domain || 'Unnamed account')),
          h('td', null, a.domain || 'Not set'), h('td', null, a.contact_count ?? 0), h('td', null, a.deal_count ?? 0)))))));
    } catch (e) {
      if (current === request) fill(result, h('p', { class: 'notice err' }, e.message));
    }
  };
  query.addEventListener('input', () => { ++request; clearTimeout(timer); timer = setTimeout(load, 200); });
  await load();
}

// ---------------- discover ----------------
async function discover(m) {
  const q = h('input', { placeholder: 'e.g. voice AI collections hiring', style: 'min-width:300px' });
  const src = h('select', { style: 'max-width:200px' }, h('option', { value: 'hn' }, 'Hacker News hiring posts (free)'), S.status.intelligence.exa_discovery ? h('option', { value: 'exa' }, 'Web search (Exa)') : null);
  const out = h('div'); let items = [];
  const go = async (b) => run(b, async () => {
    items = await api('GET', `/api/discover?source=${src.value}&q=${encodeURIComponent(q.value)}`);
    const boxes = items.map(() => h('input', { type: 'checkbox', checked: true, style: 'width:auto' }));
    out.replaceChildren(items.length ? h('div', null, h('div', { class: 'card tbl' }, h('table', null, h('tbody', null, items.map((it, i) => h('tr', null, h('td', { style: 'width:34px' }, boxes[i]),
      h('td', null, h('b', null, it.company || it.domain), h('div', { class: 'small' }, it.text), h('a', { class: 'small', href: it.url, target: '_blank', rel: 'noopener noreferrer' }, 'source'), h('span', { class: 'muted small' }, ` · ${it.kind} · ${ago(it.at)}`))))))),
      h('div', { class: 'row end', style: 'margin-top:12px' }, h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => api('POST', '/api/discover/import', { items: items.filter((_, i) => boxes[i].checked) }), (r) => `Imported ${r.imported} leads with their signal`) }, 'Import selected as leads'))) : h('div', { class: 'card empty' }, h('b', null, 'No results'), 'Try fewer words.'));
  });
  put(m, head('Discover', 'Find companies showing a buying signal, then import them as leads.'),
    h('div', { class: 'row', style: 'margin-bottom:12px' }, q, src, h('button', { class: 'btn pri', onclick: (e) => go(e.target) }, 'Search')),
    h('div', { class: 'muted small', style: 'margin-bottom:12px' }, 'Imported leads carry the post as their signal. Add the contact and a verified email before sending. Open roles can also be checked per lead from its detail panel.'), out);
  q.addEventListener('keydown', (e) => e.key === 'Enter' && go());
}

// ---------------- queue ----------------
async function queue(m) {
  const items = await api('GET', '/api/queue');
  put(m, head('Queue', 'Steps due now. Nothing is sent until you press Send, unless auto-send is on in Settings.'));
  if (!items.length) return put(m, h('div', { class: 'card empty' }, h('b', null, 'Nothing due'), 'Enroll leads in a sequence from the Leads tab and their first step will appear here.'));
  const card = (it) => {
    const el = h('div', { class: 'card', style: 'margin-bottom:14px' },
      h('div', { class: 'row' }, h('b', { class: 'grow' }, `${it.lead.company || ''}${it.lead.name ? `, ${it.lead.name}` : ''}`), pill(`${it.sequence}: step ${it.step}/${it.of}`), it.channel === 'email' ? pill(`${it.words} words`, it.words > 80 ? 'warn' : 'ok') : pill(it.channel)),
      h('div', { class: 'muted small', style: 'margin:4px 0 10px' }, it.channel === 'email' ? `From ${it.mailbox || '(no mailbox)'}  to ${it.lead.email || '(no email)'}` : it.note),
      it.channel === 'email' ? h('div', null, h('div', { class: 'small' }, h('b', null, 'Subject: '), it.subject), h('div', { class: 'mail', style: 'margin-top:6px' }, it.text)) : h('div', { class: 'mail' }, it.text),
      it.ready ? null : h('div', { class: 'notice', style: 'margin-top:10px' }, `Blocked: ${it.blocker}`),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('button', { class: 'btn pri', disabled: !it.ready, onclick: (e) => run(e.target, async () => { const r = await api('POST', `/api/queue/${it.enrollmentId}/send`, { step: it.step }); el.remove(); return r; }, (r) => (r.sent ? `Sent to ${r.to}` : 'Marked done')) }, it.channel === 'email' ? 'Send now' : 'Mark done'),
        h('button', { class: 'btn', onclick: (e) => run(e.target, async () => { await api('POST', `/api/queue/${it.enrollmentId}/skip`); el.remove(); }, 'Skipped') }, 'Skip step'),
        h('button', { class: 'btn bad', onclick: (e) => run(e.target, async () => { await api('POST', `/api/queue/${it.enrollmentId}/stop`); el.remove(); }, 'Sequence stopped') }, 'Stop sequence'),
        h('button', { class: 'btn sm', onclick: () => leadDrawer(it.lead.id, () => {}) }, 'Open lead')));
    return el;
  };
  put(m, items.map(card));
}

// ---------------- sequences ----------------
async function sequences(m) {
  S.seqs = await api('GET', '/api/sequences');
  put(m, head('Sequences', 'Variables: {{first_name|there}} {{company}} {{title}} {{signal}} {{sender_name}}. A variable with no value and no fallback blocks the send.',
    S.user.workspace && h('button',{class:'btn',onclick:promptBuilder},'Build Clay prompt'),
    S.user.workspace && h('button',{class:'btn',onclick:()=>seqEditor({name:'Signal follow-up',steps:[
      {day:0,channel:'email',subject:'Prospecting at {{company}}',body:'Hi {{first_name}},\n\n{{signal}}\n\nHow are you finding the right people to reach out to at {{company}}?\n\nI build workflows that check contact data before it reaches your CRM. Happy to share an example.\n\n{{sender_name}}'},
      {day:3,channel:'email',subject:'',body:'Hi {{first_name}}, would a sample enrichment workflow for {{company}} be useful?\n\n{{sender_name}}'}
    ]})},'Use GTM template'),
    h('button', { class: 'btn pri', onclick: () => seqEditor({ name: 'New sequence', steps: [{ day: 0, channel: 'email', subject: '', body: '' }] }) }, 'New sequence')),
    S.user.workspace && h('p',{class:'muted'},'Save a sequence here. Open a lead and expand Review outreach for the personalized draft and copy checks. Email sending is off.'),
    S.seqs.map((s) => h('div', { class: 'card', style: 'margin-bottom:12px' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, s.name), pill(`${s.steps.length} steps`), pill(`${s.active} active`, s.active ? 'ok' : ''), h('button', { class: 'btn sm', onclick: () => seqEditor(s) }, 'Edit')),
      h('div', { class: 'muted small', style: 'margin-top:6px' }, s.steps.map((x) => `Day ${x.day} ${x.channel}`).join('  ·  ')))));
}
function seqEditor(seq) {
  const name = h('input', { value: seq.name }); const wrap = h('div'); const steps = JSON.parse(JSON.stringify(seq.steps));
  const draw = () => wrap.replaceChildren(...steps.map((s, i) => {
    const wc = h('span', { class: 'muted small' });
    const body = h('textarea', { value: s.body, oninput: (e) => { s.body = e.target.value; wc.textContent = `${e.target.value.trim().split(/\s+/).filter(Boolean).length} words`; } }); body.dispatchEvent(new Event('input'));
    return h('div', { class: 'step' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, `Step ${i + 1}`), wc, h('button', { class: 'btn sm bad', onclick: () => { steps.splice(i, 1); draw(); } }, 'Remove')),
      h('div', { class: 'two', style: 'margin-top:8px' }, field('Send on day', h('input', { type: 'number', min: 0, value: s.day, oninput: (e) => (s.day = Number(e.target.value)) })),
        field('Channel', h('select', { onchange: (e) => { s.channel = e.target.value; draw(); } }, ['email', 'linkedin', 'call'].map((c) => h('option', { value: c, selected: c === s.channel }, c === 'email' ? demo || S.user.workspace?'email (preview)':'email (sent for you)' : `${c} (manual task)`))))),
      s.channel === 'email' && i === 0 ? field('Subject', h('input', { value: s.subject, oninput: (e) => (s.subject = e.target.value) })) : null,
      s.channel !== 'email' ? field('Note to yourself', h('input', { value: s.note || '', oninput: (e) => (s.note = e.target.value) })) : null,
      field(s.channel === 'email' ? 'Body (plain text, aim for under 80 words)' : 'Task text', body));
  }));
  draw();
  const close = modal(seq.id ? 'Edit sequence' : 'New sequence', h('div', null, field('Name', name), wrap,
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { steps.push({ day: (steps.at(-1)?.day || 0) + 3, channel: 'email', subject: '', body: '' }); draw(); } }, 'Add step'),
      h('span', { class: 'grow' }), seq.id ? h('button', { class: 'btn bad', onclick: async () => { if (confirm('Delete this sequence?')) { await run(null, () => api('DELETE', `/api/sequences/${seq.id}`), 'Deleted'); close(); route(); } } }, 'Delete') : null,
      h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { await api(seq.id ? 'PUT' : 'POST', seq.id ? `/api/sequences/${seq.id}` : '/api/sequences', { name: name.value, steps }); close(); route(); }, 'Saved') }, 'Save'))), true);
}

// ---------------- activity ----------------
async function activity(m) {
  const a = await api('GET', '/api/activity');
  put(m, head('Activity', 'Everything that happened, newest first.'), h('div', { class: 'card' }, a.length ? feed(a) : h('div', { class: 'muted' }, 'Nothing yet.')));
}

// ---------------- settings ----------------
async function settings(m, qs) {
  const [mbs, cfg, keys, st] = S.user.workspace ? [[],await api('GET','/api/settings'),[],S.status] : await Promise.all([api('GET', '/api/mailboxes'), api('GET', '/api/settings'), api('GET', '/api/keys'), api('GET', '/api/status')]);
  S.status = st; const admin = S.user.role === 'admin';
  if (qs.get('connected')) toast(`Connected ${qs.get('connected')}`); if (qs.get('error')) toast(qs.get('error'), true);
  put(m, head('Settings'));

  if (S.user.workspace) {
    const {storage}=await overview();
    const pct=Math.ceil(storage.used/storage.limit*100);
    put(m,h('section',{class:'card section'},h('h2',null,'Workspace storage'),
      h('progress',{max:storage.limit,value:storage.used,'aria-label':'Storage used'}),
      h('p',{class:pct>=85?'notice warn':'muted small'},Math.ceil(storage.used/1000)+' KB of '+storage.limit/1000+' KB used ('+pct+'%).'),
      admin && h('button',{class:'btn',onclick:e=>run(e.currentTarget,async()=>{
        const records=await api('GET','/api/workspaces/export');
        const href=URL.createObjectURL(new Blob([JSON.stringify(records,null,2)],{type:'application/json'}));
        h('a',{href,download:'signalforge-'+rules.localDate()+'.json'}).click();
        setTimeout(()=>URL.revokeObjectURL(href),5000);
      })},'Export workspace JSON'),
      admin && h('p',{class:'muted small'},'Contains team members and CRM records. Keep your download private.')));
    const old=h('input',{type:'password',autocomplete:'current-password',required:true});
    const next=h('input',{type:'password',autocomplete:'new-password',minlength:8,maxlength:256,required:true});
    const save=h('button',{type:'submit',class:'btn'},'Change password');
    put(m,h('div',{class:'card section'},h('h2',null,'Your workspace'),
      h('p',{class:'muted'},S.user.email+' · Private CRM · Data saved on the server'),
      h('p',{class:'small muted'},'Sequence drafts stay in this workspace. Sending and external enrichment require the separately configured outbound installation.'),
      h('details',null,h('summary',null,'Password'),
        h('form',{onsubmit:e=>{e.preventDefault();run(save,async()=>{
          await api('POST','/api/workspaces/password',{current:old.value,password:next.value});
          old.value=next.value='';
        },'Password updated. Other sessions signed out.');}},
          field('Current password',old),field('New password',next),save))));
  }
  const p = st.providers;
  if (!S.user.workspace)
  put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Mailboxes'),
    mbs.length ? h('div', { class: 'tbl', style: 'margin-bottom:12px' }, h('table', null, h('thead', null, h('tr', null, ['Mailbox', 'Status', 'Sent today', 'Daily limit', 'Last sync', ''].map((x) => h('th', null, x)))),
      h('tbody', null, mbs.map((b) => h('tr', null, h('td', null, h('b', null, b.email), h('div', { class: 'muted small' }, b.provider)),
        h('td', null, pill(b.status, b.status === 'active' ? 'ok' : 'err'), b.last_error ? h('div', { class: 'small', style: 'color:var(--bad)' }, b.last_error) : null), h('td', null, b.sent_today),
        h('td', { style: 'width:90px' }, h('input', { type: 'number', min: 1, max: 500, value: b.daily_limit, onchange: (e) => run(null, () => api('PATCH', `/api/mailboxes/${b.id}`, { daily_limit: Number(e.target.value) }), 'Limit saved') })),
        h('td', null, ago(b.last_sync)), h('td', null, h('div', { class: 'row' },
          h('button', { class: 'btn sm', onclick: (e) => run(e.target, () => api('POST', `/api/mailboxes/${b.id}/sync`), (r) => `Synced: ${r.replies} new replies, ${r.bounced} bounces`) }, 'Sync'),
          h('button', { class: 'btn sm', onclick: (e) => run(e.target, () => api('POST', `/api/mailboxes/${b.id}/test`), (r) => `Test email sent to ${r.sentTo}`) }, 'Send test'),
          h('button', { class: 'btn sm bad', onclick: async () => { if (confirm(`Disconnect ${b.email}? Active sequences from it will stop.`)) { await run(null, () => api('DELETE', `/api/mailboxes/${b.id}`), 'Disconnected'); route(); } } }, 'Remove'))))))))
      : h('p', { class: 'muted' }, 'No mailbox connected yet. Replies are detected from the mailbox you send from, so connect the one you actually use.'),
    h('div', { class: 'row' },
      h('a', { class: 'btn', href: p.gmail ? '/auth/google/start' : null, onclick: p.gmail ? null : () => toast('Gmail is not configured on this server. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (see README).', true), style: 'text-decoration:none' }, 'Connect Gmail'),
      h('a', { class: 'btn', href: p.outlook ? '/auth/outlook/start' : null, onclick: p.outlook ? null : () => toast('Outlook is not configured on this server. Add MS_CLIENT_ID and MS_CLIENT_SECRET (see README).', true), style: 'text-decoration:none' }, 'Connect Outlook / Microsoft 365'),
      h('button', { class: 'btn', onclick: smtpDialog }, 'Connect other email (SMTP + IMAP)')),
    h('p', { class: 'muted small' }, `Gmail: ${p.gmail ? 'ready' : 'not configured'}  ·  Outlook: ${p.outlook ? 'ready' : 'not configured'}  ·  SMTP/IMAP: always available (Zoho, Fastmail, Yahoo, your own domain, Outlook with an app password).`)));

  if (admin) {
    if (!S.user.workspace) {
    const s = cfg.sending; const f = {};
    const tzs = ['Asia/Kolkata', 'UTC', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Singapore', 'Australia/Sydney'];
    if (!tzs.includes(s.tz)) tzs.unshift(s.tz);
    put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Sending rules'),
      h('div', { class: 'row', style: 'margin-bottom:10px' }, (f.autoSend = h('input', { type: 'checkbox', checked: s.autoSend, style: 'width:auto' })), h('b', null, 'Auto-send due emails'), h('span', { class: 'muted' }, 'Off means you approve each email in the Queue. Recommended until you trust your templates.')),
      h('div', { class: 'row', style: 'margin-bottom:12px' }, (f.allowUnverified = h('input', { type: 'checkbox', checked: s.allowUnverified, style: 'width:auto' })), h('b', null, 'Allow unverified emails'), h('span', { class: 'muted' }, 'Off by default. Unverified addresses cause bounces that hurt your domain.')),
      h('div', { class: 'two' }, field('Time zone', (f.tz = h('select', null, tzs.map((z) => h('option', { value: z, selected: z === s.tz }, z))))), field('Min seconds between sends per mailbox', (f.minGapSec = h('input', { type: 'number', min: 0, value: s.minGapSec })))),
      h('div', { class: 'two' }, field('Send from hour', (f.startHour = h('input', { type: 'number', min: 0, max: 23, value: s.startHour }))), field('Until hour', (f.endHour = h('input', { type: 'number', min: 1, max: 24, value: s.endHour })))),
      field('Days (0 = Sunday)', (f.days = h('input', { value: s.days.join(','), placeholder: '1,2,3,4,5' }))),
      field('Opt-out line added to every email (leave empty for none)', (f.optOutLine = h('input', { value: s.optOutLine }))),
      h('button', { class: 'btn pri', onclick: (e) => run(e.target, () => api('PUT', '/api/settings/sending', { autoSend: f.autoSend.checked, allowUnverified: f.allowUnverified.checked, tz: f.tz.value, minGapSec: Number(f.minGapSec.value), startHour: Number(f.startHour.value), endHour: Number(f.endHour.value), days: f.days.value.split(',').map((x) => Number(x.trim())).filter((x) => x >= 0 && x <= 6), optOutLine: f.optOutLine.value }), 'Saved') }, 'Save sending rules')));

    }
    const i = cfg.icp; const g = {}; const list = (v) => v.join(', '); const parse = (v) => v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Ideal customer profile (drives fit score)'),
      field('Industry keywords', (g.keywords = h('input', { value: list(i.keywords) }))), field('Decision-maker titles', (g.titles = h('input', { value: list(i.titles) }))),
      field('Target countries (empty means any)', (g.countries = h('input', { value: list(i.countries) }))),
      h('div', { class: 'two' }, field('Min company size', (g.minSize = h('input', { type: 'number', value: i.minSize }))), field('Max company size', (g.maxSize = h('input', { type: 'number', value: i.maxSize })))),
      field('Role keywords for job-board hiring signals', (g.roleKeywords = h('input', { value: list(i.roleKeywords || ['gtm', 'growth', 'sales', 'revenue', 'outbound', 'sdr', 'bdr']) }))),
      h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => { await api('PUT', '/api/settings/icp', { keywords: parse(g.keywords.value), titles: parse(g.titles.value), countries: parse(g.countries.value), minSize: Number(g.minSize.value), maxSize: Number(g.maxSize.value), roleKeywords: parse(g.roleKeywords.value) }); await api('POST', '/api/leads/rescore', {}); }, 'Saved and rescored all leads') }, 'Save ICP')));

    if (!S.user.workspace) {
    const e = cfg.enrich; const sd = cfg.sender; let en; let sn;
    put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'Sender and credits'),
      h('div', { class: 'two' }, field('Sender name used in {{sender_name}}', (sn = h('input', { value: sd.name, placeholder: S.user.name || 'Your name' }))), field(`Max Apollo enrichments per day (${st.intelligence.apollo_enrichment ? 'Apollo connected' : 'APOLLO_API_KEY not set'})`, (en = h('input', { type: 'number', min: 0, value: e.maxPerDay })))),
      h('button', { class: 'btn pri', onclick: (b) => run(b.target, async () => { await api('PUT', '/api/settings/sender', { name: sn.value }); await api('PUT', '/api/settings/enrich', { maxPerDay: Number(en.value) }); }, 'Saved') }, 'Save'),
      h('p', { class: 'muted small' }, `AI fit check: ${st.intelligence.ai_fit ? 'on' : 'off (set ANTHROPIC_API_KEY)'}  ·  Web discovery: ${st.intelligence.exa_discovery ? 'on' : 'off (set EXA_API_KEY)'}  ·  Hacker News discovery and job-board signals: always on.`)));
  }

  }
  if (!S.user.workspace) {
  const keyOut = h('div');
  put(m, h('div', { class: 'card', style: 'margin-bottom:14px' }, h('h2', null, 'API keys and MCP'),
    h('p', { class: 'muted' }, 'Let Claude, Cursor or Codex drive SignalForge over MCP. The server speaks Streamable HTTP at /mcp with a Bearer key.'),
    keys.map((k) => h('div', { class: 'row small', style: 'margin-bottom:4px' }, h('code', null, `${k.label} #${k.id}`), h('span', { class: 'muted' }, ago(k.created_at)), h('button', { class: 'btn sm bad', onclick: async () => { await run(null, () => api('DELETE', `/api/keys/${k.id}`), 'Revoked'); route(); } }, 'Revoke'))),
    h('button', { class: 'btn', onclick: (b) => run(b.target, async () => { const r = await api('POST', '/api/keys', { label: 'mcp' }); keyOut.replaceChildren(h('div', { class: 'notice ok' }, 'Copy this key now, it is shown once.'), h('pre', { class: 'code' }, r.key), h('div', { class: 'muted small' }, 'Claude Code:'), h('pre', { class: 'code' }, `claude mcp add --transport http signalforge ${location.origin}/mcp --header "Authorization: Bearer ${r.key}"`)); }) }, 'Create API key'), keyOut));

  }
  if (admin) {
    const users = await api('GET', '/api/users'); const u = {};
    put(m, h('div', { class: 'card' }, h('h2', null, 'Team'), users.map((x) => h('div', { class: 'row small', style: 'margin-bottom:4px' }, h('b', null, x.name || x.email), x.email, pill(x.role))),
      h('h3', null, 'Add teammate'), h('div', { class: 'two' }, field('Email', (u.email = h('input', { type: 'email' }))), field('Name', (u.name = h('input')))),
      h('div', { class: 'two' }, field('Temporary password (8+ chars)', (u.password = h('input', { type: 'password', autocomplete:'new-password' }))), field('Role', (u.role = h('select', null, h('option', { value: 'rep' }, 'rep (own leads and mailboxes)'), h('option', { value: 'admin' }, 'admin'))))),
      h('button', { class: 'btn', onclick: (b) => run(b.target, async () => { await api('POST', '/api/users', Object.fromEntries(Object.entries(u).map(([k, v]) => [k, v.value]))); route(); }, 'Teammate added') }, 'Add teammate')));
  }
}

function smtpDialog() {
  const f = {}; const i = (k, l, v, t) => field(l, (f[k] = h('input', { value: v || '', type: t || 'text' })));
  const close = modal('Connect SMTP + IMAP', h('div', null, h('p', { class: 'muted' }, 'Works with any provider. For Gmail or Outlook accounts that have 2FA, use an app password, or use the one-click Connect buttons instead.'),
    i('email', 'Email address'), h('h3', null, 'Sending (SMTP)'), h('div', { class: 'two' }, i('shost', 'Host', 'smtp.example.com'), i('sport', 'Port (587 or 465)', '587')),
    h('div', { class: 'row', style: 'margin-bottom:10px' }, (f.ssecure = h('input', { type: 'checkbox', style: 'width:auto' })), 'SSL from the start (port 465). Leave off for 587 with STARTTLS.'),
    h('h3', null, 'Reading replies (IMAP)'), h('div', { class: 'two' }, i('ihost', 'Host', 'imap.example.com'), i('iport', 'Port', '993')),
    i('user', 'Username (blank = email address)'), i('pass', 'Password or app password', '', 'password'),
    h('button', { class: 'btn pri', onclick: (e) => run(e.target, async () => {
      const user = f.user.value || f.email.value;
      await api('POST', '/api/mailboxes/smtp', { email: f.email.value, smtp: { host: f.shost.value, port: Number(f.sport.value), secure: f.ssecure.checked, user, pass: f.pass.value }, imap: { host: f.ihost.value, port: Number(f.iport.value), secure: true, user, pass: f.pass.value } });
      close(); route();
    }, 'Connected and verified') }, 'Verify and connect')));
}

boot();
