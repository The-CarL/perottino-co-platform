// Read back the live identity configuration without signing up or listing users.
// The only stdout payload is the six public fields for one application.
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { identityPlan, read } from './synth.mjs';

const execute = promisify(execFile);
const check = (ok, message) => { if (!ok) throw new Error(message); };
async function readAws(region, service, operation, input, query) {
  try {
    const {stdout} = await execute('aws', [service,operation,'--region',region,
      '--cli-input-json',JSON.stringify(input),'--no-cli-pager','--output','json',
      '--cli-connect-timeout','5','--cli-read-timeout','10',...(query ? ['--query',query] : [])],
    { timeout:20_000 });
    return JSON.parse(stdout);
  } catch (error) {
    // Do not include an AWS response, config, or command line in diagnostics.
    const code = error.stderr?.match(/An error occurred \(([a-zA-Z0-9._-]+)\)/)?.[1];
    throw new Error('AWS read failed for ' + service + ' ' + operation + (code ? ' (' + code + ')' : ''));
  }
}

function matches(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length &&
    expected.every(item => actual.some(value => matches(value,item)));
  if (expected && typeof expected === 'object') return !!actual &&
    Object.entries(expected).every(([key,value]) => matches(actual[key],value));
  return actual === expected;
}
function requireSettings(actual, expected, what) {
  for (const [k,v] of Object.entries(expected)) check(matches(actual?.[k],v), what + '.' + k + ' differs from the plan.');
}
function tags(list) {
  return Object.fromEntries(list.map(({Key,Value}) => [Key,Value]));
}

export async function verifyIdentity(config, provenance, aws = readAws) {
  const {appLabel,pool,callbackPath,logoutPath,...settings} = config;
  const {account,region,domainPrefix,mfa='OPTIONAL'} = settings;
  const client = identityPlan('client',config,provenance);
  const directory = identityPlan('pool',settings,provenance);
  const inspect = (service,operation,input={},query) => aws(region,service,operation,input,query);
  const cognito = (operation,input,query) => inspect('cognito-idp',operation,input,query);
  check((await inspect('sts','get-caller-identity')).Account === account, 'Incorrect AWS account.');

  async function outputs(plan) {
    const {stackName} = plan;
    const {Stacks} = await inspect('cloudformation','describe-stacks',{StackName:stackName});
    const stack = Stacks?.[0];
    const expectedTags = tags(plan.stackTags);
    check(stack?.StackId?.startsWith('arn:aws:cloudformation:' + region + ':' + account + ':stack/' + stackName + '/') &&
      ['CREATE_COMPLETE','UPDATE_COMPLETE'].includes(stack.StackStatus),
    'Wrong stack or deployment incomplete for ' + stackName);
    requireSettings(tags(stack.Tags || []),{'factory:s':expectedTags['factory:s'],
      'perottino:purpose':expectedTags['perottino:purpose']},stackName);
    return Object.fromEntries((stack.Outputs || []).map(({OutputKey,OutputValue}) => [OutputKey,OutputValue]));
  }
  const livePool = await outputs(directory);
  for (const k of Object.keys(directory.template.Outputs)) check(livePool[k] === pool[k], 'Stale pool output ' + k);
  const liveClient = await outputs(client);
  const {UserPoolId} = pool;
  const {ClientId} = liveClient;
  check(typeof ClientId === 'string' && /^[a-zA-Z0-9]{1,128}$/.test(ClientId), 'Missing Cognito app client ID.');
  const result = Object.fromEntries(Object.entries(client.template.Outputs)
    .map(([k,{Value}]) => [k,k === 'ClientId' ? ClientId : Value]));
  requireSettings(liveClient,result,'Application outputs');

  const {UserPool} = await cognito('describe-user-pool',{UserPoolId});
  const {UserPoolName, UserPoolTags, Schema, EnabledMfas, ...poolSettings} = directory.template.Resources.CustomerPool.Properties;
  requireSettings(UserPool,{Id:UserPoolId,Arn:pool.UserPoolArn,Name:UserPoolName,Domain:domainPrefix,
    UserPoolTags:{'factory:s':UserPoolTags['factory:s'],'perottino:purpose':'customer-identity'},
    ...poolSettings},'User pool');
  check(UserPool.SchemaAttributes?.some(a => matches(a,Schema[0])), 'Missing required, mutable email attribute.');
  check(!UserPool.EmailConfigurationFailure, 'Cognito reports an email configuration error.');
  const mfaConfig = await cognito('get-user-pool-mfa-config',{UserPoolId});
  check(mfaConfig.MfaConfiguration === mfa && (mfa === 'OFF' || mfaConfig.SoftwareTokenMfaConfiguration?.Enabled),
    'Authenticator MFA configuration differs from the plan.');
  const {DomainDescription} = await cognito('describe-user-pool-domain',{Domain:domainPrefix});
  requireSettings(DomainDescription,{UserPoolId,AWSAccountId:account,Domain:domainPrefix,
    ManagedLoginVersion:2,Status:'ACTIVE'},'Managed login domain');

  const {UserPoolClient} = await cognito('describe-user-pool-client',{UserPoolId,ClientId});
  const {GenerateSecret,...webSettings} = client.template.Resources.WebClient.Properties;
  check(!UserPoolClient?.ClientSecret && !UserPoolClient?.ClientSecretArn, 'Client must be public.');
  requireSettings(UserPoolClient,{ClientId,...webSettings},'App client');
  const {ManagedLoginBranding} = await cognito('describe-managed-login-branding-by-client',
    {UserPoolId,ClientId,ReturnMergedResources:false});
  check(ManagedLoginBranding?.UserPoolId === UserPoolId && ManagedLoginBranding.ManagedLoginBrandingId,
    'Managed login branding is missing.');
  if (result.GoogleEnabled === 'true') {
    // This operation returns provider details by default. Keep them out of the process.
    const provider = await cognito('describe-identity-provider',{UserPoolId,ProviderName:'Google'},
      'IdentityProvider.{UserPoolId:UserPoolId,ProviderType:ProviderType,AttributeMapping:AttributeMapping}');
    requireSettings(provider,{UserPoolId,ProviderType:'Google',AttributeMapping:{email:'email',email_verified:'email_verified'}},
      'Google provider');
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw Error('Usage: node infra/cognito/verify.mjs client.json provenance.json');
    console.log(JSON.stringify(await verifyIdentity(read(process.argv[2]),read(process.argv[3])),null,2));
  } catch (e) {
    console.error(e instanceof SyntaxError ? 'Invalid private JSON input.' : e.message);
    process.exitCode = 1;
  }
}
