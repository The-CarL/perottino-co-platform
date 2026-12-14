import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projectDeploymentAccess,projectManagedPolicies} from '../infra/project-permissions.mjs';
import {projectDnsAccess} from '../infra/project-dns.mjs';
import {dnsAuthority} from '../infra/project-dns/authority.mjs';
const target={scope:'12345678-1111-2222-3333-0123456789ab-dev',account:'123456789012',
  region:'us-east-1',factoryScopedNames:true,projectDns:{domain:'apps.co.example.org',zoneId:'ZEXAMPLE'}};
const opts={...target,...projectDeploymentAccess(target)};
test('a project can pass the dedicated DNS role only for tagged record stacks',()=>{
  const grant=projectDnsAccess(opts);
  const dns=dnsAuthority({...target,domain:target.projectDns.domain},target.projectDns.zoneId);
  assert.equal(grant.env.PEROTTINO_PROJECT_DNS_ROLE_ARN,dns.roleArn);
  assert.equal(grant.env.PEROTTINO_PROJECT_ZONE_ID,'ZEXAMPLE');
  assert.equal(grant.env.PEROTTINO_PROJECT_DOMAIN,'apps.co.example.org');
  assert.equal(grant.env.PEROTTINO_PROJECT_DNS_STACK_PREFIX,opts.prefix+'dns-');
  const pass=grant.statements.find(s=>s.Action==='iam:PassRole');
  assert.equal(pass.Resource,dns.roleArn);
  assert.equal(pass.Condition.StringEquals['iam:PassedToService'],'cloudformation.amazonaws.com');
  const policies=projectManagedPolicies(target).flatMap(p=>p.document.Statement);
  for(const s of grant.statements) {
    assert.ok(policies.some(v=>JSON.stringify(s)===JSON.stringify(v)));
    if(s!==pass) assert.equal(s.Resource,dns.stackArn);
  }
  const create=grant.statements.find(s=>s.Effect==='Allow'&&s.Action.includes('cloudformation:CreateStack'));
  assert.equal(create.Condition.StringEquals['cloudformation:RoleArn'],dns.roleArn);
  assert.equal(create.Condition.StringEquals['aws:RequestTag/factory:s'],target.scope);
  assert.equal(create.Condition['ForAllValues:StringEquals']['cloudformation:ResourceTypes'],'AWS::Route53::RecordSet');
  assert.equal(create.Condition.Null['cloudformation:ResourceTypes'],'false');
  assert.ok(grant.statements.some(s=>s.Effect==='Deny'&&s.Action.includes('cloudformation:UpdateStack')&&
    s.Condition.StringNotEquals['cloudformation:RoleArn']===dns.roleArn));
  assert.ok(grant.statements.some(s=>s.Effect==='Deny'&&s.Action.includes('cloudformation:ExecuteChangeSet')));
  assert.ok(!policies.some(s=>s.Effect==='Allow'&&[s.Action].flat().some(a=>a.startsWith('route53:'))));
});
test('DNS exposure stays off without an operator installation and rejects malformed targets',()=>{
  assert.deepEqual(projectDnsAccess({...opts,projectDns:undefined}),{env:{},statements:[]});
  for(const bad of [{domain:'example.org'},{zoneId:'Z*'},{roleArn:'unverified'}]){
    assert.throws(()=>projectDnsAccess({...opts,projectDns:{...opts.projectDns,...bad}}));
  }
});
