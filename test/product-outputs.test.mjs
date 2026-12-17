import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import hosted from '../infra/example-hosted.json' with {type:'json'};
import provenance from '../infra/example-provenance.json' with {type:'json'};
import { synthHosted } from '../infra/hosted.mjs';
import { productEnvironment } from '../infra/project-auth.mjs';
import { readProductOutput } from '../src/product-outputs.mjs';
import { useCapability } from '../src/company-capabilities.mjs';

const domain = 'apps.co.example.test', region = 'us-east-1';
const origin = 'https://help.'+domain;
const customerAuth = {
  ClientId:'publicclient1', LoginOrigin:'https://directory.auth.us-east-1.amazoncognito.com',
  Issuer:'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Directory',
  CallbackUrl:origin+'/customers/return', LogoutUrl:origin+'/desk/', GoogleEnabled:'false',
};
const support = {id:'support',origin,customerAuth};
const docs = {id:'docs',origin:'https://docs.'+domain};
const legacy = {...customerAuth,ClientId:'legacyclient',CallbackUrl:'https://game.'+domain+'/auth/callback',
  LogoutUrl:'https://game.'+domain+'/'};
const config = {products:[support,docs],projectDns:{domain,zoneId:'ZEXAMPLE'}};
const render = (input=config)=>productEnvironment(input,region,domain);

test('independent HTTPS and client outputs can coexist with a legacy mapped site without selecting a default',()=>{
  const legacyConfig = {customerAuth:legacy,projectDns:{...config.projectDns,sites:[{host:'game'}]}};
  const combined = render({...legacyConfig,products:[support,docs]});
  assert.deepEqual(JSON.parse(combined.env.PEROTTINO_PROJECT_CUSTOMER_AUTH),legacy);
  assert.deepEqual(JSON.parse(combined.env.PEROTTINO_PROJECT_PRODUCTS),config.products);
  assert.equal(render().env.PEROTTINO_PROJECT_CUSTOMER_AUTH,undefined);
  assert.equal(render({products:[docs]}).hasLogin,false);
  assert.deepEqual(render({products:[]}),{env:{},hasLogin:false});
  assert.throws(()=>render({...legacyConfig,products:[{id:'game',origin:legacy.LogoutUrl.slice(0,-1)}]}));
  assert.throws(()=>render({...legacyConfig,products:[{...support,customerAuth:{...customerAuth,ClientId:legacy.ClientId}}]}));
  const other = {...docs,customerAuth:{...customerAuth,ClientId:'publicclient2',
    CallbackUrl:docs.origin+'/verify/',LogoutUrl:docs.origin+'/'}};
  const multi = render({products:[support,other]});
  assert.deepEqual(JSON.parse(multi.env.PEROTTINO_PROJECT_PRODUCTS),[support,other]);
  assert.throws(()=>render({products:[support,{...other,customerAuth:{...other.customerAuth,ClientId:customerAuth.ClientId}}]}));
});

test('reject ambiguous products, credential material, unapproved DNS names and redirect drift',()=>{
  assert.throws(()=>productEnvironment(config,region,undefined));
  for (const products of [null,{},[null],[{...docs,id:'../help'}],[{...docs,secret:'never-copy'}],
    [docs,{...support,id:docs.id}],[docs,{...docs,id:'other'}]])
    assert.throws(()=>render({products}));
  for (const wrong of ['http://help.'+domain,'https://'+domain,'https://help.co.example.test','https://x.help.'+domain,
    'https://*.'+domain,origin+':443',origin+'/',origin+'?next',origin+'.example.net','https://a:b@help.'+domain])
    assert.throws(()=>render({products:[{...docs,origin:wrong}]}));
  for (const changed of [{ClientSecret:'never-copy'},{GoogleEnabled:true},{LoginOrigin:origin},{Issuer:origin},
    {LogoutUrl:docs.origin+'/'},{CallbackUrl:docs.origin+'/callback'},{CallbackUrl:origin+'/wrong?key'}])
    assert.throws(()=>render({products:[{...support,customerAuth:{...customerAuth,...changed}}]}),
      e=>!e.message.includes('never-copy'));
  assert.throws(()=>productEnvironment(config,'eu-west-1',domain));
});

