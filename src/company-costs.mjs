import { CostExplorerClient, GetCostAndUsageCommand, ListCostAllocationTagsCommand } from '@aws-sdk/client-cost-explorer';
import { eventRows } from './company-events.mjs';
import { fileRequest } from './company-files.mjs';
import { modelUsageReport, recordModelUsage } from './company-usage.mjs';

import {readModelRates,setModelRate} from './model-rates.mjs';

export const assessmentTag = 'perottino:assessment';
const dayMs = 86_400_000;
const grantKey = 'billing:readers';
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const day = time => new Date(time).toISOString().slice(0,10);
const dayTime = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const parsed = Date.parse(value+'T00:00:00Z');
  return Number.isFinite(parsed) && day(parsed) === value ? parsed : NaN;
};

function queryPeriod(input, now) {
  const today = dayTime(day(now));
  const start = dayTime(input.start ?? day(today).slice(0,8)+'01');
  const end = dayTime(input.end ?? day(today+dayMs));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end-start > 31*dayMs ||
      start < today-365*dayMs || end > today+dayMs) fail(400,'Choose 1–31 UTC days within the past year. The end date is exclusive.');
  return {Start:day(start),End:day(end)};
}

function providerReason(error) {
  if (/AccessDenied|Unauthorized|Forbidden/.test(error?.name)) return 'access_denied';
  if (error?.name === 'DataUnavailableException') return 'data_unavailable';
  if (error?.name === 'BillingViewHealthStatusException') return 'billing_view_unavailable';
  if (error?.name === 'BillingPageLimit') return 'page_limit';
  return 'provider_error';
}

async function pages(read, Command, input, nextField, receive) {
  let token;
  const seen = new Set();
  for (let i=0;i<12;i++) {
    const page = await read(new Command({...input,...(token && {[nextField]:token})}));
    receive(page);
    token = page[nextField];
    if (!token) return;
    if (seen.has(token)) break;
    seen.add(token);
  }
  throw Object.assign(new Error('Incomplete billing pages.'),{name:'BillingPageLimit'});
}

// Cost Explorer amounts are signed decimal strings. Preserve credits and sub-cent values.
const scale = 24;
function decimal(value) {
  if (typeof value !== 'string' || !/^-?\d{1,20}(?:\.\d{1,24})?$/.test(value)) throw Error('Invalid cost amount.');
  const [whole, fraction=''] = value.replace('-','').split('.');
  return BigInt(whole+fraction.padEnd(scale,'0')) * (value.startsWith('-') ? -1n : 1n);
}
function amount(number) {
  const s=(number<0n ? -number : number).toString().padStart(scale+1,'0');
  const fraction=s.slice(-scale).replace(/0+$/,'');
  return (number<0n?'-':'')+s.slice(0,-scale)+(fraction?'.'+fraction:'');
}
function unavailable(report, reason) {
  return {...report,status:reason==='data_unavailable'?'pending':'unavailable',reason,amount:null,services:[]};
}

export function costExplorerReport({scope, account, read, source='AWS Cost Explorer', now=Date.now}) {
  let client;
  return async function report(input) {
    const at=now(), timePeriod=queryPeriod(input,at);
    const base={source,metric:'UnblendedCost',unit:'USD',start:timePeriod.Start,end:timePeriod.End,
      scopeNote:'Only matching assessment-tagged charges in this deployment account are included. Untagged and shared charges, including model usage on system Bedrock profiles, can be absent.',
      asOf:new Date(at).toISOString(),tag:{key:assessmentTag,status:'unknown'}};
    if (!/^[A-Za-z\d][A-Za-z\d_-]{1,127}$/.test(scope??'') || !/^\d{12}$/.test(account??''))
      return unavailable(base,'not_configured');
    const deadline=AbortSignal.timeout(12_000);
    const send=read ?? (cmd => {
      client ??= new CostExplorerClient({region:'us-east-1',maxAttempts:2});
      return client.send(cmd,{abortSignal:deadline});
    });
    try {
      let tag;
      await pages(send,ListCostAllocationTagsCommand,{TagKeys:[assessmentTag],Type:'UserDefined',MaxResults:100},'NextToken',page=>{
        for(const row of page.CostAllocationTags??[]) if(row.TagKey===assessmentTag) tag=row;
      });
      base.tag.status=tag?.Status==='Active'?'active':tag?.Status==='Inactive'?'inactive':'unlisted';
      if(tag?.LastUpdatedDate) base.tag.lastUpdated=tag.LastUpdatedDate;
    } catch(error) {
      // Linked accounts can have permission for matching costs but not payer tag metadata.
      base.tag.reason=providerReason(error);
    }
    const days=new Map();
    const services=new Map();
    const billedDays=new Set(), estimateDays=new Set();
    let total=0n;
    try {
      await pages(send,GetCostAndUsageCommand,{
        BillingViewArn:'arn:aws:billing::'+account+':billingview/primary',
        TimePeriod:timePeriod,Granularity:'DAILY',Metrics:['UnblendedCost'],GroupBy:[{Type:'DIMENSION',Key:'SERVICE'}],
        Filter:{And:[{Tags:{Key:assessmentTag,Values:[scope],MatchOptions:['EQUALS']}},
          {Dimensions:{Key:'LINKED_ACCOUNT',Values:[account]}}]},
      },'NextPageToken',page=>{
        for(const row of page.ResultsByTime??[]) {
          const date=row.TimePeriod?.Start, t=dayTime(date);
          if(!Number.isFinite(t) || date<timePeriod.Start || date>=timePeriod.End ||
              row.TimePeriod.End!==day(t+dayMs) || typeof row.Estimated!=='boolean') throw Error('Invalid cost day.');
          if(row.Estimated) estimateDays.add(date);
          if(!days.has(date)) days.set(date,new Map());
          const groups=days.get(date);
          for(const group of row.Groups??[]) {
            const name=group.Keys?.[0], metric=group.Metrics?.UnblendedCost;
            if(typeof name!=='string'||!name||name.length>200||group.Keys.length!==1||metric?.Unit!=='USD')
              throw Error('Unexpected cost group.');
            const value=decimal(metric.Amount);
            if(groups.has(name)) {
              if(groups.get(name)!==value) throw Error('Conflicting cost pages.');
              continue;
            }
            groups.set(name,value);
            billedDays.add(date);
            services.set(name,(services.get(name)??0n)+value);
            total+=value;
          }
        }
      });
    } catch(error) { return unavailable(base,providerReason(error)); }
    const matched=[...billedDays].sort();
    const daysRequested=(dayTime(timePeriod.End)-dayTime(timePeriod.Start))/dayMs;
    const coverage={daysRequested,daysReturned:days.size,daysWithTaggedRows:matched.length,estimatedDays:estimateDays.size,
      firstTaggedDay:matched[0]??null,lastTaggedDay:matched.at(-1)??null};
    if(!matched.length) return {...base,coverage,status:'pending',reason:'no_tagged_rows',amount:null,services:[]};
    return {...base,coverage,status:estimateDays.size?'estimated':'reported',amount:amount(total),
      services:[...services].sort(([a,x],[b,y])=>x===y?a.localeCompare(b):x>y?-1:1).map(([service,value])=>({service,amount:amount(value)}))};
  };
}

