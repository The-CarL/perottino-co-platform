import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { workerDiscovery, verifyWorkerDiscovery } from '../infra/worker-discovery.mjs';
import { allows } from '../scripts/employee-policy-eval.mjs';

const account = '111111111111', project = '11111111-1111-4111-8111-111111111111', scope = project + '-dev';
const iam = 'arn:aws:iam::' + account + ':';
const config = { account, region:'us-east-1', factoryScopedNames:true, mailDomain:'co.example.test',
  permissionsBoundaryArn:iam + 'policy/FactoryBoundary',
  projectDns:{domain:'apps.co.example.test',zoneId:'ZEXAMPLE'} };
const zone = 'arn:aws:route53:::hostedzone/ZEXAMPLE';
const path = '/factory/' + scope + '/';
const role = iam + 'role' + path + 'Worker';
const service = iam + 'role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS';
const tags = { 'factory:s':scope, 'factory:project-id':project,'factory:environment':'dev',
  Name:'perottino-co-dev-employee-runtime','factory:managed-by':'engineering-factory' };
const regional = ['cloudformation:ListStacks','ecs:DescribeTaskDefinition','ecs:ListClusters',
  'ecs:ListAccountSettings','ecs:ListTaskDefinitionFamilies','ecs:ListTaskDefinitions'];
const doc = (...Statement) => ({Version:'2012-10-17',Statement});
const ctx = {'aws:PrincipalArn':role,'aws:PrincipalTag/factory:s':scope,'aws:RequestedRegion':config.region};
const grant = (Action,Resource) => ({Effect:'Allow',Action,Resource});
const iamGrant = grant('iam:GetRole',[service,iam + 'role/aws-service-role/elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing']);
const dnsGrant = grant(['route53:GetHostedZone','route53:ListResourceRecordSets'],zone);
function inventory() {
  return {
    Role:{RoleName:'Worker',Arn:role,RoleId:'AROA12345678901234567',Path:path,
      PermissionsBoundary:{PermissionsBoundaryArn:config.permissionsBoundaryArn},
      Tags:Object.entries(tags).map(([Key,Value]) => ({Key,Value}))},
    Inline:[{RoleName:'Worker',PolicyName:'Workload',PolicyDocument:doc(grant('xray:PutTraceSegments','*'))}],
    Managed:[{PolicyArn:iam + 'policy' + path + 'perottino-co-dev-employee-compute-1111111111111111',
      Document:doc(iamGrant,dnsGrant,
        {Effect:'Deny',Action:'*',Resource:'*',Condition:{Null:{'aws:RequestTag/factory:s':'false'},
          StringNotEquals:{'aws:RequestTag/factory:s':scope}}})}],
  };
}
function args(data) {
  const source = Buffer.from(JSON.stringify(data));
  return [config,source,createHash('sha256').update(source).digest('hex')];
}

test('migration adds only missing metadata reads on the exact tagged employee', () => {
  const data = inventory(), template = workerDiscovery(...args(data));
  assert.deepEqual(Object.keys(template.Resources),['WorkerDiscovery']);
  const {Type, Properties:p} = template.Resources.WorkerDiscovery;
  assert.equal(Type,'AWS::IAM::Policy');
  assert.deepEqual(p.Roles,['Worker']);
  const grants = p.PolicyDocument.Statement;
  assert.equal(grants.length,1);
  assert.deepEqual(grants[0].Action,regional);
  for (const action of regional) {
    assert.ok(allows(grants,action,'*',ctx));
    for (const key of Object.keys(ctx)) assert.ok(!allows(grants,action,'*',{...ctx,[key]:'different'}));
  }
  for (const outside of ['ecs:RunTask','ecs:CreateService','lambda:ListFunctions','cloudformation:ListExports'])
    assert.ok(!allows(grants,outside,'*',ctx));
  assert.equal(template.Metadata.AggregateInlineSize,JSON.stringify(data.Inline[0].PolicyDocument).length +
    JSON.stringify(p.PolicyDocument).length);
});

test('partial grants stay intact and only exact missing dependencies are added', () => {
  const data = inventory();
  data.Managed[0].Document.Statement = [grant('iam:GetRole',service), grant('route53:GetHostedZone',zone),
    {...grant('ecs:List*','*'),Condition:{StringEquals:{'aws:RequestedRegion':config.region}}}];
  const grants = workerDiscovery(...args(data)).Resources.WorkerDiscovery.Properties.PolicyDocument.Statement;
  assert.deepEqual(grants[0].Action,['cloudformation:ListStacks','ecs:DescribeTaskDefinition']);
  assert.deepEqual(grants[1].Resource,[iamGrant.Resource[1]]);
  assert.deepEqual(grants[2].Action,['route53:ListResourceRecordSets']);
  assert.ok(allows(grants,'route53:ListResourceRecordSets',zone,ctx));
  assert.ok(!allows(grants,'route53:ListResourceRecordSets',zone + 'OTHER',ctx));
  assert.ok(!allows(grants,'iam:PassRole',iamGrant.Resource[1],ctx));
  assert.ok(!allows(grants,'iam:GetRole',role,ctx));
});

test('rejects conditional conflicts, stale inputs, wrong roles and insufficient inline capacity', () => {
  assert.throws(() => workerDiscovery(config,args(inventory())[1],'bad'),/SHA-256/);
  const unbounded = inventory();
  delete unbounded.Role.PermissionsBoundary;
  const [,source,digest] = args(unbounded);
  assert.throws(() => workerDiscovery({...config,permissionsBoundaryArn:undefined},source,digest),/boundary/);
  for (const change of [
    d => d.Role.Path = '/other/',
    d => d.Role.PermissionsBoundary.PermissionsBoundaryArn += '-unknown',
    d => d.Managed[0].PolicyArn = 'other',
    d => d.Inline[0].RoleName = 'other',
    d => d.Managed[0].Document.Statement[2].Condition.Null['aws:RequestTag/factory:s'] = 'true',
    d => d.Managed[0].Document.Statement.push({Effect:'Deny',Action:'ecs:Describe*',Resource:'*'}),
    d => d.Managed[0].Document.Statement.push(grant(regional,'*')),
    d => d.Inline[0].PolicyDocument.Statement[0].Resource = 'x'.repeat(10000),
  ]) {
    const data = inventory(); change(data);
    assert.throws(() => workerDiscovery(...args(data)),/Employee discovery/);
  }
});

test('verify exact installed ownership and require equivalent permanent reads before removal', () => {
  const data = inventory(), template = workerDiscovery(...args(data));
  const {PolicyName,PolicyDocument} = template.Resources.WorkerDiscovery.Properties;
  data.Inline.push({RoleName:'Worker',PolicyName,PolicyDocument:structuredClone(PolicyDocument)});
  verifyWorkerDiscovery(...args(data),template);
  assert.throws(() => workerDiscovery(...args(data)),/already present/);
  assert.throws(() => verifyWorkerDiscovery(...args(data),template,true),/permanent grants/);
  data.Managed[0].Document.Statement.push({...grant(regional,'*'),Condition:{StringEquals:{'aws:RequestedRegion':config.region}}});
  verifyWorkerDiscovery(...args(data),template,true);
  const changed = structuredClone(data);
  changed.Role.RoleId = 'AROA09876543211234567';
  assert.throws(() => verifyWorkerDiscovery(...args(changed),template,true),/ownership/);
  data.Inline[1].PolicyDocument.Statement[0].Action.push('ecs:RunTask');
  assert.throws(() => verifyWorkerDiscovery(...args(data),template,true),/ownership/);
});
