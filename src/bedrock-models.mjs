// IDs only. No caller-supplied endpoint, ARN, region or credential is accepted.
export const validBedrockId=id=>typeof id==='string' && id.length<=128 &&
  (/^[a-z0-9][a-z0-9-]*\.[a-zA-Z0-9][a-zA-Z0-9_-]*(?:[.:][a-zA-Z0-9_-]+)*$/.test(id) || /^[a-z0-9]{12}$/.test(id));

// An adapter describes the wire contract we implement. Discovery can name a
// model, but cannot tell us which extensions or reasoning levels it accepts.
const levels=['low','medium','high'];
export const bedrockAdapters={
  converse:{label:'Converse · provider defaults',efforts:[]},
  responses:{label:'Bedrock Responses · native Codex',efforts:[...levels,'xhigh']},
  nova:{label:'Converse · Nova tools',efforts:[]},
  'nova-reasoning':{label:'Converse · Nova reasoning',efforts:levels},
  'claude-effort':{label:'Converse · Claude effort',efforts:levels},
  'claude-adaptive':{label:'Converse · Claude adaptive thinking',efforts:[...levels,'xhigh','max']},
};
const plain=value=>value && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype;
export function validCapabilities(id,value) {
  if(!validBedrockId(id) || !plain(value) || Object.keys(value).length!==2 ||
    typeof value.adapter!=='string' || !Object.hasOwn(bedrockAdapters,value.adapter) ||
    (value.adapter==='responses' && !id.includes('.'))) return false;
  const {efforts}=value;
  return Array.isArray(efforts) && efforts.length===new Set(efforts).size &&
    efforts.every(e=>bedrockAdapters[value.adapter].efforts.includes(e));
}
export const validModelCapabilities=map=>plain(map) && Object.entries(map).every(([id,value])=>validCapabilities(id,value));

// Compatibility defaults for existing deployments. Match complete foundation
// IDs only. Extend these mappings for a deployment via owner settings.
const defaults=new Map();
function register(adapter,prefix,versions,efforts=bedrockAdapters[adapter].efforts) {
  for(const version of versions) defaults.set(prefix+version,{adapter,efforts});
}
register('responses','openai.gpt-',[
  '5.4','5.5','5.6-luna','5.6-sol','5.6-terra','6-astra','6-luna','6-sol','6.1-sol','6.1-terra','6.2-astra','6.2-sol','6.3-astra',
]);
register('claude-adaptive','anthropic.claude-',['opus-4-6-v1','sonnet-4-6'],[...levels,'max']);
register('claude-adaptive','anthropic.claude-',[
  'opus-4-7','opus-4-8','opus-5','opus-5-5','sonnet-5','sonnet-5-5','haiku-5-5','fable-5','fable-5-1','fable-5-2',
]);
register('claude-effort','anthropic.claude-',['opus-4-5-20251101-v1:0']);
register('nova-reasoning','amazon.nova-',['2-lite-v1:0','2-lite-v1:0:256k']);
register('nova','amazon.nova-',['micro-v1:0','micro-v1:0:24k','micro-v1:0:128k','lite-v1:0','lite-v1:0:24k',
  'lite-v1:0:300k','pro-v1:0','pro-v1:0:24k','pro-v1:0:300k','premier-v1:0']);

// A profile's declared underlying model wins over its display ID. Regional
// prefixes are only a backwards-compatible fallback for pre-catalog settings.
export function bedrockCapabilities(id,foundationId,overrides={}) {
  const base=foundationId || (validBedrockId(id) && id.replace(/^(?:us|global|eu|apac)\./,''));
  const override=Object.hasOwn(overrides,id) ? overrides[id] : Object.hasOwn(overrides,base) ? overrides[base] : undefined;
  const known=defaults.get(base);
  const {adapter,efforts}=override ?? known ?? {adapter:'converse',efforts:[]};
  return {adapter,efforts:[...efforts],capabilitySource:override?'owner':known?'built-in':'unverified'};
}
export const nativeCodexModel=(id,capability=bedrockCapabilities(id))=>capability.adapter==='responses';
export const supportedEfforts=(id,capability=bedrockCapabilities(id))=>capability.efforts;

// Provider settings go on the signed request, never in the prompt.
export function reasoningFields(model,effort,capability=bedrockCapabilities(model)) {
  if (!effort || effort==='default') return;
  if (!capability.efforts.includes(effort)) throw new Error('Unsupported Bedrock reasoning effort.');
  if (capability.adapter==='claude-adaptive') return {thinking:{type:'adaptive'},output_config:{effort}};
  if (capability.adapter==='claude-effort') return {output_config:{effort}};
  if (capability.adapter==='nova-reasoning') return {reasoningConfig:{type:'enabled',maxReasoningEffort:effort}};
}

export function catalogModel(row,overrides) {
  const capability=bedrockCapabilities(row.id,row.foundationId,overrides);
  // Responses requires a named profile. An opaque application ID cannot
  // safely inherit this transport from the underlying model.
  const blocked=capability.adapter==='responses' && (row.kind==='application' || !row.id.includes('.'));
  return {...row,...capability,...(blocked && row.selectable && {
    selectable:false,reason:'Use the named inference profile for Responses',
  })};
}
