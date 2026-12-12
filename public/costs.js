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

async function companyCostsPage(body,token) {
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
      if(token===revision) result.replaceChildren(costReportContent(report));
    }catch(error){
      if(token===revision)result.replaceChildren(el('p',{},error.message));
    }finally{reportButton.disabled=false;}
  });
  body.append(panel('AWS cost report',el('div',{class:'stack'},
    el('p',{},'Includes charges attributed to this company’s assessment tag in the deployment account. Untagged, shared and delayed charges can be absent.'),
    el('p',{},'Leave dates blank for the current UTC month to date. Each run queries Cost Explorer and can incur API request charges.'),
    el('div',{class:'resource-toolbar'},field('From (UTC)',start),field('Until (exclusive, UTC)',end),reportButton),result)));
  const people=roster.filter(p=>p.desiredState!=='fired');
  if(!people.length)return;
  const who=optionSelect('employee',people.map(p=>[p.id,p.name+' · '+p.role]),people[0].id);
  const grant=el('div',{'aria-live':'polite'});
  const grantBody=el('div',{class:'stack'},field('Employee',who),grant);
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
    grant.replaceChildren(el('p',{},allowed?'This employee can request AWS cost reports.':'This employee has no AWS cost report access.'),toggle);
  }
  who.onchange=()=>run(load);
  await load();
}
