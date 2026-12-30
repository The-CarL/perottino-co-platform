import { BedrockClient, ListFoundationModelsCommand, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock';
import { catalogModel, validBedrockId } from './bedrock-models.mjs';

// Metadata is discovery, not proof of subscription, quota or tool support.
// Prefer the profile when a base identifier cannot be invoked on demand.
function incompatible(model) {
  if (!model) return;
  if (!model.inputModalities?.includes('TEXT') || !model.outputModalities?.includes('TEXT') ||
      /(?:rerank|embed|safeguard|sonic|guardrail)/i.test(model.modelId))
    return 'Not a text conversation model';
  if (model.modelLifecycle?.status==='EOL') return 'Retired by Bedrock';
}

export function buildCatalog({region,defaultId,foundations,profiles,configured=[]}) {
  const rows=new Map();
  const byId=new Map((foundations ?? []).map(m=>[m.modelId,m]));
  function add(id,kind,name,provider,reason,foundationId) {
    if (!validBedrockId(id) || rows.has(id)) return;
    rows.set(id,catalogModel({id,kind,name:name||id,provider:provider||'Bedrock',selectable:!reason,
      ...(reason && {reason}),...(foundationId && {foundationId})}));
  }
  for(const item of profiles ?? []) {
    // A cross-region profile can list the same foundation in several
    // regions. Do not pick an arbitrary contract for mixed destinations.
    const ids=new Set((item.models ?? []).map(m=>m.modelArn?.split('/').at(-1)).filter(validBedrockId));
    const foundationId=ids.size===1 ? [...ids][0] : undefined;
    const linked=byId.get(foundationId);
    const reason=item.status!=='ACTIVE'?'Inactive inference profile':
      ids.size>1?'Profile targets multiple foundation models':incompatible(linked);
    add(item.inferenceProfileId,item.type==='APPLICATION'?'application':'profile',
      item.inferenceProfileName,linked?.providerName,reason,foundationId);
  }
  for(const m of byId.values()) {
    const reason=incompatible(m) ?? (m.inferenceTypesSupported?.includes('ON_DEMAND')?undefined:
      m.inferenceTypesSupported?.includes('INFERENCE_PROFILE')?'Choose a regional or global inference profile':'Requires provisioned capacity');
    add(m.modelId,'foundation',m.modelName,m.providerName,reason);
  }
  for(const id of [defaultId,...configured]) add(id,'configured',id);
  return {region,defaultId,models:[...rows.values()].sort((a,b)=>a.provider.localeCompare(b.provider)||a.id.localeCompare(b.id)),
    status:foundations && profiles?'ready':foundations || profiles?'partial':'unavailable'};
}

// Called only for owner discovery and publishing model changes. Never block an
// employee on a catalog refresh. Expire degraded results quickly after outages.
export function createBedrockCatalog({region,defaultId,configured,client,now=Date.now}) {
  let expires=0, inFlight;
  async function load() {
    client??=new BedrockClient({region,maxAttempts:2});
    const options={abortSignal:AbortSignal.timeout(7500)};
    const listProfiles=async()=>{
      const rows=[], seen=new Set();
      let nextToken;
      do {
        const page=await client.send(new ListInferenceProfilesCommand({nextToken}),options);
        rows.push(...(page.inferenceProfileSummaries??[]));
        nextToken=page.nextToken;
        if(nextToken && seen.has(nextToken)) throw new Error('Repeated catalog page.');
        seen.add(nextToken);
      } while(nextToken);
      return rows;
    };
    const [foundations,profiles]=await Promise.allSettled([
      client.send(new ListFoundationModelsCommand({}),options),listProfiles()]);
    const result=buildCatalog({region,defaultId,configured,
      foundations:foundations.value?.modelSummaries,profiles:profiles.value});
    expires=now()+(result.status==='ready'?300_000:15_000);
    return result;
  }
  return ()=>{
    if(!inFlight || now()>=expires) {
      expires=Infinity;
      inFlight=load().catch(error=>{expires=0;throw error;});
    }
    return inFlight;
  };
}
