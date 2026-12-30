import test from 'node:test';
import assert from 'node:assert/strict';
import { identityPlan, read } from '../infra/cognito/synth.mjs';
import { verifyIdentity } from '../infra/cognito/verify.mjs';

const provenance = read(new URL('../infra/example-provenance.json',import.meta.url));
const scope = provenance.tags['factory:project-id'] + '-example';
const settings = {account:'123456789012',region:'us-east-1',domainPrefix:'demo-company-identity',
  projectDomain:'apps.company.example',factoryScopedNames:true};
const googleSecretArn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:/example/google-abcdef';
const id = 'us-east-1_Directory1';
const origin = 'https://demo-company-identity.auth.us-east-1.amazoncognito.com';
const pool = {Installation:scope,ProjectDomain:settings.projectDomain,UserPoolId:id,
  UserPoolArn:'arn:aws:cognito-idp:us-east-1:123456789012:userpool/' + id,
  Issuer:'https://cognito-idp.us-east-1.amazonaws.com/' + id,
  LoginOrigin:origin,GoogleRedirectUri:origin + '/oauth2/idpresponse',GoogleEnabled:'false'};
const config = {...settings,appLabel:'game',pool};
const plan = (kind,input) => identityPlan(kind,input,provenance);
const game = {ClientId:'webclient123',Issuer:pool.Issuer,LoginOrigin:origin,
  CallbackUrl:'https://game.apps.company.example/auth/callback',LogoutUrl:'https://game.apps.company.example/',
  GoogleEnabled:'false'};

test('customer identity survives run resets and supports public registration, verification and recovery', () => {
  const {template,stackName,stackTags} = plan('pool',settings);
  assert.equal(stackName,'factory-' + scope + '-r-customer-identity');
  assert.deepEqual(Object.keys(template.Resources),['CustomerPool','LoginDomain']);
  const {CustomerPool,LoginDomain} = template.Resources;
  assert.equal(CustomerPool.DeletionPolicy,'Retain');
  assert.equal(CustomerPool.UpdateReplacePolicy,'Retain');
  const p = CustomerPool.Properties;
  assert.equal(p.DeletionProtection,'ACTIVE');
  assert.equal(p.UserPoolTags['perottino:purpose'],'customer-identity');
  assert.deepEqual(Object.fromEntries(stackTags.map(t => [t.Key,t.Value])),p.UserPoolTags);
  assert.ok(!('perottino:assessment' in p.UserPoolTags));
  assert.equal(p.AdminCreateUserConfig.AllowAdminCreateUserOnly,false);
  assert.equal(p.UsernameConfiguration.CaseSensitive,false);
  assert.deepEqual(p.UsernameAttributes,['email']);
  assert.deepEqual(p.Schema,[{Name:'email',AttributeDataType:'String',Required:true,Mutable:true}]);
  assert.deepEqual(p.AutoVerifiedAttributes,['email']);
  assert.deepEqual(p.UserAttributeUpdateSettings.AttributesRequireVerificationBeforeUpdate,['email']);
  assert.equal(p.VerificationMessageTemplate.DefaultEmailOption,'CONFIRM_WITH_CODE');
  assert.equal(p.EmailConfiguration.EmailSendingAccount,'COGNITO_DEFAULT');
  assert.deepEqual(p.AccountRecoverySetting.RecoveryMechanisms,[{Name:'verified_email',Priority:1}]);
  assert.equal(p.Policies.PasswordPolicy.MinimumLength,12);
  assert.equal(p.MfaConfiguration,'OPTIONAL');
  assert.deepEqual(p.EnabledMfas,['SOFTWARE_TOKEN_MFA']);
  assert.equal(p.UserPoolTier,'ESSENTIALS');
  assert.equal(p.IssuerConfiguration.Type,'ORIGINAL');
  assert.deepEqual(LoginDomain.Properties,{UserPoolId:{Ref:'CustomerPool'},Domain:settings.domainPrefix,ManagedLoginVersion:2});
  assert.deepEqual(Object.keys(template.Outputs).sort(),Object.keys(pool).sort());
  assert.equal(template.Outputs.GoogleEnabled.Value,'false');
  assert.equal(template.Outputs.LoginOrigin.Value,origin);
  assert.equal(template.Outputs.GoogleRedirectUri.Value,pool.GoogleRedirectUri);
  for (const mfa of ['ON','OFF']) {
    const props = plan('pool',{...settings,mfa}).template.Resources.CustomerPool.Properties;
    assert.equal(props.MfaConfiguration,mfa);
    assert.deepEqual(props.EnabledMfas,mfa === 'OFF' ? undefined : ['SOFTWARE_TOKEN_MFA']);
  }
});

