import { validBedrockId } from '../src/bedrock-models.mjs';

const invoke = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'];
const allow = (Action, Resource, Condition) => ({ Effect: 'Allow', Action, Resource, ...(Condition && { Condition }) });

function requireField(condition, key) {
  if (!condition) throw new Error('Invalid hosted configuration: ' + key);
}

// Dynamic deployments discover model IDs at runtime. Never flatten the entire
// catalog into an environment variable or an inline IAM policy.
export function bedrockAccess(config) {
  const { account, region, bedrockModel, bedrockCatalog = false } = config;
  requireField(typeof bedrockCatalog === 'boolean', 'boolean bedrockCatalog');
  const base = 'arn:aws:bedrock:' + region + ':' + account + ':';
  const env = {
    PEROTTINO_BEDROCK_MODEL: bedrockModel,
    PEROTTINO_BEDROCK_MODELS: bedrockModel,
  };
  if (bedrockCatalog) {
    requireField(validBedrockId(bedrockModel), 'Bedrock model or inference profile ID');
    const profiles = [base + 'inference-profile/*', base + 'application-inference-profile/*'];
    const local = ['arn:aws:bedrock:' + region + '::foundation-model/*', ...profiles];
    return {
      env: { ...env, PEROTTINO_BEDROCK_CATALOG: '1' },
      worker: [
        allow(invoke, local),
        // Profile routing also authorizes the destination model. Require a
        // profile from this account and source Region to reach other Regions
        // or a global profile's Region-agnostic foundation-model ARN.
        allow(invoke, 'arn:aws:bedrock:*::foundation-model/*', {
          ArnLike: { 'bedrock:InferenceProfileArn': profiles },
        }),
        allow('bedrock:InvokeModel', base + 'project/default', { ArnLike: { 'bedrock:ModelArn': local } }),
      ],
    };
  }

  // Keep the original explicit grants when a deployment has not opted in.
  const models = [{ id: bedrockModel, resourceArns: config.bedrockResourceArns }, ...(config.additionalBedrockModels ?? [])];
  requireField(models.length <= 8 && new Set(models.map(m => m.id)).size === models.length, 'unique Bedrock models');
  const profiles = [], resources = [];
  for (const { id, resourceArns } of models) {
    requireField(typeof id === 'string' && /^(?:us|global)\.openai\.[a-z0-9.-]+$/.test(id), 'Codex Bedrock model');
    const p = base + 'inference-profile/' + id;
    requireField(Array.isArray(resourceArns) && resourceArns.includes(p) && new Set(resourceArns).size === resourceArns.length
      && resourceArns.length > 1 && resourceArns.every(arn => arn === p ||
        /^arn:aws:bedrock:[a-z]{2}-[a-z]+-\d+::foundation-model\/[a-z0-9.-]+$/.test(arn) && arn.endsWith('/' + id.slice(id.indexOf('.') + 1))),
      'exact inference profile and destination model ARNs');
    profiles.push(p);
    resources.push(...resourceArns);
  }
  return {
    env: { ...env, PEROTTINO_BEDROCK_MODELS: models.map(m => m.id).join(',') },
    worker: [
      allow(invoke, [...new Set(resources)]),
      allow('bedrock:InvokeModel', base + 'project/default', {
        ArnEquals: { 'bedrock:ModelArn': profiles.length === 1 ? profiles[0] : profiles },
      }),
    ],
  };
}
