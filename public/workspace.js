'use strict';
// Shared views for the signed-in workspace and the isolated demo.
function demoEntry(open) {
  const email=h('input',{type:'email',id:'demo-email',placeholder:'tejas@example.com',required:true,autocomplete:'off'});
  const pass=h('input',{type:'password',id:'demo-password',minlength:8,placeholder:'8+ sample characters',required:true,autocomplete:'off'});
  const form=h('form',{class:'card',autocomplete:'off',onsubmit:e=>{
    e.preventDefault(); form.reset(); run(null,open);
  }},field('Sample email',email),field('Sample password',pass),h('button',{type:'submit',class:'btn pri start'},'Open demo'));
  fill($('#app'),h('div',{class:'login welcome'},h('div',{class:'brand'},h('i',null,svgLogo()),'SignalForge'),
    h('h1',null,'Try the team CRM'),
    h('p',{class:'sub'},'Use made-up details. The form discards both fields and creates no account. Sample changes stay in this tab.'),
    form,h('button',{class:'btn start',onclick:()=>run(null,open)},'Skip signup and explore')));
}
function navIcon(key) {
  const paths={
    work:'M3 13h5l2 3h4l2-3h5M3 13l4-9h10l4 9v6H3z',
    dashboard:'M4 20V9h3v11zm7 0V4h3v16zm7 0v-7h3v7z',
    leads:'M3 20v-2a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 4q5 3 0 6m1 4q4 1 3 6',
    accounts:'M4 21V4h11v17M15 10h5v11H2M8 8h3m-3 4h3m-3 4h3',
    deals:'M3 4h18v16H3zM9 4v16m6-16v16M5 8h2m4 0h2m4 0h2',
    discover:'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M8 16l2-6 6-2-2 6z',
    queue:'M3 5h18v14H3zM3 6l9 7 9-7',
    sequences:'M3 4h5v5H3zM16 15h5v5h-5zM8 7h5v10h3',
    routing:'M4 4h5v5H4zM15 3h6v6h-6zM15 15h6v6h-6zM9 6h6m-3 0v12h3',
    activity:'M2 12h5l3-8 4 16 3-8h5',
    settings:'M3 7h5m4 0h9M3 17h10m4 0h4M8 5h4v4H8zm5 10h4v4h-4z'
  };
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
  const path=document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',paths[key]);svg.append(path);return svg;
}
const linkButton=(label,href,cls='')=>h('a',{class:'btn '+cls,href},label);
function selectBox(label,opts,val) {
  const select=selectValue(opts,val);
  select.setAttribute('aria-label',label);
  return select;
}
function downloadCsv(name, rows) {
  const url=URL.createObjectURL(new Blob(['\ufeff'+rules.csv(rows)],{type:'text/csv;charset=utf-8'}));
  h('a',{href:url,download:name+'.csv'}).click();
  setTimeout(()=>URL.revokeObjectURL(url),1500);
}
function valueOfDeals(rows) {
  return rules.totals(rows).map(d=>new Intl.NumberFormat('en-US',{style:'currency',currency:d.currency,minimumFractionDigits:0,maximumFractionDigits:2}).format(d.amount)).join(' + ') || '—';
}
const flag = label => pill(label,['Overdue','Past close'].includes(label)?'err':label==='Due today'||label==='Stale'?'warn':'');
const metric=(name,value,hint,href)=>h(href?'a':'div',{class:'metric',href},h('span',null,name),h('strong',null,value),h('div',{class:'small muted'},hint));
function pipelineStats(rows) {
  const open=rows.filter(rules.isOpen), won=rows.filter(d=>d.stage==='won'), closed=rows.length-open.length;
  const today=rules.localDate(), month=today.slice(0,7);
  const closing=open.filter(d=>d.expected_close_date>=today && d.expected_close_date.startsWith(month));
  return h('div',{class:'metrics'},metric('Open pipeline',valueOfDeals(open),open.length+' open deals'),
    metric('Closing this month',valueOfDeals(closing),closing.length+' expected closes'),
    metric('Won value',valueOfDeals(won),won.length+' wins'),
    metric('Win rate',closed?Math.round(won.length/closed*100)+'%':'—',closed+' closed deals'));
}
function table(headers,body) {
  return h('div',{class:'card tbl'},h('table',null,
    h('thead',null,h('tr',null,headers.map(x=>h('th',{scope:'col'},x)))),
    h('tbody',null,body.map(cells=>h('tr',null,cells.map(c=>h('td',null,c)))))));
}
function signalReport(rows) {
  const groups=new Map();
  for (const d of rows) {
    const name=d.source_signal?.kind || 'No signal';
    if (!groups.has(name)) groups.set(name,[]);
    groups.get(name).push(d);
  }
  return h('div',{class:'section'},h('h2',null,'Outcomes by buying signal'),
    rows.length ? table(['Signal','Qualified','Open','Won','Lost','Won value'],[...groups].map(([name,list])=>{
      const won=list.filter(d=>d.stage==='won');
      return [pill(stageName(name)),list.length,list.filter(rules.isOpen).length,won.length,list.filter(d=>d.stage==='lost').length,valueOfDeals(won)];
    })) : h('p',{class:'muted'},'Create a deal to track its original signal.'));
}