test('each app has an unshared public client, code flow, exact redirects and managed login branding', () => {
  const {stackName,template} = plan('client',config);
  assert.deepEqual(Object.keys(template.Resources),['WebClient','LoginBranding']);
  const props = template.Resources.WebClient.Properties;
  assert.equal(props.UserPoolId,id);
  assert.equal(props.GenerateSecret,false);
  assert.equal(props.AllowedOAuthFlowsUserPoolClient,true);
  assert.deepEqual(props.AllowedOAuthFlows,['code']);
  assert.deepEqual(props.AllowedOAuthScopes,['openid','email']);
  assert.deepEqual(props.SupportedIdentityProviders,['COGNITO']);
  assert.deepEqual(props.CallbackURLs,[game.CallbackUrl]);
  assert.equal(props.DefaultRedirectURI,game.CallbackUrl);
  assert.deepEqual(props.LogoutURLs,[game.LogoutUrl]);
  assert.deepEqual(props.WriteAttributes,['email']);
  assert.equal(props.EnableTokenRevocation,true);
  assert.equal(props.PreventUserExistenceErrors,'ENABLED');
  assert.equal(props.RefreshTokenRotation.Feature,'ENABLED');
  assert.ok(!props.ExplicitAuthFlows.includes('ALLOW_REFRESH_TOKEN_AUTH'));
  assert.deepEqual(template.Resources.LoginBranding.Properties,
    {UserPoolId:id,ClientId:{Ref:'WebClient'},UseCognitoProvidedValues:true});
  assert.deepEqual(Object.keys(template.Outputs).sort(),Object.keys(game).sort());
  const second = plan('client',{...config,appLabel:'game-2'});
  assert.notEqual(stackName,second.stackName);
  assert.deepEqual(second.template.Resources.WebClient.Properties.CallbackURLs,
    ['https://game-2.apps.company.example/auth/callback']);
});

test('Google uses only an operator-held Secrets Manager reference and must be present on the pool', () => {
  const secret = plan('google-secret',settings).template.Resources.GoogleCredentials;
  assert.equal(secret.DeletionPolicy,'Retain');
  assert.equal(secret.Properties.SecretString,undefined);
  assert.equal(secret.Properties.GenerateSecretString,undefined);
  const google = plan('pool',{...settings,googleSecretArn}).template;
  const provider = google.Resources.Google.Properties;
  assert.equal(google.Outputs.GoogleEnabled.Value,'true');
  assert.equal(provider.ProviderType,'Google');
  assert.deepEqual(provider.ProviderDetails,{
    client_id:'{{resolve:secretsmanager:' + googleSecretArn + ':SecretString:clientId}}',
    client_secret:'{{resolve:secretsmanager:' + googleSecretArn + ':SecretString:clientSecret}}',
    authorize_scopes:'openid email profile'});
  assert.equal(provider.AttributeMapping.email_verified,'email_verified');
  assert.ok(!JSON.stringify(google.Outputs).includes('secretsmanager'));
  assert.throws(() => plan('client',{...config,googleSecretArn}),/do not match/);
  const web = plan('client',{...config,pool:{...pool,GoogleEnabled:'true'}}).template;
  assert.deepEqual(web.Resources.WebClient.Properties.SupportedIdentityProviders,['COGNITO','Google']);
  assert.ok(!JSON.stringify(web).includes('secretsmanager'));
});

