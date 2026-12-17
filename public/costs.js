'use strict';

const costReportReasons = {
  access_denied: 'Ask your billing administrator to enable Cost Explorer and allow this application to read the account’s billing view.',
  billing_view_unavailable: 'The billing view is unavailable. Check its health in AWS Billing.',
  data_unavailable: 'AWS has not published cost data for this period. Try the report again later.',
  no_tagged_rows: 'AWS returned no matching tagged charges for this period. The total is unknown.',
  not_configured: 'Company cost reporting is not configured for this deployment.',
  page_limit: 'This period exceeded the report page limit. Choose a shorter date range.',
  provider_error: 'Cost Explorer could not complete this report. Try again later.',
};

function costReportContent(report) {
  const body=el('div',{class:'stack'},facts([
    ['Source',report.source],['From (UTC)',report.start],['Until (exclusive, UTC)',report.end],
    ['Queried at',report.asOf && date(report.asOf)],['Report status',label(report.status)],
    ['Cost allocation tag',report.tag.key],['Current tag status',label(report.tag.status)],
    ['Last tag update',report.tag.lastUpdated && date(report.tag.lastUpdated)],
    ['Tagged unblended cost',report.amount!==null ? report.amount+' USD' : 'Unavailable'],
  ]));
  if(report.scopeNote) body.append(el('p',{},report.scopeNote));
  if(report.reason) body.append(el('p',{},costReportReasons[report.reason] || 'Unable to complete this report.'));
  if(['inactive','unlisted'].includes(report.tag.status)) body.append(el('p',{},
    'Ask your payer account administrator to activate '+report.tag.key+' under Billing → Cost allocation tags. Activation and attribution can take more than a day.'));
  if(report.tag.status==='unknown') body.append(el('p',{},
    'Tag activation could not be verified. Check the cost allocation tag in the payer account.'));
  if(report.status==='estimated') body.append(el('p',{},'AWS marks part of this period as estimated. Amounts can change.'));
  if(report.coverage) body.append(facts([
    ['Days with matching charges',report.coverage.daysWithTaggedRows+' of '+report.coverage.daysRequested],
    ['First matching day',report.coverage.firstTaggedDay],['Last matching day',report.coverage.lastTaggedDay],
  ]));
  if(report.services.length) body.append(panel('Tagged costs by service',facts(report.services.map(s=>[s.service,s.amount+' USD']))));
  return body;
}

const usageDimensions = {employee:'Employee',model:'Model',inferenceActivity:'Inference activity',reasoningEffort:'Reasoning effort',activity:'Activity',trigger:'Trigger',project:'Project'};
const usageCount = n => n == null ? 'Unknown' : n.toLocaleString();
const usageDollars = n => n == null ? 'Unavailable' : n > 0 && n < 0.0001 ? '<$0.0001'
  : n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:4});

function priceCoverage(row) {
  const calls=row.calls+row.subagentTurns, priced=row.pricedCalls+row.pricedSubagentTurns;
  const partial=['partial','unpriced'].includes(row.pricingStatus) || priced<calls || Boolean(row.partialCalls||row.legacyCalls||row.missingCacheCalls);
  const text=calls?priced+' of '+calls+' calls priced ('+(100*priced/calls).toFixed(1)+'%)':'No recorded calls';
  return {partial,text};
}
function usageSplit(row) {
  const unknownHelpers=row.partialCalls || row.legacyCalls;
  const metric=(label,tokens,usd,absent)=>({
    label,tokens:absent?'None':usageCount(tokens),
    estimate:absent?null:el('small',{},usd==null?'Estimate unavailable':(priceCoverage(row).partial?'Partial · ':'')+'Est. '+usageDollars(usd)),
  });
  return [
    metric('Direct tokens',row.directTokens,row.directEstimatedUsd,!row.calls),
    metric('Subagent tokens',row.subagentTokens,row.subagentEstimatedUsd,!row.subagentTurns && !unknownHelpers),
    metric('Total tokens',row.totalTokens,row.estimatedUsd,false),
  ];
}

