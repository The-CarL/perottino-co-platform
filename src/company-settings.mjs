import { bedrockAdapters, bedrockCapabilities, catalogModel, validBedrockId, validModelCapabilities } from './bedrock-models.mjs';
import { defaultCompanyPrinciples } from './company-principles.mjs';
import { createHash } from 'node:crypto';
import { eventRows } from './company-events.mjs';
import { requestId as checkRequest } from './request-id.mjs';
import { inferenceActivities, reasoningEfforts, inferenceSettings } from './inference-settings.mjs';
export { inferenceActivities, reasoningEfforts, inferenceActivity, inferenceSettings } from './inference-settings.mjs';

const fail=(status,msg)=>{throw Object.assign(new Error(msg),{status});};
const plain=value=>value && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype;
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const settingRanges=Object.freeze({
  pulseSeconds:[1,86400],emailPollSeconds:[1,86400],groupPollSeconds:[1,86400],configPollSeconds:[1,86400],
  initiativeSeconds:[30,86400],dependencySeconds:[30,86400],standbySeconds:[30,86400],inactivitySeconds:[30,86400],
  sessionSeconds:[60,86400],checkpointSeconds:[1,86400],maxSteps:[1,500],recentSteps:[1,50],
});
const textLimit=16_000;
const toggles=['networkAccess','autoContinue','inboxAwareness','inactivityRecovery'];
const text=value=>typeof value==='string' && value.isWellFormed() && value.trim().length>0 && value.length<=textLimit;
const between=(value,min,max)=>Number.isInteger(value) && value>=min && value<=max;
const historyKey=revision=>String(1e12-revision);

function selectedModels(settings) {
  return [...Object.entries(settings).filter(([k,v])=>v && (k==='modelId'||k.endsWith('ModelId'))).map(([,id])=>id),
    ...(settings.preferenceLimits?.modelId ?? [])];
}

// Decorate a copy. Discovery is cached across requests and must never cache
// company overrides or caller-specific settings alongside regional metadata.
function configuredCatalog(catalog,overrides={},configured=[],bindings={}) {
  const decorate=row=>catalogModel(row.foundationId || !bindings[row.id] ? row :
    {...row,foundationId:bindings[row.id]},overrides);
  const models=catalog.models.map(decorate);
  const known=new Set(models.map(m=>m.id));
  for(const id of new Set([...configured,...Object.keys(overrides)])) {
    if(!known.has(id) && validBedrockId(id))
      models.push(decorate({id,name:id,provider:'Bedrock',kind:'configured',selectable:true}));
  }
  return {...catalog,models};
}

function permits(limits,key,value) {
  const rule=Object.hasOwn(limits,key) ? limits[key] : null;
  return Array.isArray(rule) ? rule.includes(value) : Boolean(rule && between(value,rule.min,rule.max));
}
function sameBinding(previous,person) {
  return Boolean(previous && person && previous.generation===(person.generation ?? null) && previous.taskArn===(person.taskArn ?? null));
}