test('synthesis rejects malformed names, literal credentials, unapproved redirects and mismatched installations', () => {
  for (const patch of [
    {account:'123'},{region:'us-east-1/'},{domainPrefix:'aws-login'},{domainPrefix:'x.y'},
    {projectDomain:'company.example'},{projectDomain:'apps.example.com:443'},
    {mfa:'SMS'},{clientSecret:'redacted'},{googleSecretArn:'redacted'},
    {googleSecretArn:googleSecretArn.replace('123456789012','234567890123')},
    {googleSecretArn:googleSecretArn.replace('us-east-1','us-east-2')},
    {googleSecretArn:googleSecretArn + ':SecretString:clientId'},
  ]) assert.throws(() => plan('pool',{...settings,...patch}));
  for (const appLabel of ['*.foo','*','www.invalid','https://foo','other/landing','@company','game?',null])
    assert.throws(() => plan('client',{...config,appLabel}));
  assert.throws(() => plan('client',{...config,callback:'https://external.example'}));
  for (const field of Object.keys(pool))
    assert.throws(() => plan('client',{...config,pool:{...pool,[field]:'invalid'}}),/do not match/);
});

function deployment(withGoogle=false) {
  const input = {...config,pool:{...pool,GoogleEnabled:String(withGoogle)}};
  const poolPlan = plan('pool',withGoogle ? {...settings,googleSecretArn} : settings);
  const webPlan = plan('client',input);
  const out = {...game,GoogleEnabled:String(withGoogle)};
  function stack({stackName,stackTags},values) {
    return {StackStatus:'UPDATE_COMPLETE',StackId:'arn:aws:cloudformation:us-east-1:123456789012:stack/' + stackName + '/uuid',
      Tags:stackTags,Outputs:Object.entries(values).map(([OutputKey,OutputValue]) => ({OutputKey,OutputValue}))};
  }
  const {UserPoolName,Schema,EnabledMfas,...poolProps} = poolPlan.template.Resources.CustomerPool.Properties;
  const {GenerateSecret,...clientProps} = webPlan.template.Resources.WebClient.Properties;
  const db = {
    stacks:{
      [poolPlan.stackName]:stack(poolPlan,input.pool),
      [webPlan.stackName]:stack(webPlan,{...out,UnknownField:'must-never-be-published'}),
    },
    'get-caller-identity':{Account:settings.account},
    'describe-user-pool':{UserPool:{...poolProps,Id:id,Arn:pool.UserPoolArn,Name:UserPoolName,
      SchemaAttributes:Schema,Domain:settings.domainPrefix}},
    'get-user-pool-mfa-config':{MfaConfiguration:'OPTIONAL',SoftwareTokenMfaConfiguration:{Enabled:true}},
    'describe-user-pool-domain':{DomainDescription:{UserPoolId:id,AWSAccountId:settings.account,Domain:settings.domainPrefix,
      ManagedLoginVersion:2,Status:'ACTIVE'}},
    'describe-user-pool-client':{UserPoolClient:{...clientProps,ClientId:out.ClientId}},
    'describe-managed-login-branding-by-client':{ManagedLoginBranding:{UserPoolId:id,ManagedLoginBrandingId:'id'}},
    'describe-identity-provider':{UserPoolId:id,ProviderType:'Google',AttributeMapping:{email:'email',email_verified:'email_verified'}},
  };
  const ops = [];
  async function aws(region,service,operation,params,query) {
    assert.equal(region,settings.region);
    ops.push(operation);
    if (operation === 'describe-stacks') return {Stacks:[db.stacks[params.StackName]]};
    assert.ok(Object.hasOwn(db,operation));
    if (operation === 'describe-identity-provider') {
      assert.match(query,/AttributeMapping/);
      assert.doesNotMatch(query,/ProviderDetails/);
    }
    return db[operation];
  }
  return {input,out,ops,db,aws};
}