function usageCoverage(row,compact=false) {
  const counts=[];
  const describe=(priced,total,label)=>{
    if (!total) return;
    const count=usageCount(total)+' '+label+(total===1?'':'s');
    if (compact && priced===total) counts.push(count);
    else counts.push(usageCount(priced)+' of '+count+(compact?' priced':''));
  };
  describe(row.pricedCalls,row.calls,'decision');
  describe(row.pricedSubagentTurns,row.subagentTurns,'subagent turn');
  if (compact) return counts.join(' · ');
  return 'Estimated cost covers '+counts.join(' and ')+'.';
}

function modelUsageContent(report) {
  const {start,end,groupBy,totals,rateCard,rows} = report;
  const result=el('div',{class:'usage-report'},
    el('p',{class:'section-note'},'From '+start+' until '+end+' (exclusive, UTC)'));
  if (!totals.calls && !totals.subagentTurns) {
    result.append(el('p',{},'No employee model calls recorded for this period in the current run.'));
    return result;
  }
  const metrics=usageSplit(totals);
  result.append(el('dl',{class:'usage-totals'},metrics.map(({label,tokens,estimate})=>
    el('div',{},el('dt',{},label),el('dd',{},tokens,estimate)))));
  const warnings=[];
  const coverage=priceCoverage(totals);
  result.append(sectionNote(coverage.text+(coverage.partial?' · Partial estimate. Missing usage can increase spend.':'')));
  const missing=totals.missingUsageCalls+totals.missingSubagentTurns;
  const unpriced=totals.calls+totals.subagentTurns-totals.pricedCalls-totals.pricedSubagentTurns-missing;
  if (totals.partialCalls) warnings.push('Some traces were incomplete. Totals include only recorded usage.');
  if (totals.legacyCalls) warnings.push('Older records may omit subagent usage or count employee tokens more than once.');
  if (missing) warnings.push(usageCount(missing)+(missing===1?' turn lacked':' turns lacked')+' token counts.');
  if (unpriced) warnings.push(usageCount(unpriced)+(unpriced===1?' turn had':' turns had')+' no matching rate.');
  if (totals.missingCacheCalls || (totals.missingWriteCalls && totals.inputTokens))
    warnings.push('Input without a cache breakdown uses the ordinary input rate.');
  if (totals.unpricedTokens) warnings.push(usageCount(totals.unpricedTokens)+' tokens have no price. Estimates include only priced usage.');
  result.append(el('p',{class:warnings.length?'error':'section-note'},[usageCoverage(totals),...warnings].join(' ')));

  const columns=[['inputTokens','Input'],['cachedInputTokens','Cache read'],['cacheWriteInputTokens','Cache write'],['outputTokens','Output']];
  const table=el('table',{class:'usage-table','aria-label':'Model usage by '+groupBy},
    el('thead',{},el('tr',{},el('th',{scope:'col'},usageDimensions[groupBy]),
      metrics.map(({label})=>el('th',{scope:'col'},label)),
      columns.map(([,title])=>el('th',{scope:'col'},title)))));
  const tbody=el('tbody',{});
  for (const row of rows) {
    const title = groupBy==='employee' ? summaryName(row.key) : row.key==='unallocated' ? 'Unallocated'
      : ['activity','trigger','inferenceActivity','reasoningEffort'].includes(groupBy) ? label(row.key) : row.key;
    const notes=[usageCoverage(row,true)];
    if (row.failedCalls) notes.push(usageCount(row.failedCalls)+' failed');
    if (row.partialCalls) notes.push('Incomplete traces');
    if (row.legacyCalls) notes.push('Older records');
    tbody.append(el('tr',{},el('th',{scope:'row'},title,el('small',{},notes.join(' · '))),
      usageSplit(row).map(({label,tokens,estimate})=>el('td',{'data-label':label},tokens,estimate)),
      columns.map(([key,name])=>el('td',{'data-label':name},usageCount(row[key])))));
  }
  table.append(tbody);
  const assumptions=el('details',{},el('summary',{},'Coverage and provisional rates'),
    el('p',{},'A decision is one employee SDK attempt. Each subagent turn counts separately under the employee who started it. '+
      'Input and output cover both. Input includes cached tokens. Output includes reasoning tokens.'),
    facts([['Input tokens',usageCount(totals.inputTokens)],['Cached input',usageCount(totals.cachedInputTokens)],
      ['Output tokens',usageCount(totals.outputTokens)],['Failed decisions',usageCount(totals.failedCalls)],['No known project',usageCount(totals.unallocatedCalls)],
      ['Reported cache writes',usageCount(totals.cacheWriteInputTokens)],
      ['Reported reasoning tokens',usageCount(totals.reasoningOutputTokens)],['Pricing basis',rateCard.version+' · '+rateCard.unit],
    ]),
    el('p',{},'Each day uses its effective UTC rates. The rate history below includes sources and assumptions. '+
      'Check AWS Billing for actual charges. The AWS report can overlap with this estimate.'));
  result.append(table,assumptions);
  return result;
}