async function myWork(m) {
  const [rows,leads,stats]=await Promise.all([api('GET','/api/deals'),api('GET','/api/leads?limit=1000'),api('GET','/api/stats')]);
  const badge=$('#qbadge');
  if(badge){badge.textContent=stats.queueDue;badge.hidden=!stats.queueDue;}
  const mine=rows.filter(d=>d.owner_id===S.user.id && rules.isOpen(d));
  const due=mine.filter(d=>d.next_step_due && d.next_step_due<=rules.localDate()).sort((a,b)=>a.next_step_due.localeCompare(b.next_step_due));
  const review=mine.filter(d=>!due.includes(d) && rules.alerts(d).length);
  const assigned=leads.filter(l=>l.owner_id===S.user.id || l.owner_id==null);
  const replies=assigned.filter(l=>l.stage==='replied');
  const top=assigned.filter(l=>l.stage==='new' && l.signal).slice(0,6);
  const intro=new Intl.DateTimeFormat('en-US',{weekday:'long',month:'long',day:'numeric'}).format(new Date());
  const refresh=()=>route();
  const leadItem=l=>h('button',{class:'lead-item',onclick:()=>leadDrawer(l.id,refresh)},
    h('span',{class:'avatar'},(l.company||l.domain||'?')[0].toUpperCase()),
    h('span',{class:'grow'},h('b',null,l.company||l.domain||l.email),h('span',{class:'small muted block'},l.signal?.text || l.contact_name)),
    scoreEl(l));
  const group=(title,items,empty)=>h('section',{class:'card stack'},h('h2',null,title),items.length?items:h('p',{class:'muted'},empty));
  const step=d=>h('div',{class:'work-item'},h('div',{class:'grow'},
    h('div',{class:'row'},h('a',{class:'crm-link',href:dealLink(d)},d.title),rules.alerts(d).map(flag)),
    h('div',{class:'work-step'},d.next_step),
    h('div',{class:'small muted'},[stageName(d.stage),money(d),d.next_step_due && 'Due '+d.next_step_due].filter(Boolean).join(' · '))),
    h('button',{class:'btn sm',onclick:e=>run(e.currentTarget,()=>dealForm({deal:d}))},'Update'));
  const unverified=assigned.filter(l=>l.stage==='new' && (!l.email || l.email_status!=='verified'));
  put(m,head('My work',intro+' · '+(S.user.name||S.user.email),
      linkButton('View pipeline','#/deals'),h('button',{class:'btn pri',onclick:()=>addLeadDialog(refresh)},'+ Add lead')),
    !leads.length && !rows.length && h('div',{class:'card section'},h('h2',null,'Add your first lead'),
      h('p',{class:'muted'},'Start with one company or import a CSV. Open a lead to assign it or create your first deal.'),
      h('div',{class:'row'},h('button',{class:'btn',onclick:importDialog},'Import CSV'),
       S.user.role==='admin' && !demo && linkButton('Add teammates','#/settings'),linkButton('Set up routing','#/routing'))),
    h('div',{class:'metrics'},
      metric('My open pipeline',valueOfDeals(mine),mine.length+' open deals','#/deals?owner=mine&view=open'),
      metric('Follow-ups',due.length,'Due today or overdue','#/deals?owner=mine&view=due'),
      metric('Replies',replies.length,'Leads in replied stage','#/leads?stage=replied&owner=mine'),
      metric('Check email',unverified.length,'New leads to verify','#/leads?status=check&owner=mine&stage=new')),
    h('div',{class:'work-grid'},
      h('div',null,group('Next actions',[...due,...review].map(step),'You’re caught up. Set a next step on each open deal.'),
        !demo && !S.user.workspace && h('div',{class:'row card section'},h('strong',{class:'grow'},stats.queueDue+' sequence steps due'),linkButton('Review queue','#/queue')),
        group('Replies to review',replies.slice(0,6).map(leadItem),'No replies to review.')),
      h('div',null,group('Top buying signals',top.map(leadItem),'Add a new lead with a buying signal.'),
        group('Team pipeline', ['qualified','discovery','proposal'].map(stage=>{
          const list=rows.filter(d=>d.stage===stage);
          const max=Math.max(1,rows.filter(rules.isOpen).length);
          return h('a',{class:'stage-line',href:'#/deals?stage='+stage},h('div',{class:'row'},h('span',{class:'grow'},stageName(stage)+' · '+list.length),h('b',null,valueOfDeals(list))),
            h('div',{class:'bar'},h('i',{style:'width:'+list.length*100/max+'%'})));
        }),''))),
    leads.length>=1000 && h('p',{class:'muted small'},'Lead metrics cover the 1,000 highest-scoring visible leads.'));
}