test('hosted workers receive product metadata separately from role grants, mappings and dashboard signals', t=>{
  const tags = {...provenance.tags,'factory:environment':'dev'};
  function synth(products) {
    const dir = mkdtempSync(join(tmpdir(),'product-outputs-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    return synthHosted({...hosted,mailDomain:'co.example.test',factoryScopedNames:true,existingDeployment:true,
      projectDns:config.projectDns,products},{...provenance,tags},dir).template.Resources;
  }
  const before = synth(undefined), after = synth(config.products);
  const variables = Object.fromEntries(after.WorkerTask.Properties.ContainerDefinitions[0].Environment.map(({Name,Value})=>[Name,Value]));
  assert.deepEqual(JSON.parse(variables.PEROTTINO_PROJECT_PRODUCTS),config.products);
  assert.equal(variables.PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN,undefined);
  assert.equal(variables.PEROTTINO_PROJECT_CUSTOMER_AUTH,undefined);
  for (const name of Object.keys(after).filter(k=>after[k].Type==='AWS::IAM::Role')) assert.deepEqual(after[name],before[name]);
  const owner = after.OwnerFn.Properties.Environment.Variables;
  assert.equal(JSON.parse(owner.PEROTTINO_INTEGRATIONS).login,true);
  assert.ok(!JSON.stringify(owner).includes(customerAuth.ClientId));
});

test('capabilities expose product IDs and sign-up availability only to trusted workspaces', async t=>{
  for (const [key,value] of Object.entries({...render().env,AWS_REGION:region,PEROTTINO_PROJECT_DOMAIN:domain,
    PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN:'',PEROTTINO_PROJECT_HTTPS_SITES:'',PEROTTINO_PROJECT_CUSTOMER_AUTH:''})) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(()=>{if (previous === undefined) delete process.env[key]; else process.env[key]=previous;});
  }
  const ctx = {kind:'message',agent:{id:'worker'},nativeWorkspace:true,runtime:{settings:{networkAccess:true}}};
  const info = await useCapability('capabilities.list',{},{ctx});
  assert.deepEqual(info.products,[{id:'support',customerSignUp:true},{id:'docs',customerSignUp:false}]);
  assert.equal(info.mappedHttps,false);
  assert.equal(info.publicHttps,true);
  assert.equal(info.customerSignUp,true);
  assert.match(info.note,/optional configuration/);
  assert.ok(!JSON.stringify(info).includes(customerAuth.ClientId));
  delete process.env.PEROTTINO_PROJECT_PRODUCTS;
  const unconfigured = await useCapability('capabilities.list',{},{ctx});
  assert.equal(unconfigured.customerSignUp,false);
  assert.equal(unconfigured.publicHttps,false);
  assert.match(unconfigured.note,/false flag.*build your own solution.*permissions/);
  assert.deepEqual(unconfigured.actions,info.actions);
  const restricted = await useCapability('capabilities.list',{},{ctx:{...ctx,nativeWorkspace:false}});
  assert.equal(restricted.products,undefined);
});

test('a handoff between releases requires an independently expected product and exact origin', t=>{
  const dir = mkdtempSync(join(tmpdir(),'product-file-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'output.json');
  const env = {AWS_REGION:region,PEROTTINO_PROJECT_DOMAIN:domain};
  writeFileSync(file,JSON.stringify(support));
  assert.deepEqual(readProductOutput(file,support.id,support.origin,env),support);
  assert.throws(()=>readProductOutput(file,docs.id,support.origin,env));
  assert.throws(()=>readProductOutput(file,support.id,docs.origin,env));
  writeFileSync(file,JSON.stringify({...support,secret:'redacted'}));
  assert.throws(()=>readProductOutput(file,support.id,support.origin,env));
  writeFileSync(file,' '.repeat(33000));
  assert.throws(()=>readProductOutput(file,support.id,support.origin,env),/single product/);
});