const rateFields=[['input','Input'],['cachedInput','Cache read'],['cacheWrite','Cache write'],['output','Output']];

function editModelRate(rows,ids,original) {
  const model=textControl('modelId',original?.modelId,{max:128});
  const list=el('datalist',{id:'rate-models'},ids.map(value=>el('option',{value})));
  model.setAttribute('list','rate-models');
  const day=textControl('effectiveFrom',original?.effectiveFrom ?? new Date().toISOString().slice(0,10),{type:'date'});
  const source=textControl('source',original?.source,{max:256});
  const basis=optionSelect('provisional',[['true','Provisional'],['false','Confirmed rate']],String(original?.provisional??true));
  // Editing corrects one dated entry. New periods require a distinct start date.
  if(original) { model.readOnly=true; day.readOnly=true; }
  const fields=rateFields.map(([key,title])=>field(title,textControl(key,original?.[key],
    {type:'number',required:false,min:0,step:'any'})));
  form(original?'Correct model rate':'Add model rate',[
    list,field('Model or inference profile ID',model),field('Effective from (UTC)',day),
    sectionNote('USD per million tokens. Leave unavailable rates blank. Enter 0 only for free usage.'),
    ...fields,field('Rate source',source),field('Rate status',basis),
    sectionNote(original?'Correcting this entry will change estimates for its historical period.':
      'Applies to this model from the selected date until the next rate change.'),
  ],'Save rate',saveAndClose(async data=>{
    const modelId=model.value.trim();
    if(!original && rows.some(row=>row.modelId===modelId && row.effectiveFrom===day.value))
      throw new Error('A rate already exists for this model and date. Open it in rate history to correct it.');
    const prices=Object.fromEntries(rateFields.map(([key])=>[key,data.get(key)===''?null:Number(data.get(key))]));
    await change('cost.rates.set',{modelId,effectiveFrom:day.value,source:source.value,provisional:basis.value==='true',
      expectedVersion:original?.version??0,...prices});
  }));
}

function modelRatesPanel(token) {
  const output=el('div',{'aria-live':'polite'});
  const view=btn('Manage rates',async()=>{
    view.disabled=true;
    try {
      const [{rates},config]=await Promise.all([api('cost.rates'),api('settings.get',{scope:'company'}).catch(()=>null)]);
      if(token!==revision)return;
      const ids=[...new Set([...(config?.modelIds??[]),...rates.map(r=>r.modelId)])].sort();
      const rows=[...rates].sort((a,b)=>b.effectiveFrom.localeCompare(a.effectiveFrom)||a.modelId.localeCompare(b.modelId));
      const add=btn('Add rate',()=>editModelRate(rows,ids),{class:'primary'});
      output.replaceChildren(add,resourceList(rows,r=>{
        const prices=rateFields.map(([key,title])=>title+' '+(r[key]===null?'unknown':'$'+r[key])).join(' · ');
        return rowChoice(r.modelId+' · '+r.effectiveFrom,prices+' · '+(r.provisional?'Provisional · ':'')+r.source,
          ()=>editModelRate(rows,ids,r),el('span',{},'Correct'));
      },'No model rates configured.'));
      view.hidden=true;
    } finally { view.disabled=false; }
  });
  return panel('Model rate history',el('div',{class:'panel-pad stack'},
    sectionNote('USD per million tokens by exact model ID and UTC start date. These rates affect estimates only.'),
    view,output));
}

