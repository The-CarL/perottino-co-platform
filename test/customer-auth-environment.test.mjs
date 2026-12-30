import test from 'node:test';
import assert from 'node:assert/strict';
import {customerAuthEnvironment} from '../infra/project-auth.mjs';
import {capabilitiesFor,useCapability} from '../src/company-capabilities.mjs';

const settings={
  ClientId:'abc123def', LoginOrigin:'https://demo.auth.us-east-1.amazoncognito.com',
  Issuer:'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_AbCdEf',
  CallbackUrl:'https://game.apps.co.example.org/auth/callback', LogoutUrl:'https://game.apps.co.example.org/',
  GoogleEnabled:'false',
};
const env=(input)=>customerAuthEnvironment(input,'us-east-1','apps.co.example.org',[{host:'game'}]);
test('worker receives only six public settings bound to this region and delegated host',()=>{
  assert.deepEqual(env(),{});
  assert.deepEqual(JSON.parse(env(settings).PEROTTINO_PROJECT_CUSTOMER_AUTH),settings);
  for(const values of [{ClientSecret:'private'},{GoogleEnabled:true},{LoginOrigin:settings.LoginOrigin+'/redirect'},
    {Issuer:settings.Issuer+'?foo'},{ClientId:'invalid/id'},{CallbackUrl:settings.CallbackUrl+'?p=x'},
    {CallbackUrl:'https://other.apps.co.example.org/auth/callback',LogoutUrl:'https://other.apps.co.example.org/'}])
    assert.throws(()=>env({...settings,...values}),/verified public Cognito/);
});
test('capability discovery respects the active turn and returns no credential or client values',async()=>{
  const ctx={kind:'message',agent:{id:'employee'},nativeWorkspace:true,runtime:{settings:{networkAccess:true}}};
  const result=await useCapability('capabilities.list',{},{ctx});
  assert.equal(typeof result.customerSignUp,'boolean');
  assert.ok(result.actions.includes('files.fromWorkspace'));
  assert.ok(!result.actions.some(op=>op.startsWith('application.')));
  assert.equal(result.actions.includes('cost.usage'),false);
  assert.equal(capabilitiesFor({...ctx,canReadAwsCosts:true}).includes('cost.usage'),true);
  for (const canHire of [true,false])
    assert.ok(!capabilitiesFor({...ctx,agent:{...ctx.agent,canHire}}).some(op=>/^(grant|promotion)\./.test(op)));
  await assert.rejects(useCapability('capabilities.list',{},{ctx:{...ctx,kind:'mail',externalMail:true}}),/Unavailable/);
});
