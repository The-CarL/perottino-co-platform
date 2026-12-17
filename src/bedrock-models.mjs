// IDs only. No caller-supplied endpoint, ARN, region or credential is accepted.
export const validBedrockId=id=>typeof id==='string' && id.length<=128 &&
  (/^[a-z0-9][a-z0-9-]*\.[a-zA-Z0-9][a-zA-Z0-9_-]*(?:[.:][a-zA-Z0-9_-]+)*$/.test(id) || /^[a-z0-9]{12}$/.test(id));
export const nativeCodexModel=id=>validBedrockId(id) && /^(?:(?:us|global|eu|apac)\.)?openai\.gpt-[0-9]/.test(id);

const levels=['low','medium','high'];
const adaptive=id=>/(?:^|\.)anthropic\.claude-(?:(?:sonnet|opus)-4-[6-9]|(?:sonnet|opus|fable|mythos)-5|haiku-5-5)(?:-|$)/.test(id);
const nova=id=>/(?:^|\.)amazon\.nova-2-lite-/.test(id);
export function supportedEfforts(id) {
  if (nativeCodexModel(id)) return [...levels,'xhigh'];
  if (adaptive(id)) {
    // Bedrock exposes max on the 4.6 adaptive models and adds xhigh on newer ones.
    return /-4-6(?:-|$)/.test(id) ? [...levels,'max'] : [...levels,'xhigh','max'];
  }
  if (nova(id) || /anthropic\.claude-opus-4-5-/.test(id)) return [...levels];
  return [];
}

// Provider settings go on the signed request, never in the prompt.
export function reasoningFields(model,effort) {
  if (!effort || effort==='default') return;
  if (!supportedEfforts(model).includes(effort)) throw new Error('Unsupported Bedrock reasoning effort.');
  if (adaptive(model)) return {thinking:{type:'adaptive'},output_config:{effort}};
  if (/anthropic\.claude-opus-4-5-/.test(model)) return {output_config:{effort}};
  if (nova(model)) return {reasoningConfig:{type:'enabled',maxReasoningEffort:effort}};
}
