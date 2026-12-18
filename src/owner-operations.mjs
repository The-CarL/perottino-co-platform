import { requestId } from './request-id.mjs';
import { maxCompanyEmployees } from './headcount.mjs';
import { inCompanyRun } from './company-run.mjs';
import { eventRows } from './company-events.mjs';
import { modelRateCard, modelUsageReport } from './company-usage.mjs';

import {modelPricingStatus,profilesOn,readModelRates} from './model-rates.mjs';

const checks=['writer','reviewer','deploy','mail','login'];
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const exceptionStates=new Set(['failed','bounced','complained','uncertain']);
const pk='owner-operations';

export function createOperations({records,operations,getRun,employeeLimit=maxCompanyEmployees,rateCard=modelRateCard,readinessModels}) {
  const snapshot=async()=>await operations?.status() ?? {};
  async function status(agents) {
    const current=await snapshot();
    const occupied=agents.filter(p=>p.desiredState!=='fired');
    const paused=occupied.filter(p=>p.desiredState==='paused').length;
    const available=occupied.filter(p=>p.desiredState==='active' &&
      ['busy','idle','worked','sleeping','deferred'].includes(p.health?.compute)).length;
    return {...current,observedAt:new Date().toISOString(),occupied:occupied.length,paused,
      available:current.suspended || !current.enabled ? 0 : available,
      employeeLimit,remaining:Math.max(0,employeeLimit-occupied.length)};
  }

  // Read current dispositions rather than counting historical events. A late
  // delivery receipt must remove an uncertain message without another send.
  async function exceptions(after) {
    if(after!==undefined && !/^[a-f0-9]{64}$/.test(after))fail(400,'Invalid mail cursor.');
    const run=await getRun();
    if(!run)return {messages:[]};
    const page=await records.list('mail-messages',{after,limit:40});
    const rows=page.items.filter(m=>m.direction==='outbound' && exceptionStates.has(m.status) && inCompanyRun(run,m.createdAt));
    const messages=await Promise.all(rows.map(async m=>{
      const t=await records.get('mail-threads',m.threadId);
      if(!t || !inCompanyRun(run,t.createdAt,t.runId))return null;
      return {id:m.id,threadId:m.threadId,sender:m.sender,status:m.status,createdAt:m.createdAt,
        attempts:m.attempts??0,lastAttemptAt:m.lastAttemptAt??null,providerAt:m.providerAt??null};
    }));
    return {messages:messages.filter(Boolean),...(page.next&&{next:page.next})};
  }

  async function execute(op,input) {
    if(op==='operations.control') {
      const {expectedVersion,suspended}=input;
      if(!operations?.setSuspended)fail(409,'Workforce controls unavailable.');
      if(!Number.isSafeInteger(expectedVersion)||expectedVersion<0||typeof suspended!=='boolean')fail(400,'Invalid company change.');
      return operations.setSuspended({requestId:requestId(input.requestId),expectedVersion,suspended});
    }
    if(op==='operations.exceptions')return exceptions(input.after);
    if(op==='operations.spend') {
      const run=await getRun();
      if(!run)return {totals:null};
      const day=t=>new Date(t).toISOString().slice(0,10);
      const {totals}=await modelUsageReport({records,run,input:{groupBy:'model'},rateCard,
        period:{Start:run.startedAt?day(run.startedAt):'1970-01-01',End:day(Date.now()+86400000)}});
      return {totals,runId:run.id};
    }
    if(!['operations.readiness','operations.verify','operations.allowance'].includes(op))fail(404,'Unknown operation.');
    const current=await snapshot(), run=await getRun();
    const release=current.release || (current.local?'local':'unknown');
    const planKey='plan#'+(run?.id??'empty');
    if(op==='operations.readiness') {
      const [models,catalog,plan,...evidence]=await Promise.all([readinessModels(),readModelRates(records,rateCard),records.get(pk,planKey),...checks.map(k=>records.get(pk,'check#'+k))]);
      const profiles=profilesOn(catalog.rates);
      const rows=checks.map((key,i)=>{
        const receipt=evidence[i], configured=current.integrations?.[key];
        const same=receipt && receipt.release===release;
        // A provisioned reviewer slot provides no evidence of an enrolled App.
        const slot=configured==='slot';
        return {key,configured:configured===true,canVerify:!!configured,slot,at:receipt?.at,
          lastPassedAt:same?receipt.lastPassedAt:undefined,previousRelease:Boolean(receipt&&!same),
          result:configured===false?'unavailable':same?receipt.result:slot?'unavailable':'untested',version:receipt?.version??0};
      });
      return {release,rows,runId:run?.id??null,startedAt:run?.startedAt??null,
        models:models.map(id=>{
          const pricingStatus=modelPricingStatus(profiles[id]);
          return {id,priced:pricingStatus==='complete',pricingStatus};
        }),
        allowance:plan?.usd??null,version:plan?.version??0};
    }
    const {expectedVersion}=input;
    const id=requestId(input.requestId);
    if(!Number.isSafeInteger(expectedVersion)||expectedVersion<0)fail(400,'Invalid revision.');
    let sk,value;
    const at=new Date().toISOString();
    if(op==='operations.verify') {
      const {key,result}=input;
      if(!checks.includes(key)||!['tested','unavailable','untested'].includes(result))fail(400,'Invalid check.');
      if(input.release!==release||release==='unknown'||!current.integrations?.[key])fail(409,'Refresh deployment details.');
      sk='check#'+key;
      const prior=await records.get(pk,sk);
      const lastPassedAt=result==='tested'?at:prior?.release===release?prior.lastPassedAt:null;
      value={release,result,at,...(lastPassedAt&&{lastPassedAt})};
    } else {
      if(!run||input.runId!==run.id)fail(409,'The current run changed.');
      if(input.usd!==null && (!Number.isFinite(input.usd)||input.usd<0.01||input.usd>1e8||
        Math.abs(input.usd*100-Math.round(input.usd*100))>1e-6))fail(400,'Enter a positive dollar allowance with up to two decimals.');
      sk=planKey;
      value={usd:input.usd,at};
    }
    if(!await records.transact([{pk,sk,value,expect:expectedVersion||null},
      ...eventRows(op,{actor:'owner',action:sk,status:'succeeded'},id,Date.parse(at))]))fail(409,'Record changed. Refresh first.');
    return {saved:true};
  }
  return {status,execute};
}
