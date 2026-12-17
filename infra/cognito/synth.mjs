// The pool and the clients have different lifetimes. Only the operator deploys
// these stacks. The fixed client output is safe for the corresponding web app.
import { readFileSync } from 'node:fs';
import { redirectUrl } from '../../src/product-outputs.mjs';
import { pathToFileURL } from 'node:url';
import { resourceTags } from '../foundation.mjs';
import { infrastructureNames } from '../naming.mjs';

const requireThat = (ok, message) => { if (!ok) throw new Error(message); };
const label = value => typeof value === 'string' && value.length <= 63 &&
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value);
const commercialRegion = /^(us|ca|eu|me|ap|sa|af|il|mx)-[a-z]+-\d+$/;
const keys = ['account','region','domainPrefix','projectDomain','resourceNamePrefix',
  'factoryScopedNames','googleSecretArn','mfa'];
const retain = { DeletionPolicy:'Retain', UpdateReplacePolicy:'Retain' };
const output = values => Object.fromEntries(Object.entries(values).map(([k,Value]) => [k,{ Value }]));

function validate(kind, config) {
  requireThat(['pool','client','google-secret'].includes(kind), 'Use pool, client or google-secret.');
  const fields = kind === 'client' ? [...keys,'pool','appLabel','callbackPath','logoutPath'] : keys;
  requireThat(config && typeof config === 'object' && !Array.isArray(config) &&
    Object.keys(config).every(k => fields.includes(k)), 'Unexpected identity setting. Never pass literal credentials.');
  const {account,region,domainPrefix,projectDomain,googleSecretArn,mfa='OPTIONAL'} = config;
  requireThat(typeof account === 'string' && /^\d{12}$/.test(account) &&
    typeof region === 'string' && commercialRegion.test(region), 'Specify the account and commercial AWS region.');
  requireThat(label(domainPrefix) && !/amazon|cognito|aws/.test(domainPrefix),
    'Choose a unique, stable Cognito prefix without reserved brand names.');
  requireThat(typeof projectDomain === 'string' && projectDomain.length < 252 && projectDomain.startsWith('apps.') &&
    /\.[a-z]{2,63}$/.test(projectDomain) && projectDomain.split('.').every(label),
  'Use the delegated apps subdomain only.');
  requireThat(['OPTIONAL','ON','OFF'].includes(mfa), 'Use OPTIONAL, ON or OFF for authenticator MFA.');
  if (googleSecretArn !== undefined) {
    const prefix = 'arn:aws:secretsmanager:' + region + ':' + account + ':secret:';
    requireThat(kind !== 'google-secret' && typeof googleSecretArn === 'string' && googleSecretArn.startsWith(prefix) &&
      /^[\w+=.@/-]{1,512}-[A-Za-z0-9]{6}$/.test(googleSecretArn.slice(prefix.length)),
    'Supply only a same-account and same-region Google credential secret ARN.');
  }
}

// Pool outputs are supplied by the operator. Reject accidental cross-installation
// binding before asking CloudFormation to create an app client.
export function checkPool(config, pool, scope) {
  const {account,region,domainPrefix,projectDomain,googleSecretArn} = config;
  const id = pool?.UserPoolId;
  const origin = 'https://' + domainPrefix + '.auth.' + region + '.amazoncognito.com';
  requireThat(typeof id === 'string' && id.length <= 55 && id.startsWith(region + '_') &&
    /^[A-Za-z0-9]+$/.test(id.slice(region.length + 1)) &&
    pool.UserPoolArn === 'arn:aws:cognito-idp:' + region + ':' + account + ':userpool/' + id &&
    pool.Issuer === 'https://cognito-idp.' + region + '.amazonaws.com/' + id &&
    pool.LoginOrigin === origin && pool.GoogleRedirectUri === origin + '/oauth2/idpresponse' &&
    pool.ProjectDomain === projectDomain && pool.Installation === scope &&
    ['true','false'].includes(pool.GoogleEnabled) && (!googleSecretArn || pool.GoogleEnabled === 'true'),
  'The identity pool outputs do not match this installation, domain or provider.');
}

