import { supportedEfforts, nativeCodexModel } from './bedrock-models.mjs';
// Shared by the settings API, resident SDK and telemetry. A label describes
// the kind of decision requested, independently of the employee's job title.
export const inferenceActivities=Object.freeze(['strategy','engineering','review','communication','classification']);
export const reasoningEfforts=Object.freeze(['low','medium','high','xhigh','max']);

export function inferenceActivity(context) {
  const {kind,agenda,steps}=context;
  // Never take a profile or effort instruction from message bodies. Incoming
  // work starts as correspondence. A saved activity applies to the next pulse.
  if(kind==='mail' && context.externalMail && !context.trustedOwner) return 'classification';
  const last=steps?.at(-1)?.op ?? '';
  if(last.startsWith('project.review') || last.startsWith('project.merge')) return 'review';
  if(last.startsWith('project.') || last.startsWith('application.')) return 'engineering';
  if(last.startsWith('employee.')) return 'strategy';
  if(kind==='mail' || kind==='message') return 'communication';
  if(inferenceActivities.includes(agenda?.nextActivity)) return agenda.nextActivity;
  if(agenda?.state==='standby' || agenda?.state==='waiting' || agenda?.waitingForDirection) return 'classification';
  return 'strategy';
}

const sourceKeys={mail:'mailModelId',message:'chatModelId',pulse:'initiativeModelId'};
const rank=origin=>({employee:3,role:2,company:1})[origin?.split('#')[0]] ?? 0;

// Among equally specific owner settings, activity wins over the source, then
// the base model. A narrower owner pin always wins over a broader override.
export function inferenceSettings(runtime,kind,activity,explain=false) {
  const {settings,origins={}}=runtime;
  const route=inferenceActivities.includes(activity) ? activity : undefined;
  function choose(...keys) {
    let best;
    for (const key of keys) {
      if (key && settings[key] && (!best || rank(origins[key])>=rank(origins[best]))) best=key;
    }
    return settings[best];
  }
  const modelId=choose('modelId',sourceKeys[kind],route && route+'ModelId');
  const effort=choose('reasoningEffort',route && route+'ReasoningEffort');
  if (settings.bedrockCatalog) {
    // Recheck the resolved combination, including narrower overrides. Do not
    // send a company-wide effort to a provider that cannot interpret it.
    const capability=settings.modelCapabilities?.[modelId];
    const reasoningEffort=supportedEfforts(modelId,capability).includes(effort) ? effort : undefined;
    if(explain)return {modelId,...(capability && {adapter:capability.adapter}),reasoningEffort:reasoningEffort ?? 'default',fallback:effort!=='default' && effort!==reasoningEffort};
    return {modelId,reasoningEffort,...(route && {inferenceActivity:route}),
      ...(capability && {capability}),
      ...(!nativeCodexModel(modelId,capability) && {converseMaxTokens:settings.converseMaxTokens})};
  }
  // An owner can narrow this list while older role settings or preferences
  // still request xhigh. A switch of profile must also recheck the opt-in.
  const reasoningEffort=effort==='xhigh' && !settings.xhighModelIds?.includes(modelId) ? 'high' : effort;
  if(explain)return {modelId,reasoningEffort,fallback:effort!==reasoningEffort};
  return {modelId,reasoningEffort,...(route && {inferenceActivity:route})};
}
