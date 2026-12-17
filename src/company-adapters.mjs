import {costExplorerReport,localCostReport} from './company-costs.mjs';
import {brokerDocumentReader} from './agentcore-browser.mjs';
import {hostedPaymentSlots,localPaymentSlots} from './payment-slots.mjs';
import {join} from 'node:path';
import {localBlobs,s3Blobs} from './company-files.mjs';
import {createRemoteProjectGit} from './project-git.mjs';
import {createLocalProjectGit} from './project-git-local.mjs';
import {createLocalMailTransport} from './company-mail-outbox.mjs';
import { rateCardFor } from './model-rates.mjs';
function configuration(env) {
  const modelIds=(env.PEROTTINO_BEDROCK_MODELS ?? env.PEROTTINO_BEDROCK_MODEL ?? 'us.openai.gpt-6-sol').split(',');
  const profiles=JSON.parse(env.PEROTTINO_BROWSER_PROFILES ?? '[]');
  const dynamic=env.PEROTTINO_BEDROCK_CATALOG==='1';
  const base={modelIds,profiles,rateCard:rateCardFor(modelIds,env.PEROTTINO_MODEL_RATES && JSON.parse(env.PEROTTINO_MODEL_RATES),dynamic)};
  if(!dynamic) return base;
  let catalog;
  return {...base,modelCatalog:async()=>{
    const {createBedrockCatalog}=await import('./bedrock-catalog.mjs');
    catalog ??= createBedrockCatalog({region:env.AWS_REGION||'us-east-1',defaultId:modelIds[0],configured:modelIds});
    return catalog();
  }};
}
function browserAdapter(config,makeProvider,readDocument) {
  let provider;
  return args=>({async execute(actor,op,input) {
    if (op==='browser.document' && readDocument) return readDocument({records:args.records,actor,input});
    const {createManagedBrowser}=await import('./company-browser.mjs');
    provider ??= Promise.resolve(makeProvider());
    try {return await createManagedBrowser({...args,profiles:config.profiles,provider:await provider}).execute(actor,op,input);}
    catch(error){if(!await provider.catch(()=>null))provider=undefined;throw error;}
  }});
}
export function hostedAdapters(env=process.env) {
  const config=configuration(env);
  const region = env.AWS_REGION, scope = env.PEROTTINO_SCOPE;
  if (/^[a-z]{2}-[a-z0-9-]+-\d+$/.test(region) && /^[a-z0-9-]{1,80}$/.test(scope)) {
    const aws = 'https://' + region + '.console.aws.amazon.com';
    const cw = aws + '/cloudwatch/home?region=' + region;
    // Releases before explicit resource bindings used this namespace.
    const legacyPrefix = 'factory-' + scope + '-r-';
    const logGroup = env.PEROTTINO_COMPANY_LOG_GROUP ?? '/factory/' + scope + '/events';
    const dashboard = env.PEROTTINO_OPERATIONS_DASHBOARD ?? legacyPrefix + region + '-operations';
    const cluster = env.PEROTTINO_CLUSTER_ARN?.split('/').at(-1) ?? legacyPrefix + 'employees';
    config.observability = {
      logs: cw + '#logsV2:log-groups/log-group/' + encodeURIComponent(encodeURIComponent(logGroup)).replaceAll('%', '$'),
      dashboard: cw + '#dashboards/dashboard/' + encodeURIComponent(dashboard),
      ecs: aws + '/ecs/v2/clusters/' + encodeURIComponent(cluster) + '/tasks?region=' + region,
    };
  }
  // Only the employee API receives the application policy and validates service attachments.
  if (env.PEROTTINO_PROJECT_ROLE_POLICY_ARN) {
    let roles,ecs,mapping;
    config.projectRoles=async input=>{
      const {createProjectRoles}=await import('./project-roles.mjs');
      roles ??= createProjectRoles(env);
      return roles(input);
    };
    config.projectEcs=async input=>{
      const {createProjectEcs}=await import('./project-ecs.mjs');
      ecs ??= createProjectEcs(env);
      return ecs(input);
    };
    config.projectMapping=async input=>{
      const {createProjectMapping}=await import('./project-mapping.mjs');
      mapping ??= createProjectMapping(env);
      return mapping(input);
    };
  }
  return {...config,nativeAuthoring:true,costReport:costExplorerReport({scope:env.PEROTTINO_SCOPE,account:env.PEROTTINO_COST_ACCOUNT}),paymentSlots:env.PEROTTINO_SCOPE && env.AWS_REGION ? hostedPaymentSlots({scope:env.PEROTTINO_SCOPE,region:env.AWS_REGION,label:env.PEROTTINO_PAYMENT_SLOT_LABEL}) : null,
    blobs:env.PEROTTINO_FILES_BUCKET && s3Blobs(env.PEROTTINO_FILES_BUCKET),
    git:createRemoteProjectGit({functionName:env.PEROTTINO_PROJECTS_GIT_ARN}),
    mail:{domain:env.PEROTTINO_MAIL_DOMAIN ?? 'company.invalid',externalEnabled:env.PEROTTINO_MAIL_OUTBOUND==='1'},
    browser:browserAdapter(config,async()=>{const {agentCoreInteractiveBrowser}=await import('./interactive-browser.mjs');
      return agentCoreInteractiveBrowser({region:env.AWS_REGION,browserIdentifier:'aws.browser.v1'});},args=>brokerDocumentReader({...args,region:env.AWS_REGION})),
  };
}

export function localAdapters({dataDir,nativeWorkspace=false,env=process.env}) {
  const config=configuration(env);
  return {...config,nativeAuthoring:nativeWorkspace,costReport:localCostReport(),paymentSlots:localPaymentSlots(join(dataDir,'payment-enrollments')),
    blobs:localBlobs(join(dataDir,'corporate-files')),git:createLocalProjectGit({directory:join(dataDir,'projects.git')}),
    mail:{domain:env.PEROTTINO_MAIL_DOMAIN || 'company.invalid',externalEnabled:true},mailTransport:records=>createLocalMailTransport({records}),
    browser:browserAdapter(config,async()=>{const {localInteractiveBrowser}=await import('./interactive-browser.mjs');return localInteractiveBrowser({dataDir});}),
  };
}
