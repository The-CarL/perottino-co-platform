'use strict';

let workforce, lastComplete, staleTimer;
const integrationLabels={
  writer:'Project writes',reviewer:'Independent GitHub approval',deploy:'Fargate and WebSocket deployment',
  mail:'External email',login:'Customer sign-in',
};
function hiringBlocked() {
  if(!workforce)return '';
  if(!workforce.enabled)return 'Hiring unavailable while the company is disabled.';
  if(workforce.suspended)return 'Hiring unavailable while the company is suspended.';
  return workforce.remaining===0?'All seats are occupied. Paused employees still count.':'';
}
function markStale() {
  const stamp=byId('workforce-time');
  if(stamp) {
    stamp.textContent='Stale snapshot · Refresh to verify company state';
    stamp.className='health-warning';
  }
}
function showWorkforce(info) {
  workforce=info;
  clearTimeout(staleTimer);
  const target=byId('workforce');
  if(!target)return;
  target.hidden=!info;
  if(!info)return;
  const {suspended,available,observedAt,enabled,paused,occupied,employeeLimit}=info;
  const missing=roster.filter(p=>p.desiredState!=='fired'&&p.health?.unavailable?.length);
  const affected=[...new Set(missing.flatMap(p=>p.health.unavailable))];
  const draining=roster.filter(p=>p.health?.compute==='stop_pending').length;
  const state=!enabled?'Company disabled':suspended?'Company suspended':'Company running';
  if(!missing.length)lastComplete=observedAt;
  target.className='workforce'+(suspended || missing.length || !enabled?' on-hold':'');
  const pending=draining>0 || roster.some(p=>p.health?.unavailable?.includes('Shutdown'));
  const action=btn(suspended?'Resume company':'Pause company',()=>companyControl(info),
    {disabled:!enabled || (suspended && pending)});
  const stamp=el('small',{id:'workforce-time'},'Checked '+date(observedAt));
  const copy=el('div',{},
    el('strong',{},state+' · '+available+' able to work'),
    el('small',{},occupied+' of '+employeeLimit+' seats occupied · '+paused+' individually paused · '+(info.local?'Local simulator':label(info.runtime)+' runtime')),
    suspended?el('span',{},pending?'Waiting for confirmed shutdown. Refresh before resuming.':
      'Employee work is on hold. Queued instructions wait for company resume.'):null,
    missing.length?el('span',{class:'health-warning'},'Incomplete health checks for '+missing.length+
      ' · '+affected.join(', ')+' · Last complete check '+(lastComplete?date(lastComplete):'unknown')+' · ',link('activity','Review activity')):null);
  const retained=target.contains(document.activeElement);
  target.replaceChildren(copy,el('div',{class:'control-wrap'},action,stamp));
  if(retained)action.focus();
  staleTimer=setTimeout(markStale,45000);
}
function companyControl(info) {
  const suspended=!info.suspended;
  const title=suspended?'Pause company':'Resume company';
  form(title,[
    sectionNote(suspended?'Stop employee compute across the company. Individual pause choices are preserved. Other infrastructure can still incur charges.':
      'Start eligible employees, including any queued assignments. This may incur compute and model costs. Individually paused employees stay paused.'),
    sectionNote(info.occupied+' occupied seats · '+info.paused+' individually paused.'),
  ],title,async()=>{
    try {
      const result=await change('operations.control',{suspended,expectedVersion:info.version});
      await render();
      if(result.pending)notify('Company suspended. Shutdown is still being confirmed.');
    }catch(error){
      await render();
      notify('Verify the current company state before retrying. '+error.message);
    }
  });
}

function age(at) {
  const minutes=Math.floor((Date.now()-Date.parse(at))/60000);
  if(!Number.isFinite(minutes))return 'Age unknown';
  if(minutes<1)return 'Just now';
  return minutes<60?minutes+'m ago':minutes<1440?Math.floor(minutes/60)+'h ago':Math.floor(minutes/1440)+'d ago';
}

function ownerOverview(token) {
  const queue=el('div',{class:'ops-body'},sectionNote('Checking owner decisions…'));
  const readiness=el('div',{class:'ops-body'},sectionNote('Checking capabilities…'));
  const wrapper=el('div',{class:'ops-grid'},panel('Owner decisions',queue),panel('Assessment readiness',readiness));
  let checking=false,lastCheck;
  async function refresh() {
    if(checking || Date.now()-lastCheck<60000 || queue.contains(document.activeElement))return;
    checking=true;
    try {await loadDecisions(queue,token);}
    catch {queue.replaceChildren(sectionNote('Owner decisions unavailable. Refresh to retry.'));}
    finally {checking=false;lastCheck=Date.now();}
  }
  void refresh();
  void api('operations.readiness').then(data=>{
    if(token===revision)readiness.replaceChildren(readinessView(data));
  }).catch(()=>readiness.replaceChildren(sectionNote('Readiness unavailable. Refresh to retry.')));
  return {wrapper,refresh};
}