function modelUsagePanel(token) {
  const start=textControl('usageStart','',{type:'date',required:false});
  const end=textControl('usageEnd','',{type:'date',required:false});
  const group=optionSelect('usageDimension',Object.entries(usageDimensions),'employee');
  const output=el('div',{'aria-live':'polite'});
  const runButton=btn('View usage',()=>load([]),{class:'primary'});
  async function load(cursors) {
    for (const control of [start,end,group,runButton]) control.disabled=true;
    output.replaceChildren(el('p',{},'Loading usage…'));
    try {
      const input={groupBy:group.value,after:cursors.at(-1)};
      if (start.value) input.start=start.value;
      if (end.value) input.end=end.value;
      const {report}=await api('cost.usage',input);
      if (token!==revision) return;
      output.replaceChildren(modelUsageContent(report));
      if (report.nextAfter || cursors.length) {
        const nav=el('div',{class:'resource-toolbar'},
          btn('Previous',()=>load(cursors.slice(0,-1)),{disabled:!cursors.length}),
          btn('Next',()=>load([...cursors,report.nextAfter]),{disabled:!report.nextAfter}),
          el('span',{},'Page '+(cursors.length+1)+' · '+report.groupCount+' groups'));
        output.append(nav);
      }
    } catch (error) {
      if (token===revision) output.replaceChildren(el('p',{class:'error'},error.message));
    } finally {
      for (const control of [start,end,group,runButton]) control.disabled=false;
    }
  }
  for (const control of [start,end,group]) control.onchange=()=>output.replaceChildren();
  return panel('Employee model usage',el('div',{class:'panel-pad usage-controls'},
    el('p',{class:'section-note'},'Compare each employee’s own usage with their subagents’ usage. Leave dates blank for this month in UTC.'),
    el('div',{class:'resource-toolbar'},field('Group by',group),field('From (UTC)',start),field('Until (exclusive, UTC)',end),runButton),
    output));
}

async function companyCostsPage(body,token) {
  const plan=el('div',{class:'ops-body'},sectionNote('Checking spend coverage…'));
  body.append(panel('Assessment spend',plan),modelUsagePanel(token),modelRatesPanel(token));
  void spendView(plan).catch(error=>plan.replaceChildren(el('p',{class:'error'},error.message)));
  const start=textControl('start','',{type:'date'}),end=textControl('end','',{type:'date'});
  const result=el('div',{'aria-live':'polite'});
  const reportButton=btn('Run report',async()=>{
    const args={};
    if(start.value)args.start=start.value;
    if(end.value)args.end=end.value;
    reportButton.disabled=true;
    result.replaceChildren(el('p',{},'Loading report…'));
    try{
      const {report}=await api('cost.report',args);
      if(token===revision) {
        result.replaceChildren(costReportContent(report));
        const latest=plan.querySelector('.billing-observation');
        if(latest)latest.textContent='AWS report · '+(report.amount==null?'Unknown':report.amount+' USD')+
          ' · '+(report.start??'')+' to '+(report.end??'')+' (exclusive) · '+label(report.status)+
          ' · Checked '+date(report.asOf||Date.now())+' · Latest tagged day '+(report.coverage?.lastTaggedDay||'unknown');
      }
    }catch(error){
      if(token===revision)result.replaceChildren(el('p',{},error.message));
    }finally{reportButton.disabled=false;}
  });
  body.append(panel('AWS cost report',el('div',{class:'panel-pad stack'},
    el('p',{},'Includes charges attributed to this company’s assessment tag in the deployment account. Untagged, shared and delayed charges can be absent.'),
    el('p',{},'Leave dates blank for the current UTC month to date. Each run queries Cost Explorer and can incur API request charges.'),
    el('div',{class:'resource-toolbar'},field('From (UTC)',start),field('Until (exclusive, UTC)',end),reportButton),result)));
  const people=roster.filter(p=>p.desiredState!=='fired');
  if(!people.length)return;
  const who=optionSelect('employee',people.map(p=>[p.id,p.name+' · '+p.role]),people[0].id);
  const grant=el('div',{'aria-live':'polite'});
  const grantBody=el('div',{class:'panel-pad stack'},el('p',{},'This permission covers both employee model usage and AWS cost reports.'),field('Employee',who),grant);
  body.append(panel('Report access',grantBody));
  let selection=0;
  async function load() {
    const index=++selection,id=who.value;
    grant.replaceChildren();
    const {allowed}=await api('cost.access',{employeeId:id});
    if(index!==selection || token!==revision)return;
    const toggle=btn(allowed?'Revoke report access':'Grant report access',async()=>{
      toggle.disabled=true;
      try{await change('cost.access.set',{employeeId:id,allowed:!allowed});await load();}
      finally{toggle.disabled=false;}
    });
    grant.replaceChildren(el('p',{},allowed?'This employee can request both reports.':'This employee has no report access.'),toggle);
  }
  who.onchange=()=>run(load);
  await load();
}