export function createSettings({records,employee,modelIds,modelCatalog,now=Date.now}) {
  if(!modelIds?.length) throw new Error('Missing Bedrock model configuration');
  const dynamic=typeof modelCatalog==='function';
  const ranges=dynamic?{...settingRanges,converseMaxTokens:[1,128000]}:settingRanges;
  const preferenceKeys=['modelId','reasoningEffort',...Object.keys(ranges)];
  const efforts=dynamic?['default',...reasoningEfforts]:reasoningEfforts.filter(e=>e!=='max');
  const defaults={...(dynamic && {bedrockCatalog:true,converseMaxTokens:4096}),companyPrinciples:defaultCompanyPrinciples,modelId:modelIds[0],reasoningEffort:'high',xhighModelIds:[],
    pulseSeconds:15,emailPollSeconds:15,groupPollSeconds:15,configPollSeconds:30,initiativeSeconds:120,dependencySeconds:120,
    standbySeconds:900,sessionSeconds:1800,checkpointSeconds:60,inactivitySeconds:300,maxSteps:settingRanges.maxSteps[1],recentSteps:20,
    networkAccess:true,autoContinue:true,inboxAwareness:true,inactivityRecovery:true,
    mandate:'Stand by until you receive a brief or assignment. Then pursue the outcome independently, verify the result and report back.'};
  const isModel=dynamic?validBedrockId:v=>modelIds.includes(v);
  const isEffort=v=>efforts.includes(v);
  const enabledProfiles=row=>(row?.settings.xhighModelIds ?? []).filter(isModel);
  const valid={modelId:isModel,reasoningEffort:isEffort,
    xhighModelIds:v=>Array.isArray(v) && v.length===new Set(v).size && v.every(isModel),
    ...Object.fromEntries(toggles.map(k=>[k,v=>typeof v==='boolean'])),
    ...Object.fromEntries(Object.entries(ranges).map(([k,[min,max]])=>[k,v=>between(v,min,max)])),
    mandate:text,instructions:text,companyPrinciples:text,
    chatModelId:isModel,mailModelId:isModel,initiativeModelId:isModel,
    ...Object.fromEntries(inferenceActivities.flatMap(key=>[[key+'ModelId',isModel],[key+'ReasoningEffort',isEffort]]))};
  function validateLimits(value) {
    return plain(value) && Object.entries(value).every(([k,rule])=>{
      if (!preferenceKeys.includes(k)) return false;
      if (Object.hasOwn(ranges,k)) return plain(rule) && Object.keys(rule).length===2 &&
        valid[k](rule.min) && valid[k](rule.max) && rule.min<=rule.max;
      return Array.isArray(rule) && rule.length>0 && rule.length<=new Set(rule).size && rule.every(valid[k]);
    });
  }
  function limitsFor(company) {
    const limits={...company?.settings.preferenceLimits};
    // A deployment may retire a model that was previously selectable.
    if (limits.modelId) limits.modelId=limits.modelId.filter(isModel);
    if (!dynamic && limits.reasoningEffort && !enabledProfiles(company).length)
      limits.reasoningEffort=limits.reasoningEffort.filter(effort=>effort!=='xhigh');
    return limits;
  }
  async function scopeKey(scope,target) {
    if(scope==='company' && !target) return 'company';
    if(!['role','employee'].includes(scope) || typeof target!=='string' || !target.trim() || target.length>120) fail(400,'Invalid settings scope.');
    if(scope==='employee' && !await employee(target)) fail(404,'Employee not found.');
    return scope+'#'+(scope==='role'?target.trim().toLowerCase():target);
  }
  const ownerScopes=person=>['company',...(person?['role#'+person.role.trim().toLowerCase(),'employee#'+person.id]:[])];
  const revisions=(scopes,rows)=>scopes.map((scope,i)=>[scope,rows[i]?.revision ?? 0]);
  // A permitted self-preference applies on the next pulse. Only owner changes
  // can invalidate the employee's outstanding decisions within this pulse.
  const ownerVersion=(scopes,rows)=>fingerprint([defaults,modelIds,revisions(scopes,rows)]);
  async function ownerSnapshot(person) {
    const scopes=ownerScopes(person);
    const rows=await Promise.all(scopes.map(scope=>records.get('settings',scope)));
    // The public fingerprint uses logical revisions. Fence those very reads,
    // including absent overrides, with the store's compare-and-swap versions.
    return {ownerVersion:ownerVersion(scopes,rows),
      checks:scopes.map((sk,i)=>({pk:'settings',sk,expect:rows[i]?.version ?? null,checkOnly:true,value:null}))};
  }
  function mergedSettings(id,scopes,rows,preferences) {
    const settings={...defaults};
    const origins=Object.fromEntries(Object.keys(defaults).map(k=>[k,'default']));
    const instructions=[];
    for(const [i,row] of rows.entries()) {
      for(const [key,value] of Object.entries(row?.settings ?? {})) {
        if(key==='instructions') instructions.push({scope:scopes[i],text:value});
        else if(key==='xhighModelIds') {
          if (i===0) {settings[key]=enabledProfiles(row);origins[key]=scopes[i];}
        } else if(Object.hasOwn(valid,key) && valid[key](value)) {settings[key]=value;origins[key]=scopes[i];}
      }
    }
    const limits=limitsFor(rows[0]);
    for (const [key,value] of Object.entries(preferences?.settings ?? {})) {
      // An owner-pinned employee override and a tightened company policy take effect immediately.
      if (preferenceKeys.includes(key) && valid[key](value) && permits(limits,key,value) && origins[key]!==scopes[2]) {settings[key]=value;origins[key]='preferences#'+id;}
    }
    if(dynamic) {
      // Only resolved routes reach the worker. Never make employee turns
      // depend on Bedrock discovery or expose unrelated owner overrides.
      const overrides=rows[0]?.settings.modelCapabilities;
      const bindings=Object.assign({},...rows.map(row=>row?.profileFoundations));
      const resolved={};
      for(const model of new Set(selectedModels(settings))) {
        const {adapter,efforts,capabilitySource}=bedrockCapabilities(model,bindings[model],overrides);
        const builtin=bedrockCapabilities(model);
        if(capabilitySource==='owner' || adapter!==builtin.adapter || efforts.join()!==builtin.efforts.join())
          resolved[model]={adapter,efforts};
      }
      if(Object.keys(resolved).length) settings.modelCapabilities=resolved;
    }
    return {settings,origins,instructions,limits};
  }
  // Read one snapshot per settings page for the whole roster. A historical
  // employee or a model merely advertised by discovery is not a live route.
  async function readinessModelIds(people) {
    const current=new Map(),models=new Set(modelIds);
    let after;
    do {
      const page=await records.list('settings',{after,limit:250});
      for(const row of page.items)current.set(row.sk,row);
      after=page.next;
    } while(after);
    for(const person of [null,...people.filter(p=>p.desiredState!=='fired')]) {
      const scopes=ownerScopes(person);
      const runtime=mergedSettings(person?.id,scopes,scopes.map(sk=>current.get(sk)),current.get('preferences#'+person?.id));
      for(const kind of [undefined,'mail','message','pulse'])
        for(const activity of [undefined,...inferenceActivities])
          models.add(inferenceSettings(runtime,kind,activity).modelId);
    }
    return [...models];
  }
  async function resolve(actor,input,summary=false,overlay) {
    const id=input.employeeId ?? actor;
    if(actor!=='owner' && id!==actor && !summary) fail(403,'Cannot inspect another employee’s configuration.');
    if(typeof id!=='string' || !/^[\w-]{1,128}$/.test(id) || (id==='owner' && (summary || actor!=='owner'))) fail(400,'Invalid employee.');
    const person=id==='owner'?null:await employee(id);
    if(id!=='owner'&&!person) fail(404,'Employee not found.');
    const scopes=ownerScopes(person);
    const [rows,preferences,adoption]=await Promise.all([
      Promise.all(scopes.map(scope=>records.get('settings',scope))),
      person && records.get('settings','preferences#'+id),person && records.get('settings-applied',id),
    ]);
    if(overlay) {
      const index=scopes.indexOf(overlay.sk);
      if(index<0) fail(409,'Scope changed. Refresh the preview.');
      if((rows[index]?.revision??0)!==overlay.expectedVersion) fail(409,'Settings changed. Refresh the preview.');
      rows[index]=overlay;
    }
    const {settings,origins,instructions,limits}=mergedSettings(id,scopes,rows,preferences);
    const version=fingerprint([settings,instructions,revisions(scopes,rows),preferences?.revision ?? 0]);
    const bound=sameBinding(adoption,person);
    const desiredAt=[...rows,preferences].map(row=>row?.at).filter(Boolean).sort().at(-1) ?? null;
    const result={settings,origins,instructions,version,ownerVersion:ownerVersion(scopes,rows),desiredVersion:version,desiredAt,appliedVersion:bound?adoption.appliedVersion:null,
      appliedAt:bound?adoption.appliedAt:null,preferenceLimits:limits};
    if(dynamic) {
      const actual=inferenceSettings(result);
      result.inference={modelId:actual.modelId,reasoningEffort:actual.reasoningEffort ?? 'default'};
    }
    return {person,result,adoption};
  }
  async function effective(actor,input) {return (await resolve(actor,input)).result;}
  async function applied(actor,input) {
    if(actor==='owner' || input.employeeId!==undefined) fail(403,'Only the current employee can acknowledge adoption.');
    if(typeof input.version!=='string' || !/^[a-f0-9]{64}$/.test(input.version)) fail(400,'Invalid configuration version.');
    for(let attempt=0;attempt<3;attempt++) {
      const {person,result,adoption}=await resolve(actor,{});
      if(result.desiredVersion!==input.version) return {recorded:false};
      if(result.appliedVersion===input.version) return {recorded:true,appliedAt:result.appliedAt};
      const appliedAt=new Date(now()).toISOString();
      const value={appliedVersion:input.version,appliedAt,generation:person.generation ?? null,taskArn:person.taskArn ?? null};
      const eventId=fingerprint([value.generation,value.taskArn,input.version,adoption?.version ?? 0]);
      if(await records.transact([{pk:'settings-applied',sk:actor,expect:adoption?.version ?? null,value},
        ...eventRows('settings.applied',{actor,employeeId:actor},eventId)])) return {recorded:true,appliedAt};
    }
    fail(409,'Configuration adoption changed concurrently.');
  }
  async function execute(actor,op,input) {
    if(op==='settings.effective') return effective(actor,input);
    if(op==='settings.summary') {
      const {person,result}=await resolve(actor,input,true);
      const {desiredVersion,desiredAt,appliedVersion,appliedAt}=result;
      const visible=Object.fromEntries([...preferenceKeys,...toggles].map(k=>[k,result.settings[k]]));
      visible.reasoningEffort=inferenceSettings(result).reasoningEffort ?? 'default';
      return {summary:{employeeId:person.id,...visible,desiredVersion,desiredAt,appliedVersion,appliedAt}};
    }
    if(op==='settings.applied') return applied(actor,input);
    const personal=op==='settings.prefer' || op==='settings.preferences';
    let sk,limits;
    if(personal) {
      const id=input.employeeId ?? actor;
      if(id==='owner' || (actor!=='owner' && id!==actor) || (op==='settings.prefer' && actor==='owner') ||
        input.scope!==undefined || input.target!==undefined) fail(403,'Preferences belong to the employee.');
      if(typeof id!=='string' || !/^[\w-]{1,128}$/.test(id) || !await employee(id)) fail(404,'Employee not found.');
      sk='preferences#'+id;
      limits=limitsFor(await records.get('settings','company'));
    } else {
      if(actor!=='owner') fail(403,'Owner access required.');
      sk=await scopeKey(input.scope ?? 'company',input.target);
    }
    const pk='settings-history#'+sk;
    const current=await records.get('settings',sk);
    if(op==='settings.preferences') return {preferences:current?.settings ?? {},version:current?.revision ?? 0,limits};
    async function inheritedModel() {
      if(sk==='company') return {id:defaults.modelId};
      const person=sk.startsWith('employee#') ? await employee(input.target) : null;
      const scopes=person?ownerScopes(person).slice(0,-1):['company'];
      const rows=await Promise.all(scopes.map(key=>records.get('settings',key)));
      return {bindings:Object.assign({},...rows.map(row=>row?.profileFoundations)),
        id:rows.reverse().map(row=>row?.settings.modelId).find(isModel) ?? defaults.modelId};
    }
    if(op==='settings.get') {
      const company=sk==='company'?current:await records.get('settings','company');
      const values={settings:current?.settings ?? {},version:current?.revision ?? 0,modelIds,
        defaults,ranges,textLimit,activities:inferenceActivities,reasoningEfforts:efforts,
        xhighModelIds:enabledProfiles(company)};
      if(dynamic) {
        const [available,{id:inheritedModelId,bindings}]=await Promise.all([modelCatalog(),inheritedModel()]);
        const catalog=configuredCatalog(available,company?.settings.modelCapabilities,
          [inheritedModelId,...selectedModels(values.settings)],{...bindings,...current?.profileFoundations});
        if(sk==='company') values.bedrockAdapters=bedrockAdapters;
        const selectable=catalog.models.filter(m=>m.selectable).map(m=>m.id);
        Object.assign(values,{catalog,inheritedModelId,effectiveModelId:values.settings.modelId ?? inheritedModelId,
          modelIds:[...new Set([...modelIds,...selectable])]});
      }
      return values;
    }
    if(op==='settings.history') {
      const page=await records.list(pk,{limit:40,...(input.after&&{after:input.after})});
      return {revisions:page.items.map(r=>({version:r.revision,settings:r.settings,at:r.at,...(r.baseline&&{baseline:true})})),...(page.next&&{next:page.next})};
    }
    const preview=op==='settings.preview';
    if(!preview&&!['settings.update','settings.restore','settings.prefer'].includes(op)) fail(404,'Unknown settings operation.');
    const requestId=preview?null:checkRequest(input.requestId), request=personal?'settings-request#'+actor:'settings-request';
    const patch=personal?input.preferences:input.settings;
    const signature=fingerprint([sk,op,patch ?? null,input.revision ?? null,input.expectedVersion ?? null]);
    const replay=async()=>{const row=await records.get(request,requestId);if(row && row.signature!==signature) fail(409,'Settings requestId already used.');return row?.result;};
    if(!preview){const done=await replay();if(done)return done;}
    if(personal && (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion<0)) fail(400,'Supply the current preferences version.');
    if(input.expectedVersion!==undefined && input.expectedVersion!==(current?.revision ?? 0)) fail(409,'Configuration was changed by another publisher.');
    let settings,profileFoundations=current?.profileFoundations;
    if(op==='settings.restore') {
      if(!Number.isSafeInteger(input.revision)||input.revision<1) fail(400,'Invalid revision.');
      const historical=await records.get(pk,historyKey(input.revision));
      if(!historical) fail(404,'Revision not found.');
      settings=historical.settings;
      profileFoundations=historical.profileFoundations;
    } else {
      if(!plain(patch) || !Object.keys(patch).length) fail(400,'Invalid settings.');
      settings={...current?.settings};
      for(const [k,v] of Object.entries(patch)) {
        if(personal) {
          if (!preferenceKeys.includes(k) || (v!==null && (!valid[k](v) || !permits(limits,k,v)))) fail(403,'Preference is outside the owner’s permitted limits.');
        } else if((k==='companyPrinciples' || k==='xhighModelIds') && sk!=='company') {
          fail(400,'This setting must be published at company scope.');
        } else if(k==='modelCapabilities') {
          if (!dynamic || sk!=='company' || (v!==null && !validModelCapabilities(v))) fail(400,'Invalid company model capabilities.');
        } else if(k==='preferenceLimits') {
          if (sk!=='company' || (v!==null && !validateLimits(v))) fail(400,'Invalid company preference limits.');
        } else if(!Object.hasOwn(valid,k) || (v!==null && !valid[k](v))) fail(400,'Unsupported configuration value.');
        if(v===null) delete settings[k]; else settings[k]=v;
      }
      const needsXhigh=Object.entries(patch).some(([key,value])=>
        ((key==='reasoningEffort' || key.endsWith('ReasoningEffort')) && value==='xhigh') ||
        (key==='preferenceLimits' && value?.reasoningEffort?.includes('xhigh')));
      if(!dynamic && needsXhigh) {
        const company=sk==='company' ? {settings} : await records.get('settings','company');
        if(!enabledProfiles(company).length) fail(400,'Enable xhigh for a verified Bedrock profile first.');
      }
    }
    if(dynamic && !personal) {
      const changes=op==='settings.restore'?settings:patch;
      const changedIds=selectedModels(changes);
      if(changedIds.length || Object.keys(changes).some(k=>k==='modelCapabilities'||k==='reasoningEffort'||k.endsWith('ReasoningEffort'))) {
        const company=sk==='company' ? settings : (await records.get('settings','company'))?.settings;
        const [available,inherited]=await Promise.all([modelCatalog(),inheritedModel()]);
        const base=settings.modelId ?? inherited.id;
        const ids=new Set([base,...selectedModels(settings)]);
        const {models}=configuredCatalog(available,company?.modelCapabilities,ids,{...inherited.bindings,...profileFoundations});
        // Persist only declared foundation IDs. The owner may update adapter
        // settings independently at any later revision without rediscovery.
        profileFoundations=Object.fromEntries([...ids].flatMap(id=>{
          if(!isModel(id)) fail(400,'Enter a Bedrock model or inference profile ID.');
          const known=models.find(m=>m.id===id);
          if(known && !known.selectable && changedIds.includes(id))
            fail(400,known.reason||'Choose an employee-compatible Bedrock model.');
          const foundationId=known?.foundationId;
          return foundationId ? [[id,foundationId]] : [];
        }));
        for(const activity of ['',...inferenceActivities]) {
          const effort=settings[activity?activity+'ReasoningEffort':'reasoningEffort'];
          const model=activity ? settings[activity+'ModelId'] ?? base : base;
          if(effort && effort!=='default' && !bedrockCapabilities(model,profileFoundations[model],company?.modelCapabilities).efforts.includes(effort))
            fail(400,'Choose an effort supported by this model or use provider default.');
        }
      }
    }
    const revision=(current?.revision ?? 0)+1, value={settings,revision,at:new Date(now()).toISOString()};
    if(profileFoundations && Object.keys(profileFoundations).length) value.profileFoundations=profileFoundations;
    if(preview) {
      const ids=input.employeeIds;
      if(!Array.isArray(ids)||ids.length>8||ids.some(id=>typeof id!=='string'||id==='owner'))fail(400,'Preview up to eight employees at once.');
      const previews=await Promise.all(ids.map(async employeeId=>{
        const {result:before}=await resolve(actor,{employeeId});
        const {result:after}=await resolve(actor,{employeeId},false,{sk,...value,expectedVersion:input.expectedVersion});
        const changed=Object.keys(patch).filter(k=>k==='instructions'?fingerprint(before.instructions)!==fingerprint(after.instructions):
          JSON.stringify(before.settings[k])!==JSON.stringify(after.settings[k]));
        const routes=['message','mail','pulse'].flatMap(source=>[null,...inferenceActivities].map(activity=>{
          const previous=inferenceSettings(before,source,activity,true),next=inferenceSettings(after,source,activity,true);
          const different=previous.modelId!==next.modelId||previous.reasoningEffort!==next.reasoningEffort||previous.adapter!==next.adapter;
          return {source,activity,previous,next,different};
        }));
        return {employeeId,changed,routes};
      }));
      return {previews};
    }
    const result=personal?{preferences:settings,version:revision}:{settings,version:revision};
    // A clean assessment retains the live company/role row but drops history.
    // The first edit saves only that still-visible baseline, never deleted data.
    const baseline=[];
    if(current?.revision && (sk==='company'||sk.startsWith('role#')) && !await records.get(pk,historyKey(current.revision))) {
      baseline.push({pk,sk:historyKey(current.revision),expect:null,
        value:{revision:current.revision,settings:current.settings,...(current.profileFoundations && {profileFoundations:current.profileFoundations}),at:value.at,baseline:true}});
    }
    if(await records.transact([{pk:'settings',sk,expect:current?.version ?? null,value},...baseline,
      {pk,sk:historyKey(revision),expect:null,value},{pk:request,sk:requestId,expect:null,value:{signature,result}},
      ...eventRows(personal?'settings.preference_saved':'settings.published',{actor},requestId)])) return result;
    return (await replay()) ?? fail(409,'Retry after refreshing the settings.');
  }
  return {execute,effective,ownerSnapshot,readinessModelIds};
}