async function loadDecisions(target,token) {
  const items=[];
  const add=(name,owner,at,detail,open)=>items.push({name,owner,at,detail,open});
  const sources=[
    ['Payments',async()=>{
      for(const r of await collect('payment.list','requests'))if(r.status==='requested')
        add('Payment request',r.employeeId,r.createdAt,'Expense awaits a decision',()=>paymentDialog(r.id));
    }],
    ['Promotions',async()=>{
      for(const p of await collect('promotion.list','proposals'))if(p.status==='pending')
        add('Promotion',p.employeeId,p.createdAt,'Hiring authority awaits approval',()=>proposalDialog(p));
    }],
    ['Reorganizations',async()=>{
      let after;
      do {
        const batch=await api('reorg.list',{limit:20,after});
        for(const p of batch.proposals)if(p.status==='pending'&&p.approverId==='owner')
          add('Reorganization',p.proposerId,p.createdAt,'Reporting changes await review',()=>{location.hash=reorgRoute(p.id);});
        after=batch.next;
      }while(after&&token===revision);
    }],
    ['Project reviews',async()=>{
      for(const p of await collect('project.list','projects')){
        if(token!==revision)return;
        if(!p.latestSha)continue;
        const {review,mergeRefusedAt,current}=await api('project.review.status',{projectId:p.id,commitSha:p.latestSha,taskId:p.latestTaskId??undefined,storedOnly:true});
        if(current&&(review?.publicationStatus==='refused'||mergeRefusedAt||review?.reason==='reviewer_unconfigured'))
          add('Project review · '+p.name,p.ownerId,mergeRefusedAt||review?.at,mergeRefusedAt?'GitHub refused the merge':'Check GitHub publication',()=>projectDialog(p.id));
      }
    }],
  ];
  const result=await Promise.allSettled(sources.map(([,load])=>load()));
  if(token!==revision || target.contains(document.activeElement))return;
  const missed=sources.filter((_,i)=>result[i].status==='rejected').map(([name])=>name);
  items.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  target.replaceChildren(el('strong',{},missed.length&&!items.length?'Decision count incomplete':
    (missed.length?'At least ':'')+items.length+' awaiting action'),
    sectionNote('Checked '+date(Date.now())+' · Oldest first'));
  if(missed.length)target.append(el('p',{class:'health-warning'},'Incomplete · '+missed.join(', ')+' unavailable'));
  if(items.length)target.append(resourceList(items,i=>rowChoice(i.name,summaryName(i.owner)+' · '+age(i.at)+' · '+i.detail,i.open)));
  target.append(el('div',{class:'actions'},
    el('a',{href:routeTo('mail',{view:'exceptions'})},'Outbound exceptions'),link('browsers','Browser holds')));
}

function readinessView(data) {
  const unresolved=data.rows.filter(r=>r.result!=='tested');
  const missing=data.models.filter(m=>!m.priced);
  const view=el('details',{},el('summary',{},unresolved.length+' of '+data.rows.length+' checks outstanding'),
    sectionNote('Owner checks for this release. A configured connection still needs a successful test.'),
    ...data.rows.map(r=>el('div',{class:'check-line'},el('div',{},el('strong',{},integrationLabels[r.key]),
      el('small',{},!r.canVerify?'Unavailable · Setup required':
        (r.configured?'Configured · ':'')+label(r.result)+(r.at&&!r.previousRelease?' · '+date(r.at):'')),
      r.slot&&r.result!=='tested'?el('small',{},'Reviewer slot only. Enrollment needs verification.'):null,
      r.previousRelease?el('small',{},'Last checked for a previous release · '+date(r.at)):null,
      r.lastPassedAt&&r.result!=='tested'?el('small',{},'Last passed '+date(r.lastPassedAt)):null),
      btn('Record check',()=>recordCheck(data,r),{disabled:!r.canVerify||data.release==='unknown'}))));
  return el('div',{},view,sectionNote('Release '+data.release.slice(0,12)+' · Owner verification'),
    data.rows.some(r=>r.key==='reviewer'&&r.result!=='tested')?
      sectionNote(data.rows.find(r=>r.key==='reviewer').result==='unavailable'?'Independent GitHub approval unavailable. The owner must confirm reviewer enrollment before publishing reviews.':'Independent GitHub approval is unverified. Confirm reviewer enrollment and a successful review before relying on it.'):null,
    missing.length?el('p',{class:'health-warning'},'Missing rates · '+missing.map(m=>m.id).join(', ')):null,
    el('a',{href:routeTo('settings',{tab:'costs'})},'Spend and coverage'));
}
function recordCheck(data,row) {
  const outcome=optionSelect('result',[['untested','Untested'],['unavailable','Unavailable'],['tested','Test passed']],row.result);
  form(integrationLabels[row.key],[sectionNote('Record your observed result for release '+data.release.slice(0,12)+'. This records a manual check and does not run a test.'),
    field('Owner verification',outcome)],'Save check',saveAndClose(()=>change('operations.verify',{
      key:row.key,release:data.release,result:outcome.value,expectedVersion:row.version})));
}