async function routingView(m) {
  const [team,cfg]=await Promise.all([api('GET','/api/team'),api('GET','/api/settings')]);
  const allowed=S.user.role==='admin';
  const controls={};
  const list=rules.signalTypes.map(kind=>{
    const control=selectBox('Owner for '+kind,[['','Keep creator'],...team.map(u=>[u.id,u.name||u.email])],cfg.routing?.[kind]??'');
    control.disabled=!allowed;
    controls[kind]=control;
    return [pill(stageName(kind)),control];
  });
  put(m,head('Lead routing','Assign new leads by buying signal. Existing records keep their owner.',linkButton('View leads','#/leads')),
    h('div',{class:'narrow'},table(['Signal type','Assign to'],list),
      h('p',{class:'muted'},'Applies to new leads with a signal from manual entry, CSV import or discovery. Leads without a signal stay with their creator.'),
      allowed ? h('button',{class:'btn pri',onclick:e=>run(e.currentTarget,async()=>{
        const values=Object.fromEntries(Object.entries(controls).map(([kind,el])=>[kind,Number(el.value)||null]));
        await api('PUT','/api/settings/routing',values);
      },'Routing saved')},'Save routing') : h('p',null,'An admin can change routing.'),
      h('h3',null,'Try a handoff'),h('p',null,'Open a lead, choose Create / hand off deal, then set the owner, value and next step. The original signal follows the deal.')));
}

function filters(m,qs,controls,draw) {
  const search = h('input',{type:'search',value:qs.get('q')||'',placeholder:'Search…','aria-label':'Search records'});
  const values = () => Object.fromEntries(Object.entries({q:search,...controls}).map(([k,el])=>[k,el.value]));
  const render=()=>{
    const chosen=values();
    const params=new URLSearchParams(Object.entries(chosen).filter(([,v])=>v));
    history.replaceState(null,'',location.hash.split('?')[0]+(params.size?'?'+params:''));
    draw(chosen);
  };
  search.addEventListener('input',render);
  for (const el of Object.values(controls)) el.addEventListener('change',render);
  const clear=h('button',{class:'btn',onclick:()=>{
    search.value='';for(const el of Object.values(controls)) el.selectedIndex=0;
    render();
  }},'Clear');
  put(m,h('div',{class:'row filters'},search,...Object.values(controls),clear));
  return {values,render};
}