test('operator verification reads the deployed configuration and releases only specific public fields', async () => {
  for (const google of [false,true]) {
    const {input,out,ops,db,aws} = deployment(google);
    db['describe-user-pool-client'].UserPoolClient.AllowedOAuthScopes.reverse();
    assert.deepEqual(await verifyIdentity(input,provenance,aws),out);
    assert.equal(ops.includes('describe-identity-provider'),google);
  }
});

test('verification fails closed on drift before handing off anything to an app', async () => {
  for (const mutate of [
    db => { db['get-caller-identity'].Account = '999999999999'; },
    db => { Object.values(db.stacks)[0].StackStatus = 'ROLLBACK_COMPLETE'; },
    db => { Object.values(db.stacks)[1].Tags = []; },
    db => { Object.values(db.stacks)[0].Outputs[0].OutputValue = 'other'; },
    db => { db['describe-user-pool'].UserPool.AdminCreateUserConfig.AllowAdminCreateUserOnly = true; },
    db => { db['describe-user-pool'].UserPool.EmailConfigurationFailure = 'failure'; },
    db => { db['get-user-pool-mfa-config'].SoftwareTokenMfaConfiguration.Enabled = false; },
    db => { db['describe-user-pool-domain'].DomainDescription.Status = 'UPDATING'; },
    db => { db['describe-user-pool-client'].UserPoolClient.ClientSecret = 'must-never-be-published'; },
    db => { db['describe-user-pool-client'].UserPoolClient.CallbackURLs.push('https://outside.example'); },
    db => { db['describe-user-pool-client'].UserPoolClient.LogoutURLs = []; },
    db => { db['describe-user-pool-client'].UserPoolClient.AllowedOAuthFlows.push('implicit'); },
    db => { db['describe-managed-login-branding-by-client'] = {}; },
    db => { db['describe-identity-provider'].AttributeMapping = {}; },
  ]) {
    const {input,db,aws} = deployment(true);
    mutate(db);
    await assert.rejects(verifyIdentity(input,provenance,aws),e => !e.message.includes('must-never-be-published'));
  }
});

test('product-defined paths survive live output validation and still match the exact registered routes', async () => {
  const {input,out,db,aws} = deployment();
  const custom = {...input,callbackPath:'/oidc/return/',logoutPath:'/desk'};
  const origin = 'https://game.apps.company.example';
  const expected = {...out,CallbackUrl:origin + custom.callbackPath,LogoutUrl:origin + custom.logoutPath};
  const client = plan('client',custom);
  const properties = client.template.Resources.WebClient.Properties;
  assert.deepEqual(properties.CallbackURLs,[expected.CallbackUrl]);
  assert.deepEqual(properties.LogoutURLs,[expected.LogoutUrl]);
  await assert.rejects(verifyIdentity(custom,provenance,aws),/outputs/);
  db.stacks[client.stackName].Outputs = Object.entries(expected).map(([OutputKey,OutputValue])=>({OutputKey,OutputValue}));
  await assert.rejects(verifyIdentity(custom,provenance,aws),/App client/);
  Object.assign(db['describe-user-pool-client'].UserPoolClient, {
    DefaultRedirectURI:expected.CallbackUrl,CallbackURLs:[expected.CallbackUrl],LogoutURLs:[expected.LogoutUrl],
  });
  assert.deepEqual(await verifyIdentity(custom,provenance,aws),expected);
  for (const path of [null,'','.','../other','/../other','/path/./','//other','/return#frag','/?next','/*',
    '/return%2F','/path//','/a\\b','/a\n','https://other.example/path']) {
    for (const key of ['callbackPath','logoutPath']) assert.throws(()=>plan('client',{...custom,[key]:path}));
  }
  assert.throws(()=>plan('client',{...custom,logoutPath:custom.callbackPath}));
});