async function exceptionPage(token) {
  actions.append(link('mail','Mailboxes'));
  const guidance={failed:'Check the failure before retrying.',bounced:'Verify the address before further contact.',
    complained:'Stop contact and review the complaint.',uncertain:'Verify delivery with the provider. Do not resend.'};
  const items=await collect('operations.exceptions','messages');
  if(token!==revision)return;
  items.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  content.replaceChildren(panel('Outbound exceptions',el('div',{class:'ops-body'},
    sectionNote('Current delivery status · Newest first · No automatic resends from this view.'),
    resourceList(items,m=>rowChoice(label(m.status)+' · '+summaryName(m.sender),
      age(m.createdAt)+' · '+m.attempts+' attempts · Last attempt '+(m.lastAttemptAt?date(m.lastAttemptAt):'unknown')+
      ' · '+guidance[m.status]+' · '+m.id.slice(0,8),()=>mailThread(m.threadId)),'No outstanding outbound exceptions.'))));
}

function capacityPanel() {
  const people=activeEmployees();
  const headcount=people.length;
  const summary=workforce?workforce.occupied+' of '+workforce.employeeLimit+' seats occupied · '+
    workforce.paused+' paused · '+workforce.remaining+' seats available':headcount+' occupied · Deployment limit unknown';
  return panel('Hiring capacity',el('div',{class:'ops-body'},el('strong',{},summary),
    hiringBlocked()?sectionNote(hiringBlocked()):null,
    sectionNote('Paused employees occupy seats. Each running employee adds dedicated compute plus usage charges.'),
    el('a',{href:routeTo('settings',{tab:'costs'})},'Check spend before hiring')));
}
function grantCapacity(employeeId,grant,policy) {
  const reports=activeEmployees().filter(p=>p.managerId===employeeId).length;
  const room=Math.max(0,Math.min(grant.maxDirectReports,policy.maxDirectReports)-reports);
  const scope=workforce?.remaining;
  const block=!grant.active?'Grant revoked':person(employeeId)?.desiredState!=='active'?'Employee paused':
    hiringBlocked() || (room===0?'Direct report limit reached':'');
  const bound=scope==null?'Company limit unknown':room===scope?'Both limits':room<scope?'Direct report limit':'Company seats';
  return [['Direct reports',reports],['Remaining hires',block?'0 · '+block:scope==null?'Unknown':Math.min(room,scope)+' · '+bound]];
}

async function rolloutOverview(employees,output,button) {
  const groups=new Map();
  button.disabled=true;
  output.replaceChildren(sectionNote('Checking employee acknowledgments…'));
  try {
    for(let i=0;i<employees.length;i+=6) {
      if(!output.isConnected)return;
      const batch=employees.slice(i,i+6);
      const results=await Promise.allSettled(batch.map(p=>api('settings.summary',{employeeId:p.id})));
      results.forEach((result,j)=>{
        const employee=batch[j],s=result.value?.summary;
        const state=employee.desiredState==='paused'?'Paused':workforce?.suspended||employee.health?.compute==='suspended'?'Suspended':
          !s?'Unavailable':employee.health?.compute==='overdue'?'Stale':!s.appliedVersion?'Awaiting first pulse':
          s.appliedVersion===s.desiredVersion?'Applied':'Update pending';
        if(!groups.has(state))groups.set(state,[]);
        const detail=['Paused','Suspended'].includes(state)?(!s?' · Status unavailable':!s.appliedVersion?' · Awaiting first pulse':
          s.appliedVersion===s.desiredVersion?' · Last applied revision matches':' · Update pending'):'';
        groups.get(state).push(employee.name+detail);
      });
    }
    output.replaceChildren(sectionNote('Configuration acknowledgments · '+date(Date.now())),
      facts([...groups].map(([key,names])=>[key+' ('+names.length+')',names.join(', ')])));
  } finally {button.disabled=false;}
}

function previewChanges(rows,settings) {
  const routeName={mail:'Email',message:'Chat',pulse:'Scheduled'};
  const description=r=>r.modelId+' · '+r.reasoningEffort+(r.fallback ? r.reasoningEffort==='default' ? ' (unsupported effort, using provider default)' : ' (extra high falls back to high)' : '');
  const changed=rows.filter(r=>r.changed.length);
  return [el('strong',{},changed.length+' of '+rows.length+' employees with changed settings'),
    sectionNote('Resolved routes for each activity and source. An employee override can mask a change.'),
    ...rows.map(row=>{
      const unchanged=Object.keys(settings).filter(k=>!row.changed.includes(k));
      const routes=row.routes.filter(r=>r.different).length;
      return el('details',{},el('summary',{},nameOf(row.employeeId)+' · '+routes+' routes changed'),
        row.changed.length?sectionNote('Changed · '+row.changed.map(settingTitle).join(', ')):null,
        unchanged.length?sectionNote('Inherited or unchanged · '+unchanged.map(settingTitle).join(', ')):null,
        facts(row.routes.map(r=>[routeName[r.source]+' · '+label(r.activity||'base'),
          (r.different?description(r.previous)+' → ':'')+description(r.next)])));
    })];
}