export function localCostReport({now=Date.now}={}) {
  return costExplorerReport({scope:'local-assessment',account:'000000000000',source:'Local Cost Explorer fixture',now,
    read:async cmd=>cmd instanceof ListCostAllocationTagsCommand
      ? {CostAllocationTags:[{TagKey:assessmentTag,Status:'Active'}]}
      : {ResultsByTime:[{TimePeriod:{Start:cmd.input.TimePeriod.Start,End:day(dayTime(cmd.input.TimePeriod.Start)+dayMs)},
        Estimated:false,Groups:[{Keys:['Example compute service'],Metrics:{UnblendedCost:{Amount:'1.2345',Unit:'USD'}}}]}]}});
}

export function createCompanyCosts({records,employee,report,getRun,now=Date.now,rateCard}) {
  const canRead=async actor=>actor==='owner'||(await records.get(grantKey,actor))?.allowed===true;
  async function execute(actor,op,input={}) {
    if(op==='cost.record') return recordModelUsage({records,actor,input,run:await getRun(),at:now()});
    const keys={'cost.rates':[],'cost.rates.set':['modelId','effectiveFrom','input','cachedInput','cacheWrite','output','source','provisional','expectedVersion','requestId'],
      'cost.usage':['start','end','groupBy','after'],'cost.report':['start','end'],'cost.access':['employeeId'],'cost.access.set':['employeeId','allowed','requestId']}[op];
    if(!keys) fail(404,'Unknown cost operation.');
    if(Object.keys(input).some(key=>!keys.includes(key))) fail(400,'Unsupported cost report input.');
    if(op==='cost.rates' || op==='cost.rates.set') {
      if(actor!=='owner') fail(403,'Owner access required.');
      return op==='cost.rates' ? readModelRates(records,rateCard) : setModelRate(records,input);
    }
    if(op==='cost.report' || op==='cost.usage') {
      if(!await canRead(actor)) fail(403,'The owner must grant this employee AWS cost report access.');
      if(op==='cost.usage') {
        const period=queryPeriod(input,now());
        return {report:await modelUsageReport({records,run:await getRun(),input,period,rateCard})};
      }
      if(!report) return {report:unavailable({source:'AWS Cost Explorer',tag:{key:assessmentTag,status:'unknown'}},'not_configured')};
      return {report:await report(input)};
    }
    if(actor!=='owner') fail(403,'Owner access required.');
    const id=input.employeeId;
    if(typeof id!=='string'||id==='owner'||!/^[-\w.:]{1,128}$/.test(id)) fail(400,'Choose an employee.');
    const target=await employee(id);
    if(!target) fail(404,'Employee not found.');
    const previous=await records.get(grantKey,id);
    if(op==='cost.access') return {employeeId:id,allowed:previous?.allowed===true};
    const allowed=input.allowed, req=fileRequest(input.requestId);
    if(typeof allowed!=='boolean') fail(400,'Choose grant or revoke.');
    const replay=async()=>{
      const stored=await records.get('billing:access-requests',req); if(!stored)return;
      if(stored.employeeId!==id||stored.allowed!==allowed)fail(409,'Cost grant request already used.');
      return {employeeId:id,allowed};
    };
    const done=await replay(); if(done)return done;
    if(allowed && target.desiredState!=='active') fail(409,'Grant access to an active employee.');
    const result={employeeId:id,allowed};
    if(await records.transact([{pk:grantKey,sk:id,expect:previous?.version??null,value:{allowed}},
      {pk:'billing:access-requests',sk:req,expect:null,value:result},
      ...eventRows(allowed?'billing.access_granted':'billing.access_revoked',{actor,employeeId:id},req)])) return result;
    return await replay() ?? fail(409,'Cost access changed. Refresh and retry.');
  }
  return {execute,canRead};
}