function savedViews(m,values,area) {
  const key=demo?'sf.demo.views':(S.user.workspace?'sf.personal.views.':'sf.views.')+S.user.id;
  const box=h('div',{class:'row views'});
  function read(){
    try {return JSON.parse((demo?sessionStorage:localStorage).getItem(key)||'[]').filter(x=>x.area==='deals'||x.area==='leads');}
    catch{return [];}
  }
  const save=records=>{
    try{(demo?sessionStorage:localStorage).setItem(key,JSON.stringify(records));show();}
    catch{toast('View could not be saved on this device.',true);}
  };
  function show(){
    const records=read();
    fill(box,h('button',{class:'btn sm',onclick:()=>{
      const name=prompt('View name (saved on this device)')?.trim().slice(0,40);
      if(!name)return;
      const items=read().filter(x=>x.name!==name || x.area!==area);
      save([...items,{name,area,query:new URLSearchParams(values()).toString()}]);
    }},'+ Save view'),records.filter(v=>v.area===area).map(v=>h('span',{class:'saved'},
      h('a',{href:'#/'+area+'?'+v.query},v.name),
      h('button',{'aria-label':'Remove view '+v.name,onclick:()=>save(records.filter(x=>x!==v))},'×'))));
  }
  show();put(m,box);
}
function ownerOptions(rows) {
  const opts = new Map(rows.filter(r=>r.owner_id && r.owner_id!==S.user.id).map(r=>[r.owner_id,r.owner_name]));
  return [['','All owners'],['mine','My records'],...[...opts].map(([id,label])=>[id,label||'Rep '+id])];
}
const owned=(row,val)=>!val || (val==='mine'?row.owner_id===S.user.id:String(row.owner_id)===val);
const includesText=(query,...parts)=>parts.join(' ').toLowerCase().includes(query.trim().toLowerCase());
function choice(qs,key,label,list) {
  return selectBox(label,list,list.some(([k])=>String(k)===qs.get(key))?qs.get(key):list[0][0]);
}
async function dealWorkspace(m,qs) {
  const rows=await api('GET','/api/deals');
  const filtersByView={
    open:rules.isOpen,
    due:d=>rules.isOpen(d) && d.next_step_due && d.next_step_due<=rules.localDate(),
    risk:d=>rules.alerts(d).some(t=>t!=='Due today'),
    stale:d=>rules.alerts(d).includes('Stale'),
    missing:d=>rules.alerts(d).includes('Unscheduled'),
    month:d=>rules.isOpen(d) && d.expected_close_date>=rules.localDate() && d.expected_close_date.startsWith(rules.localDate().slice(0,7))
  };
  let active=[];
  const out=h('div');
  const exportButton=h('button',{class:'btn',onclick:()=>downloadCsv('deals',[
    ['Deal','Company','Stage','Owner','Amount','Currency','Expected close','Next step','Due','Signal type','Signal'],
    ...active.map(d=>[d.title,d.account_name,d.stage,d.owner_name,d.amount,d.currency,d.expected_close_date,d.next_step,d.next_step_due,d.source_signal?.kind,d.source_signal?.text])])},'Export CSV');
  put(m,head('Deals','Drag a card to change its stage or open a deal to edit it.',exportButton,linkButton('Create from lead','#/leads','pri')));
  const f=filters(m,qs,{
    owner:choice(qs,'owner','Filter deals by owner',ownerOptions(rows)),
    view:choice(qs,'view','Deal health',[['','All deals'],['open','Open deals'],['due','Due and overdue'],['risk','Needs attention'],['stale','Stale · 14+ days'],['missing','No due date'],['month','Closing this month']]),
    stage:choice(qs,'stage','Deal stage',[['','All stages'],...DEAL_STAGES.map(s=>[s,stageName(s)])]),
    layout:choice(qs,'layout','Layout',[['','Board'],['list','List']])
  },opts=>{
    active=rows.filter(d=>owned(d,opts.owner) && (!opts.stage || d.stage===opts.stage) &&
      (!opts.view || filtersByView[opts.view](d)) && includesText(opts.q,d.title,d.account_name,d.source_signal?.kind,d.next_step,d.owner_name));
    exportButton.disabled=!active.length;
    fill(out,pipelineStats(active));
    if (!active.length) return put(out,h('div',{class:'card empty'},h('b',null,'No deals in this view'),'Clear your filters or create a deal from a lead.'));
    const badges=d=>rules.alerts(d).map(flag);
    if (opts.layout==='list') return put(out,table(['Deal','Owner','Stage','Value','Close date','Next step','Health'],active.map(d=>[
      h('a',{class:'crm-link',href:dealLink(d)},d.title),d.owner_name,stageName(d.stage),money(d)||'—',d.expected_close_date||'—',
      [d.next_step,h('div',{class:'small muted'},d.next_step_due)],badges(d)
    ])));
    const board=h('div',{class:'crm-board'});
    let dragged=null;
    for(const stage of DEAL_STAGES){
      const group=active.filter(d=>d.stage===stage);
      const column=h('section',{class:'crm-column '+stage,'aria-label':stageName(stage)},
        h('div',{class:'row crm-column-title'},h('h2',{class:'grow'},stageName(stage)),pill(group.length)),
        h('div',{class:'small muted'},valueOfDeals(group)));
      for(const d of group) {
        const el=dealCard(d);
        put(el,h('div',{class:'row risk'},badges(d)));
        if(d.can_edit) {
          el.draggable=true;
          el.addEventListener('dragstart',e=>{dragged=d;e.dataTransfer.setData('text/plain',String(d.id));});
          el.addEventListener('dragend',()=>{dragged=null;});
        }
        put(column,el);
      }
      column.addEventListener('dragover',e=>{if(dragged){e.preventDefault();column.classList.add('target');}});
      column.addEventListener('dragleave',()=>column.classList.remove('target'));
      column.addEventListener('drop',async e=>{
        e.preventDefault();column.classList.remove('target');
        const d=dragged;dragged=null;
        if (!d || stage===d.stage) return;
        if (rules.isOpen({stage}) && !d.next_step) return run(null,()=>dealForm({deal:{...d,stage}}));
        if (!rules.isOpen({stage}) && !confirm('Mark '+d.title+' as '+stage+'?')) return;
        await run(null,()=>api('PATCH','/api/deals/'+d.id,{stage}),'Moved to '+stageName(stage));
        if (m.isConnected) route();
      });
      if(!group.length) put(column,h('p',{class:'muted small'},'No deals'));
      put(board,column);
    }
    put(out,board);
  });
  savedViews(m,f.values,'deals');
  put(m,out);f.render();
}
function copyPreview(l) {
  const status=l.suppressed || ['unsubscribed','lost','won','meeting','replied'].includes(l.stage) ? 'Outbound stopped' :
    !l.email || l.email_status!=='verified' ? 'Check email' : !l.signals.length?'Missing signal':'Verified email';
  const details=h('details',{class:'preview'},h('summary',null,'Preview sequence copy  ·  ',pill(status,status==='Verified email'?'ok':'warn')));
  const seq=selectBox('Preview sequence',S.seqs.map(s=>[s.id,s.name]),S.seqs[0]?.id);
  const sample=h('div');
  const draw=()=>{
    const steps=S.seqs.find(s=>s.id===Number(seq.value))?.steps||[];
    const ctx={company:l.company,first_name:l.first_name||l.contact_name?.split(' ')[0],last_name:l.contact_name?.split(' ').slice(1).join(' '),
      title:l.title,domain:l.domain,signal:l.signals[0]?.text?.replace(/^Hiring:\s*/i,'hiring for '),sender_name:S.senderName||S.user.name};
    fill(sample,steps.length?steps.map(step=>{
      const subject=rules.render(step.subject,ctx),body=rules.render(step.body,ctx);
      const missing=[...new Set([...subject.missing,...body.missing])];
      return h('div',{class:'step'},h('b',null,'Day '+step.day+' · '+stageName(step.channel)+' · '+rules.wordCount(body.text)+' words'),
        subject.text && h('p',null,subject.text),h('div',{class:'mail'},body.text),
        missing.length>0 && h('p',{class:'notice err'},'Missing fields: '+missing.join(', ')));
    }):'Create a sequence to preview your copy.');
  };
  seq.addEventListener('change',draw);draw();
  put(details,h('p',{class:'muted small'},S.user.workspace?'Draft only. You can edit your template under Sequences.':'Draft only. Final sender, opt-out text and delivery checks apply in the team queue.'),seq,sample);
  return details;
}

function noteForm(d) {
  const note=h('textarea',{'aria-label':'Deal note',maxlength:2000,required:true,placeholder:'Log a call, decision or objection…',style:'min-height:75px'});
  const button=h('button',{type:'submit',class:'btn sm'},'Add note');
  return h('form',{class:'section',onsubmit:e=>{
    e.preventDefault();
    run(button,async()=>{
      if(!note.value.trim()) throw Error('Enter a note.');
      await api('POST','/api/deals/'+d.id+'/notes',{text:note.value.trim()});
      route();
    },'Note added');
  }},note,button);
}