function poolResources(config, names, tags) {
  const {region,domainPrefix,projectDomain,mfa='OPTIONAL',googleSecretArn} = config;
  const userPool = {Ref:'CustomerPool'};
  const origin = 'https://' + domainPrefix + '.auth.' + region + '.amazoncognito.com';
  const resources = {
    CustomerPool: {
      Type:'AWS::Cognito::UserPool', ...retain,
      Properties:{
        UserPoolName:names.name('customer-identity'), UserPoolTags:tags,
        UserPoolTier:'ESSENTIALS', DeletionProtection:'ACTIVE',
        IssuerConfiguration:{Type:'ORIGINAL'},
        AdminCreateUserConfig:{AllowAdminCreateUserOnly:false},
        UsernameAttributes:['email'], UsernameConfiguration:{CaseSensitive:false},
        Schema:[{Name:'email',AttributeDataType:'String',Required:true,Mutable:true}],
        AutoVerifiedAttributes:['email'],
        UserAttributeUpdateSettings:{AttributesRequireVerificationBeforeUpdate:['email']},
        EmailConfiguration:{EmailSendingAccount:'COGNITO_DEFAULT'},
        VerificationMessageTemplate:{DefaultEmailOption:'CONFIRM_WITH_CODE'},
        AccountRecoverySetting:{RecoveryMechanisms:[{Name:'verified_email',Priority:1}]},
        Policies:{
          SignInPolicy:{AllowedFirstAuthFactors:['PASSWORD']},
          PasswordPolicy:{MinimumLength:12,RequireUppercase:true,RequireLowercase:true,
            RequireNumbers:true,RequireSymbols:true,TemporaryPasswordValidityDays:7},
        },
        MfaConfiguration:mfa, ...(mfa === 'OFF' ? {} : {EnabledMfas:['SOFTWARE_TOKEN_MFA']}),
      },
    },
    LoginDomain:{
      Type:'AWS::Cognito::UserPoolDomain',
      Properties:{UserPoolId:userPool, Domain:domainPrefix, ManagedLoginVersion:2},
    },
  };
  if (googleSecretArn) {
    // Resolve only in CloudFormation during provider creation or update.
    const ref = key => '{{resolve:secretsmanager:' + googleSecretArn + ':SecretString:' + key + '}}';
    resources.Google = {
      Type:'AWS::Cognito::UserPoolIdentityProvider',
      Properties:{UserPoolId:userPool,ProviderName:'Google',ProviderType:'Google',
        ProviderDetails:{client_id:ref('clientId'),client_secret:ref('clientSecret'),authorize_scopes:'openid email profile'},
        AttributeMapping:{email:'email',email_verified:'email_verified'}},
    };
  }
  return {resources, values:{
    Installation:tags['factory:s'], ProjectDomain:projectDomain, UserPoolId:userPool,
    UserPoolArn:{'Fn::GetAtt':['CustomerPool','Arn']},
    Issuer:{'Fn::Join':['',['https://cognito-idp.' + region + '.amazonaws.com/',userPool]]},
    LoginOrigin:origin, GoogleRedirectUri:origin + '/oauth2/idpresponse', GoogleEnabled:String(!!googleSecretArn),
  }};
}

