import { validBedrockId } from './bedrock-models.mjs';
import baseline from './model-rate-catalog.json' with {type:'json'};
import { eventRows } from './company-events.mjs';
import { requestId } from './request-id.mjs';

const components=['input','cachedInput','cacheWrite','output'];
const unit=baseline.unit;
const ratesKey='billing:model-rates';
const requestsKey='billing:model-rate-requests';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const keyOf=r=>r.modelId+'#'+r.effectiveFrom;
const amount=n=>Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER;
const validDay=day=>typeof day==='string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day+'T00:00:00Z')) && new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day;
const compare=(a,b)=>a.modelId.localeCompare(b.modelId) || a.effectiveFrom.localeCompare(b.effectiveFrom);

export function modelPricingStatus(rate) {
  if(!rate || components.every(key=>rate[key]==null))return 'unpriced';
  return components.every(key=>rate[key]!=null) ? 'complete' : 'partial';
}

export function profilesOn(rates,day=new Date().toISOString().slice(0,10)) {
  const profiles=Object.create(null);
  for(const row of rates) if(row.effectiveFrom<=day && (!profiles[row.modelId] || profiles[row.modelId].effectiveFrom<row.effectiveFrom))
    profiles[row.modelId]=row;
  return profiles;
}
const builtIn=baseline.rates.map(rate=>({...rate,version:0})).sort(compare);
export const modelRateCard={version:baseline.version,unit,provisional:true,rates:builtIn,profiles:profilesOn(builtIn)};

function legacy(modelId,rate,source) {
  return {modelId,effectiveFrom:'1970-01-01',input:rate.input,cachedInput:rate.cachedInput,
    cacheWrite:Object.hasOwn(rate,'cacheWrite') ? rate.cacheWrite : rate.input,output:rate.output,source,provisional:true,version:0};
}
export function rateCardFor(modelIds,overrides,dynamic=false) {
  if(overrides===undefined)return modelRateCard;
  if(!overrides||typeof overrides!=='object'||Array.isArray(overrides))throw Error('Invalid model rates.');
  const rates=builtIn.filter(rate=>!Object.hasOwn(overrides,rate.modelId));
  for(const [id,rate] of Object.entries(overrides)) {
    if(!(dynamic ? validBedrockId(id) : modelIds.includes(id))||!rate||typeof rate!=='object'||Array.isArray(rate)||
      Object.keys(rate).some(key=>!components.includes(key))||
      !['input','cachedInput','output'].every(k=>amount(rate[k]))||
      (Object.hasOwn(rate,'cacheWrite') && rate.cacheWrite!==null && !amount(rate.cacheWrite)))throw Error('Invalid model rate for '+id);
    rates.push(legacy(id,rate,Object.hasOwn(rate,'cacheWrite') ? 'Deployment estimate.' : 'Legacy deployment estimate. Cache writes use the regular input rate.'));
  }
  return {...modelRateCard,version:'deployment estimate',rates:rates.sort(compare),profiles:profilesOn(rates)};
}

export async function readModelRates(records,base=modelRateCard) {
  const initial=base.rates ?? Object.entries(base.profiles).map(([id,rate])=>legacy(id,rate,'Legacy deployment estimate.'));
  const entries=new Map(initial.map(row=>[keyOf(row),row]));
  let after;
  do {
    const page=await records.list(ratesKey,{limit:250,after});
    for(const {pk,sk,...rate} of page.items) entries.set(keyOf(rate),rate);
    after=page.next;
  } while(after);
  return {unit,rates:[...entries.values()].sort(compare)};
}

export async function setModelRate(records,input) {
  const {modelId,effectiveFrom,source,expectedVersion,provisional}=input;
  const req=requestId(input.requestId);
  if(!validBedrockId(modelId) || !validDay(effectiveFrom) ||
      !components.every(k=>input[k]===null || amount(input[k])) ||
      typeof source!=='string' || !source.trim() || source.trim().length>256 || /[\u0000-\u001f\u007f]/.test(source) ||
      typeof provisional!=='boolean' || !Number.isSafeInteger(expectedVersion) || expectedVersion<0)
    fail(400,'Supply a model ID, valid UTC start date, source, revision and four nonnegative prices or null.');
  const row={modelId,effectiveFrom,...Object.fromEntries(components.map(key=>[key,input[key]])),source:source.trim(),provisional};
  const rate={...row,version:expectedVersion+1};
  const replay=async()=>{
    const receipt=await records.get(requestsKey,req);
    if(!receipt)return;
    // DynamoDB maps have no field order. Compare the known scalar fields.
    if(!Object.entries(rate).every(([field,value])=>receipt.rate[field]===value))fail(409,'Rate request already used.');
    return {rate:receipt.rate};
  };
  if(await records.transact([{pk:ratesKey,sk:keyOf(row),expect:expectedVersion||null,value:row},
    {pk:requestsKey,sk:req,expect:null,value:{rate}},
    ...eventRows('billing.rate_changed',{actor:'owner',resourceId:modelId},req)]))return {rate};
  return await replay() ?? fail(409,'Rate changed. Refresh and retry.');
}