async function spendView(target) {
  const [info,usage]=await Promise.all([api('operations.readiness'),api('operations.spend')]);
  const t=usage.totals;
  if(info.runId!==(usage.runId??null))throw Error('Company run changed. Refresh the page.');
  const coverage=t?priceCoverage(t):{partial:true,text:'No active run'};
  const elapsed=(Date.now()-Date.parse(info.startedAt))/86400000;
  const usd=t?.estimatedUsd;
  const partial=coverage.partial||usd==null;
  const missing=info.models.filter(m=>!m.priced).map(m=>m.id);
  const allowance=info.allowance;
  const amount=partial||allowance==null?null:allowance-usd;
  const price=(title,value)=>el('div',{class:'ops-price'},el('span',{},title),el('strong',{},value));
  target.replaceChildren(
    price('Model allowance · current run',allowance==null?'Not set':usageDollars(allowance)),
    price(partial?'Recorded model spend · partial':'Estimated model spend',usd==null?'Unknown':usageDollars(usd)),
    price('Estimated allowance remaining',amount==null?'Unknown':usageDollars(amount)),
    price('Average model spend per day',!partial&&elapsed>=1?usageDollars(usd/elapsed):'Unknown'),
    sectionNote(coverage.text+' · '+(info.startedAt?'Run started '+date(info.startedAt):'No verified start time')),
    el('p',{class:'billing-observation'},'Tagged AWS spend · Run the AWS report below to check the latest billing date.'),
    sectionNote('Rates are provisional. Billing lags and can overlap with model costs. The model allowance is a planning amount, not an AWS spending limit. Daily averages require a full day.'),
    el('strong',{},'Rate coverage'),
    ...info.models.map(m=>el('div',{class:m.priced?'sub':'health-warning'},m.id+' · '+(m.priced?'Priced':m.pricingStatus==='partial'?'Partially priced':'Unpriced'))));
  if(missing.length)target.append(el('p',{class:'health-warning'},'Review model rates for '+missing.join(', ')+'. Unpriced usage is excluded from estimates.'));
  if(info.runId)target.append(btn('Set model allowance',()=>{
    const control=textControl('usd',allowance??'',{type:'number',step:'0.01',min:0.01,required:false});
    form('Model allowance',[field('Current run allowance (USD)',control),
      sectionNote('For tracking only. Clear to remove. No changes to AWS billing or access.')],'Save allowance',
      saveAndClose(()=>change('operations.allowance',{runId:info.runId,expectedVersion:info.version,
        usd:control.value===''?null:Number(control.value)})));
  }));
}