function clientResources(config, names, scope, purpose) {
  const {pool,appLabel,projectDomain} = config;
  checkPool(config,pool,scope);
  const host = appLabel + '.' + projectDomain;
  requireThat(host.length <= 253, 'Application hostname exceeds DNS limits.');
  const {callbackPath='/auth/callback',logoutPath='/'} = config;
  const CallbackUrl = redirectUrl('https://' + host,callbackPath);
  const LogoutUrl = redirectUrl('https://' + host,logoutPath);
  requireThat(CallbackUrl !== LogoutUrl, 'Use separate callback and logout routes.');
  const UserPoolId = pool.UserPoolId;
  const ClientId = {Ref:'WebClient'};
  return {
    resources:{
      WebClient:{
        Type:'AWS::Cognito::UserPoolClient',
        Properties:{
          UserPoolId, ClientName:names.name(purpose), GenerateSecret:false,
          AllowedOAuthFlowsUserPoolClient:true, AllowedOAuthFlows:['code'], AllowedOAuthScopes:['openid','email'],
          CallbackURLs:[CallbackUrl], DefaultRedirectURI:CallbackUrl, LogoutURLs:[LogoutUrl],
          ReadAttributes:['email','email_verified'], WriteAttributes:['email'],
          SupportedIdentityProviders:pool.GoogleEnabled === 'true' ? ['COGNITO','Google'] : ['COGNITO'],
          PreventUserExistenceErrors:'ENABLED', EnableTokenRevocation:true,
          // Rotation is incompatible with ALLOW_REFRESH_TOKEN_AUTH. Browser
          // apps use the token endpoint and S256 PKCE on the initial code.
          ExplicitAuthFlows:['ALLOW_USER_SRP_AUTH'],
          RefreshTokenRotation:{Feature:'ENABLED',RetryGracePeriodSeconds:5},
          TokenValidityUnits:{AccessToken:'minutes',IdToken:'minutes',RefreshToken:'days'},
          AccessTokenValidity:15, IdTokenValidity:15, RefreshTokenValidity:7,
        },
      },
      LoginBranding:{
        Type:'AWS::Cognito::ManagedLoginBranding',
        Properties:{UserPoolId,ClientId,UseCognitoProvidedValues:true},
      },
    },
    values:{ClientId,Issuer:pool.Issuer,LoginOrigin:pool.LoginOrigin,CallbackUrl,LogoutUrl,GoogleEnabled:pool.GoogleEnabled},
  };
}

export function identityPlan(kind, config, provenance) {
  validate(kind,config);
  if (kind === 'client') requireThat(label(config.appLabel) && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(config.appLabel),
    'Choose one application label inside the approved zone.');
  const purpose = kind === 'client' ? 'login-' + config.appLabel :
    kind === 'pool' ? 'customer-identity' : 'google-login-credentials';
  const owner = resourceTags(provenance, ['CustomerIdentity']).CustomerIdentity;
  const names = infrastructureNames(owner['factory:s'], config);
  const stackName = names.name(purpose);
  requireThat(stackName.length <= 128, 'Choose a shorter client label or stack prefix.');
  // Never tag the shared customer directory as an employee-managed workload.
  const tags = {...owner,Name:names.label(purpose),'perottino:purpose':purpose};
  const stackTags = Object.entries(tags).map(([Key,Value]) => ({Key,Value}));
  const plans = {
    pool:() => poolResources(config,names,tags),
    client:() => clientResources(config,names,owner['factory:s'],purpose),
    'google-secret':() => ({
      resources:{
        GoogleCredentials:{
          Type:'AWS::SecretsManager::Secret', ...retain,
          Properties:{Name:'/factory/' + owner['factory:s'] + '/customer-identity/google',
            Description:'Owner-supplied Google OAuth web client for Cognito managed login.'},
        },
      },
      values:{GoogleSecretArn:{Ref:'GoogleCredentials'}},
    }),
  };
  const {resources,values} = plans[kind]();
  return {stackName,stackTags,template:{AWSTemplateFormatVersion:'2010-09-09',
    Description:'Customer authentication for ' + names.label(purpose),Resources:resources,Outputs:output(values)}};
}

export const read = path => JSON.parse(readFileSync(path,'utf8'));
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [kind,config,provenance] = process.argv.slice(2);
    if (process.argv.length !== 5) throw Error();
    console.log(JSON.stringify(identityPlan(kind,read(config),read(provenance)),null,2));
  } catch (e) {
    console.error(e instanceof SyntaxError ? 'Invalid private JSON input.' : e.message || 'Usage: node infra/cognito/synth.mjs <pool|client|google-secret> config.json provenance.json');
    process.exitCode = 1;
  }
}
