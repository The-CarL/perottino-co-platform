import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { workerBoundaryCandidate, workerParameterBoundaryCandidate } from '../infra/worker-boundary.mjs';
import { projectManagedPolicies } from '../infra/project-permissions.mjs';
import { allows } from '../scripts/employee-policy-eval.mjs';

// Synthetic factory-shaped policy. No account exports belong in this repo.
const account = '111111111111', scope = '11111111-1111-4111-8111-111111111111-dev';
const child = 'arn:aws:route53:::hostedzone/ZEXAMPLE', parent = 'arn:aws:route53:::hostedzone/ZPARENT';
const iam = 'arn:aws:iam::' + account + ':';
const config = { account, region:'us-east-1', factoryScopedNames:true, mailDomain:'co.example.test',
  permissionsBoundaryArn:iam + 'policy/FactoryBoundary',
  projectDns:{domain:'apps.co.example.test',zoneId:'ZEXAMPLE'} };
const placeholder = '${aws:PrincipalTag/factory:s}';
const path = '/factory/' + scope + '/';
const tags = { 'factory:s':scope, Name:'perottino-co-dev-employee-runtime','factory:managed-by':'engineering-factory' };
const role = { Path:path, RoleName:'Worker', Arn:iam + 'role' + path + 'Worker',
  PermissionsBoundary:{ PermissionsBoundaryArn:config.permissionsBoundaryArn },
  Tags:Object.entries(tags).map(([Key,Value]) => ({Key,Value})) };
const hosted = { Resources:{ WorkerRole:{ Properties:{Path:path,Tags:role.Tags} } } };
const protect = { Effect:'Deny',Action:'*',Resource:['arn:aws:s3:::unrelated','arn:aws:s3:::unrelated/*'] };
const deny = (Action, Condition) => ({Effect:'Deny',Action,Resource:'*',...(Condition && {Condition})});
const factory = iam + 'role/factory/' + placeholder + '/*';
function source() {
  return {
    Role:structuredClone(role),
    Policy:{ Arn:config.permissionsBoundaryArn,DefaultVersionId:'v3' },
    PolicyVersion:{ VersionId:'v3',IsDefaultVersion:true,Document:{ Version:'2012-10-17',Statement:[
      { Effect:'Allow',NotAction:['route53:*','route53domains:*'],Resource:'*' },
      { Effect:'Allow',Action:['route53:ListResourceRecordSets','route53:GetHostedZone'],Resource:parent },
      { Effect:'Allow',Action:'route53:ChangeResourceRecordSets',Resource:parent,
        Condition:{'ForAllValues:StringLike':{'route53:ChangeResourceRecordSetsNormalizedRecordNames':'factory-*.example.test'}} },
      deny('*',{StringNotEquals:{'aws:PrincipalTag/factory:s':'${aws:PrincipalTag/factory:project-id}-${aws:PrincipalTag/factory:environment}'}}),
      deny(['organizations:*','account:*','sts:*','iam:DeleteRolePermissionsBoundary']),
      deny(['iam:CreateRole','iam:PutRolePermissionsBoundary'],{ArnNotEquals:{'iam:PermissionsBoundary':config.permissionsBoundaryArn}}),
      {Effect:'Deny',Action:['iam:*','ecs:Create*'],NotResource:[factory,'arn:aws:ecs:*:' + account + ':*/factory-' + placeholder + '-r-*']},
      deny('autoscaling:*',{Bool:{'autoscaling:LaunchTemplateVersionSpecified':'false'}}),
      deny(['ssm:StartSession','ssm:SendCommand'],{StringNotEquals:{'ssm:resourceTag/factory:s':placeholder}}),
      deny('servicecatalog:ProvisionProduct',{StringNotEquals:{'aws:ResourceTag/factory:s':placeholder}}),
      deny('*',{Bool:{'aws:SecureTransport':'false'}}), protect,
      deny('*',{ArnNotLike:{'aws:PrincipalArn':factory}}),
    ] } },
  };
}
const digest = b => createHash('sha256').update(b).digest('hex');
function render(input = source(), c = config) {
  const b = Buffer.from(JSON.stringify(input));
  return workerBoundaryCandidate(c,hosted,b,digest(b));
}

test('review proposal preserves protected inventory and only carves out intended service reads', () => {
  const input = source(), result = render(input);
  assert.deepEqual(result,render());
  assert.deepEqual(Object.keys(result.Resources),['WorkerBoundary']);
  const { Properties:p } = result.Resources.WorkerBoundary;
  assert.equal(p.Path,'/factory-boundaries/' + scope + '/');
  const sha = digest(JSON.stringify(p.PolicyDocument));
  assert.equal(p.ManagedPolicyName,'perottino-co-dev-employee-boundary-' + sha.slice(0,16));
  assert.deepEqual(Object.keys(p).sort(),['ManagedPolicyName','Path','PolicyDocument']);
  const actual = p.PolicyDocument.Statement;
  const old = input.PolicyVersion.Document.Statement;
  assert.deepEqual(actual[0],old[0]);
  for (const s of old.filter(s => s.Effect === 'Deny' && !s.Condition?.ArnNotLike && !s.NotResource))
    assert.ok(actual.some(item => JSON.stringify(item) === JSON.stringify(s)));
  assert.deepEqual(actual.find(s => s.NotResource).NotResource,[
    ...old.find(s => s.NotResource).NotResource,
    iam + 'role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS',
    iam + 'role/aws-service-role/elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing',
  ]);
  assert.deepEqual(actual.find(s => s.NotAction === 'iam:GetRole'),
    {Effect:'Deny',NotAction:'iam:GetRole',Resource:iam + 'role/aws-service-role/*'});
  assert.ok(actual.some(s => s.Effect === 'Deny' && s.Condition?.ArnNotEquals?.['aws:PrincipalArn'] === role.Arn));
  assert.ok(actual.some(s => s.Effect === 'Deny' && s.Condition?.StringNotEquals?.['aws:PrincipalTag/factory:s'] === scope));
  const dns = actual.filter(s => s.Effect === 'Allow' && !s.NotAction);
  assert.equal(allows(dns,'route53:ListResourceRecordSets',child,{}),true);
  assert.equal(allows(dns,'route53:ListResourceRecordSets',parent,{}),false);
  assert.equal(allows(dns,'route53:ChangeResourceRecordSets',child,{}),false);
  assert.ok(!JSON.stringify(actual).includes(parent));
  const binding = iam + 'policy' + p.Path + p.ManagedPolicyName;
  assert.deepEqual(render(input,{...config,workerPermissionsBoundaryArn:binding}),result);
});

test('decline unverified inputs, policy changes, digest drift and quotas instead of dropping safeguards', () => {
  assert.throws(() => workerBoundaryCandidate(config,hosted,Buffer.from('{}'),'0'.repeat(64)),/SHA-256/);
  for (const mutation of [
    x => x.Role.Arn += '-unknown',
    x => x.Role.Tags.find(t => t.Key === 'Name').Value = 'different',
    x => x.Role.PermissionsBoundary.PermissionsBoundaryArn += '-other',
    x => x.Policy.DefaultVersionId = 'v4',
    x => x.PolicyVersion.IsDefaultVersion = false,
    x => x.PolicyVersion.Document.Statement.pop(),
    x => x.PolicyVersion.Document.Statement.find(s => s.Condition?.Bool?.['aws:SecureTransport']).Condition = {},
    x => x.PolicyVersion.Document.Statement.push({Effect:'Allow',Action:'*',Resource:'*'}),
  ]) {
    const input = source();
    mutation(input);
    assert.throws(() => render(input),/review required/);
  }
  assert.throws(() => render(source(),{...config,workerPermissionsBoundaryArn:'wrong'}),/ARN does not match/);
  const large = source();
  const doc = large.PolicyVersion.Document;
  doc.Statement.push({...protect, Resource:'arn:aws:s3:::' + 'a'.repeat(6000 - JSON.stringify(doc).length)});
  assert.ok(JSON.stringify(doc).length <= 6144);
  const native = { ...config,projectDns:{...config.projectDns,nativeRecords:{createOnly:['trial']}} };
  assert.throws(() => render(large,native),/exceeds 6,144/);
  doc.Statement.at(-1).Resource = doc.Statement.at(-1).Resource.slice(0,-1450);
  const policy = render(large,native).Resources.WorkerBoundary.Properties.PolicyDocument;
  assert.ok(JSON.stringify(policy).length <= 6144);
  for (const service of ['autoscaling','servicecatalog'])
    assert.ok(policy.Statement.some(s => s.Effect === 'Deny' && !s.Condition && s.Resource === '*' &&
      [s.Action].flat().includes(service + ':*')));
  assert.ok(policy.Statement.some(s => s.Resource === doc.Statement.at(-1).Resource));
  checkParameterGuard(policy);
  const dns = policy.Statement.filter(s => s.Effect === 'Allow' && !s.NotAction);
  const ctx = { 'route53:ChangeResourceRecordSetsNormalizedRecordNames':['trial.apps.co.example.test'],
    'route53:ChangeResourceRecordSetsRecordTypes':['CNAME'], 'route53:ChangeResourceRecordSetsActions':['CREATE'] };
  assert.ok(allows(dns,'route53:ChangeResourceRecordSets',child,ctx));
  assert.ok(!allows(dns,'route53:ChangeResourceRecordSets',parent,ctx));
  assert.ok(!allows(dns,'route53:ChangeResourceRecordSets',child,{...ctx,'route53:ChangeResourceRecordSetsActions':['UPSERT']}));
});

function upgradeInput(Previous = source()) {
  Previous.Role.RoleId = 'AROA123456789EXAMPLE';
  Previous.Policy.PolicyId = 'ANPA123456789EXAMPLE';
  const discovery = render(Previous).Resources.WorkerBoundary.Properties;
  const Arn = iam + 'policy' + discovery.Path + discovery.ManagedPolicyName;
  const Role = structuredClone(Previous.Role);
  Role.PermissionsBoundary.PermissionsBoundaryArn = Arn;
  const input = { Role, Previous,
    Shared:structuredClone({ Policy:Previous.Policy, PolicyVersion:Previous.PolicyVersion }),
    Policy:{ Arn, PolicyId:'ANPA987654321EXAMPLE', DefaultVersionId:'v1',
      AttachmentCount:0, PermissionsBoundaryUsageCount:1 },
    PolicyVersion:{ VersionId:'v1', IsDefaultVersion:true, Document:discovery.PolicyDocument } };
  const destination = { ...config, workerPermissionsBoundaryArn:Arn,
    projectDns:{ ...config.projectDns, nativeRecords:{ createOnly:['trial'] } } };
  const stack = structuredClone(hosted);
  stack.Resources.WorkerRole.Properties.PermissionsBoundary = Arn;
  return { input, destination, stack };
}

function upgrade({ input, destination, stack }) {
  const b = Buffer.from(JSON.stringify(input));
  return workerBoundaryCandidate(destination, stack, b, digest(b));
}

test('one wildcard grant retains the prior discovery, native and protected-record boundary documents', () => {
  // Captured from the previous generator using this synthetic factory input.
  // A digest change also changes the boundary ARN and requires a new review.
  const fixture = upgradeInput();
  assert.equal(render().Metadata.PolicySHA256,'eeb0942121913ff94fd32c1887c426bf65599f615f4d644297df04b5caa08670');
  assert.equal(upgrade(fixture).Metadata.PolicySHA256,'444d08eb35ff26e9e78901618c36516f055fb9b0cf921d0a64a66757792d8872');
  fixture.destination.projectDns={...config.projectDns,protectedRecords:['game.'+config.projectDns.domain]};
  const result=upgrade(fixture);
  assert.equal(result.Metadata.PolicySHA256,'d36004faac7d0190b703c89b05c9b3f4d17652630a3002687d642877ce3ce2b2');
  const identity=projectManagedPolicies({...fixture.destination,scope}).flatMap(p=>p.document.Statement);
  assert.deepEqual(identity.filter(s=>s.Effect!=='Deny'),[{Effect:'Allow',Action:'*',Resource:'*'}]);
  const boundary=result.Resources.WorkerBoundary.Properties.PolicyDocument.Statement;
  const ctx={'aws:PrincipalArn':role.Arn,'aws:PrincipalTag/factory:s':scope,
    'aws:PrincipalTag/factory:project-id':scope.slice(0,-4),'aws:PrincipalTag/factory:environment':'dev',
    'aws:SecureTransport':'true'};
  const effective=(action,resource)=>allows(identity,action,resource,ctx)&&allows(boundary,action,resource,ctx);
  assert.ok(effective('cloudformation:ListStacks','*'));
  assert.ok(!effective('s3:DeleteObject','arn:aws:s3:::unrelated/key'));
  assert.ok(!effective('route53:ListResourceRecordSets',parent));
  assert.ok(effective('route53:ListResourceRecordSets',child));
  for (const arn of boundary.find(s=>Array.isArray(s.NotResource)).NotResource.filter(s=>s.includes('/aws-service-role/'))) {
    assert.ok(effective('iam:GetRole',arn));
    assert.ok(!effective('iam:PassRole',arn));
  }
});

test('direct DNS upgrade independently reconstructs the installed worker boundary and preserves protections', () => {
  const fixture = upgradeInput(), before = structuredClone(fixture);
  const { input, destination } = fixture;
  const result = upgrade(fixture);
  assert.deepEqual(fixture, before);
  assert.equal(result.Metadata.PreviousPolicy, input.Policy.Arn);
  assert.equal(result.Metadata.PreviousPolicyId, input.Policy.PolicyId);
  assert.equal(result.Metadata.PreviousVersion, input.PolicyVersion.VersionId);
  assert.equal(result.Metadata.WorkerRoleId, input.Role.RoleId);
  const expected = render(input.Previous, { ...config, projectDns:destination.projectDns });
  assert.deepEqual(result.Resources, expected.Resources);
  const proposed = result.Resources.WorkerBoundary.Properties;
  assert.notEqual(iam + 'policy' + proposed.Path + proposed.ManagedPolicyName, input.Policy.Arn);
  const statements = proposed.PolicyDocument.Statement;
  for (const old of input.PolicyVersion.Document.Statement)
    assert.ok(statements.some(row => JSON.stringify(row) === JSON.stringify(old)));
  const dns = statements.filter(s => s.Effect === 'Allow' && !s.NotAction);
  const ctx = { 'route53:ChangeResourceRecordSetsNormalizedRecordNames':['trial.apps.co.example.test'],
    'route53:ChangeResourceRecordSetsRecordTypes':['CNAME'], 'route53:ChangeResourceRecordSetsActions':['CREATE'] };
  assert.ok(allows(dns,'route53:ChangeResourceRecordSets',child,ctx));
  assert.ok(!allows(dns,'route53:ChangeResourceRecordSets',parent,ctx));
  assert.ok(!allows(dns,'route53:ChangeResourceRecordSets',child,
    { ...ctx, 'route53:ChangeResourceRecordSetsActions':['DELETE'] }));
});

test('reviewed child-zone access stays on the verified employee boundary and preserves DNS protections', () => {
  const fixture=upgradeInput();
  const reserved='game.'+config.projectDns.domain, app='play.'+config.projectDns.domain;
  fixture.destination.projectDns={...config.projectDns,protectedRecords:[reserved]};
  const before=structuredClone(fixture);
  const result=upgrade(fixture);
  assert.deepEqual(fixture,before);
  assert.equal(result.Metadata.SourcePolicy,config.permissionsBoundaryArn);
  assert.equal(result.Metadata.PreviousPolicy,fixture.input.Policy.Arn);
  assert.equal(result.Metadata.WorkerRoleId,fixture.input.Role.RoleId);
  const policy=result.Resources.WorkerBoundary.Properties.PolicyDocument;
  assert.ok(JSON.stringify(policy).length<=6144);
  checkParameterGuard(policy);
  assert.ok(!JSON.stringify(policy).includes(parent));
  for (const rule of fixture.input.PolicyVersion.Document.Statement) {
    assert.ok(policy.Statement.some(s=>JSON.stringify(s)===JSON.stringify(rule)));
  }
  const dns=policy.Statement.filter(s=>[s.Action].flat().some(a=>a?.startsWith('route53:')));
  assert.ok(dns.some(s=>s.Sid==='ProtectDNS' && s.Effect==='Deny'));
  const names='route53:ChangeResourceRecordSetsNormalizedRecordNames';
  const types='route53:ChangeResourceRecordSetsRecordTypes';
  const actions='route53:ChangeResourceRecordSetsActions';
  const ctx={ [names]:[app], [types]:['A'], [actions]:['CREATE','UPSERT','DELETE'] };
  const change=(patch={},resource=child)=>allows(dns,'route53:ChangeResourceRecordSets',resource,{...ctx,...patch});
  assert.ok(change());
  assert.ok(!change({},parent));
  for (const key of [names,types,actions]) {
    assert.ok(!change({[key]:undefined}));
    assert.ok(!change({[key]:[]}));
  }
  for (const name of [reserved,config.projectDns.domain,'_validation.'+app,'\\052.'+app])
    assert.ok(!change({[names]:[app,name]}));
  assert.ok(!change({[types]:['A','NS']}));
  assert.ok(!change({[actions]:['UPDATE']}));
  assert.throws(()=>upgrade({...fixture,destination:{...fixture.destination,projectDns:config.projectDns}}),/review required/);
});

test('a near-capacity discovery review upgrades without losing protected inventory or repeating validation names', () => {
  const previous=source(), rules=previous.PolicyVersion.Document.Statement;
  // Synthetic administration denies and a large protected inventory. The
  // installed review must still reconstruct byte for byte before compaction.
  rules.find(s=>[s.Action].flat().includes('organizations:*')).Action.push(
    'autoscaling:StartInstanceRefresh','servicecatalog:UpdateConstraint',
    'servicecatalog:UpdateProvisionedProduct','servicecatalog:ExecuteProvisionedProduct*',
    'ssm:CreateAssociation*','ssm:UpdateAssociation','ssm:StartAssociationsOnce',
    'ssm:RegisterTaskWithMaintenanceWindow','ssm:UpdateMaintenanceWindowTask');
  rules.find(s=>s.NotResource).Action.push('ssm:*teDocument*','ssm:ModifyDocumentPermission','ssm:StartAutomationExecution');
  const inventory={...protect,Resource:Array.from({length:32},(_,i)=>
    'arn:aws:s3:::protected-example-'+i+'/'+String(i).padStart(48,'0'))};
  rules.push(inventory);
  const size=doc=>JSON.stringify(doc).length;
  const discovery=()=>render(previous).Resources.WorkerBoundary.Properties.PolicyDocument;
  inventory.Resource[0]+='a'.repeat(5726-size(discovery()));
  const fixture=upgradeInput(previous);
  assert.equal(size(fixture.input.PolicyVersion.Document),5726);
  const protectedRecords=['reserved.'+config.projectDns.domain,
    ...Array.from({length:20},(_,i)=>'_validation'+i+'.'+config.projectDns.domain)];
  fixture.destination.projectDns={...config.projectDns,protectedRecords};
  // The extra parameter fence does not fit the former limit case. Never
  // silently remove a protection. Check a second, slightly smaller fixture.
  assert.throws(()=>upgrade(fixture),/exceeds 6,144/);
  inventory.Resource[0]=inventory.Resource[0].slice(0,-100);
  const next=upgradeInput(previous);
  next.destination.projectDns={...config.projectDns,protectedRecords};
  const result=upgrade(next).Resources.WorkerBoundary.Properties.PolicyDocument;
  checkParameterGuard(result);
  assert.ok(size(result)<=6144);
  assert.ok(result.Statement.some(s=>JSON.stringify(s)===JSON.stringify(inventory)));
  for (const service of ['autoscaling','servicecatalog'])
    assert.ok(result.Statement.some(s=>s.Effect==='Deny' && !s.Condition && s.Resource==='*' &&
      [s.Action].flat().includes(service+':*')));
  const dns=result.Statement.filter(s=>[s.Action].flat().some(a=>a?.startsWith('route53:')));
  const names='route53:ChangeResourceRecordSetsNormalizedRecordNames';
  const context={ [names]:['app.'+config.projectDns.domain],
    'route53:ChangeResourceRecordSetsRecordTypes':['CNAME'],'route53:ChangeResourceRecordSetsActions':['UPSERT'] };
  assert.ok(allows(dns,'route53:ChangeResourceRecordSets',child,context));
  for(const name of protectedRecords)
    assert.ok(!allows(dns,'route53:ChangeResourceRecordSets',child,{...context,[names]:[...context[names],name]}));
  next.input.PolicyVersion.Document.Statement.pop();
  assert.throws(()=>upgrade(next),/differs from the reviewed discovery boundary/);
});

test('rejects changes to the prior review, live shared or attached policy, worker identity and DNS scope', () => {
  for (const mutate of [
    ({input}) => delete input.Previous,
    ({input}) => delete input.Shared,
    ({input}) => delete input.Role.RoleId,
    ({input}) => input.Role.RoleId += 'changed',
    ({input}) => input.Role.Arn += 'changed',
    ({input}) => input.Role.PermissionsBoundary.PermissionsBoundaryArn = config.permissionsBoundaryArn,
    ({input}) => input.Previous.Role.PermissionsBoundary.PermissionsBoundaryArn = input.Policy.Arn,
    ({input}) => input.Previous.PolicyVersion.Document.Statement.pop(),
    ({input}) => input.Shared.Policy.PolicyId += 'changed',
    ({input}) => input.Shared.Policy.Arn += 'changed',
    ({input}) => input.Shared.PolicyVersion.IsDefaultVersion = false,
    ({input}) => input.Shared.Policy.DefaultVersionId = input.Shared.PolicyVersion.VersionId = 'v4',
    ({input}) => input.Shared.PolicyVersion.Document.Statement.pop(),
    ({input}) => input.Policy.PermissionsBoundaryUsageCount = 2,
    ({input}) => input.Policy.AttachmentCount = 1,
    ({input}) => input.Policy.Arn += 'changed',
    ({input}) => input.Policy.DefaultVersionId = 'v2',
    ({input}) => input.PolicyVersion.IsDefaultVersion = false,
    ({input}) => input.PolicyVersion.Document.Statement.pop(),
    ({input}) => input.PolicyVersion.Document.Statement.push({Effect:'Allow',Action:'*',Resource:'*'}),
    ({stack}) => stack.Resources.WorkerRole.Properties.PermissionsBoundary += 'changed',
    ({destination}) => delete destination.projectDns.nativeRecords,
    ({destination}) => destination.projectDns.zoneId = 'ZDIFFERENT',
  ]) {
    const fixture = upgradeInput();
    mutate(fixture);
    assert.throws(() => upgrade(fixture), /review required/, String(mutate));
  }
});

const parameterRoot = 'arn:aws:ssm:us-east-1:' + account + ':parameter/factory/' + scope + '/projects/';
function checkParameterGuard(doc) {
  const guards=doc.Statement.filter(s=>s.Effect==='Deny' && s.Action==='ssm:*');
  assert.deepEqual(guards,[{Effect:'Deny',Action:'ssm:*',NotResource:parameterRoot+'*'}]);
  const ceiling=[{Effect:'Allow',Action:'*',Resource:'*'},...guards];
  for (const operation of ['GetParameter','PutParameter','DeleteParameter']) {
    const op='ssm:'+operation;
    assert.ok(allows(ceiling,op,parameterRoot+'app/settings',{}));
    for (const target of [parameterRoot.replace('/projects/','/platform/'),
      parameterRoot.replace('us-east-1','us-west-2'),parameterRoot.replace(account,'222222222222'),
      parameterRoot.replace(scope,'unrelated')]) assert.ok(!allows(ceiling,op,target+'settings',{}));
  }
  assert.ok(!allows(ceiling,'ssm:SendCommand','*',{}));
  assert.ok(!allows(ceiling,'ssm:StartSession','arn:aws:ec2:us-east-1:'+account+':instance/i-00000000',{}));
  assert.ok(!allows(ceiling,'ssm:GetParametersByPath',parameterRoot.slice(0,-1),{}));
}

function installedDirect(length=5885) {
  const fresh=source();
  const destination={...config,projectDns:{...config.projectDns,protectedRecords:['reserved.'+config.projectDns.domain]}};
  const doc=render(fresh,destination).Resources.WorkerBoundary.Properties.PolicyDocument;
  // Reproduce an installed, compacted direct-DNS worker policy.
  doc.Statement=doc.Statement.filter(s=>!['ssm','autoscaling','servicecatalog'].some(service=>
    [s.Action].flat().some(a=>a?.startsWith(service+':'))));
  doc.Statement.find(s=>[s.Action].flat().includes('organizations:*')).Action.push('autoscaling:*','servicecatalog:*','ssm:*');
  const inventory = { Effect:'Deny', Action:'*', Resource:Array.from({length:25},(_,i)=>'arn:aws:s3:::other-'+i) };
  doc.Statement.push(inventory);
  const pad = length - JSON.stringify(doc).length;
  for(let i=0;i<25;i++) inventory.Resource[i]+= 'x'.repeat(Math.floor(pad/25)+(i<pad%25?1:0));
  assert.equal(JSON.stringify(doc).length,length);
  const Arn = iam+'policy/factory-boundaries/'+scope+'/perottino-co-dev-employee-boundary-'+digest(JSON.stringify(doc)).slice(0,16);
  destination.workerPermissionsBoundaryArn=Arn;
  const stack=structuredClone(hosted);
  stack.Resources.WorkerRole.Properties.PermissionsBoundary=Arn;
  const Role=structuredClone(role);
  Role.RoleId='AROA123456789EXAMPLE';
  Role.PermissionsBoundary.PermissionsBoundaryArn=Arn;
  const input={ Role, Policy:{Arn, PolicyId:'ANPA987654321EXAMPLE', DefaultVersionId:'v1',
    AttachmentCount:0, PermissionsBoundaryUsageCount:1},
    PolicyVersion:{VersionId:'v1',IsDefaultVersion:true,Document:doc} };
  return { input,destination,stack };
}

function parameters({input,destination,stack}) {
  const bytes=Buffer.from(JSON.stringify(input));
  return workerParameterBoundaryCandidate(destination,stack,bytes,digest(bytes));
}

test('the direct-DNS upgrade changes only SSM in a near-capacity installed worker policy',()=>{
  const fixture=installedDirect(), before=structuredClone(fixture);
  const {input}=fixture;
  const result=parameters(fixture);
  assert.deepEqual(fixture,before);
  assert.equal(result.Metadata.PreviousPolicy,input.Policy.Arn);
  assert.equal(result.Metadata.PreviousPolicyId,input.Policy.PolicyId);
  assert.equal(result.Metadata.PreviousVersion,input.PolicyVersion.VersionId);
  assert.equal(result.Metadata.WorkerRole,input.Role.Arn);
  assert.equal(result.Metadata.WorkerRoleId,input.Role.RoleId);
  const policy=result.Resources.WorkerBoundary.Properties;
  const doc=policy.PolicyDocument;
  assert.ok(JSON.stringify(doc).length<=6144);
  assert.notEqual(iam+'policy'+policy.Path+policy.ManagedPolicyName,input.Policy.Arn);
  assert.equal(result.Metadata.PolicySHA256,digest(JSON.stringify(doc)));
  checkParameterGuard(doc);
  const expected=structuredClone(input.PolicyVersion.Document);
  const admin=expected.Statement.find(s=>[s.Action].flat().includes('organizations:*'));
  admin.Action=admin.Action.filter(a=>a!=='ssm:*');
  assert.deepEqual({...doc,Statement:doc.Statement.slice(0,-1)},expected);
  input.Upgrade='project-parameters';
  assert.deepEqual(upgrade(fixture).Resources,result.Resources);
  input.PreviousDocument=structuredClone(input.PolicyVersion.Document);
  input.PolicyVersion.Document={Statement:input.PolicyVersion.Document.Statement,Version:'2012-10-17'};
  assert.deepEqual(parameters(fixture).Resources,result.Resources);
  assert.throws(()=>parameters(installedDirect(6110)),/exceeds 6,144/);
});

test('reject unverified employee, DNS, policy version, digest and content before granting a parameter namespace',()=>{
  const clean=installedDirect();
  assert.throws(()=>workerParameterBoundaryCandidate(clean.destination,clean.stack,Buffer.from('{}'),'0'.repeat(64)),/SHA-256/);
  for (const change of [
    x=>delete x.input.Role.RoleId,
    x=>x.input.Role.Arn+='x',
    x=>x.input.Role.PermissionsBoundary.PermissionsBoundaryArn=config.permissionsBoundaryArn,
    x=>x.stack.Resources.WorkerRole.Properties.PermissionsBoundary+='x',
    x=>x.input.Policy.PermissionsBoundaryUsageCount=2,
    x=>x.input.Policy.AttachmentCount=1,
    x=>x.input.Policy.DefaultVersionId='v2',
    x=>x.input.PolicyVersion.IsDefaultVersion=false,
    x=>x.input.PolicyVersion.Document.Statement.pop(),
    x=>x.input.PreviousDocument=source().PolicyVersion.Document,
    x=>x.destination.projectDns.zoneId='ZCHANGED',
    x=>x.destination.projectDns.protectedRecords=[],
    x=>x.destination.projectDns=config.projectDns,
    x=>x.destination.permissionsBoundaryArn=x.input.Policy.Arn,
    x=>x.destination.account='222222222222',
  ]) {
    const fixture=structuredClone(clean);
    change(fixture);
    assert.throws(()=>parameters(fixture),/review required/,String(change));
  }
});

test('a fresh long-path installation fences Parameter Store while retaining individual SSM denials',()=>{
  const replace=value=>JSON.parse(JSON.stringify(value).replaceAll(scope,scope.replace('-dev','-staging')));
  const fixture=replace(source()), stack=replace(hosted);
  const c={...config, projectDns:{...config.projectDns, protectedRecords:[]}};
  const privateParameter=parameterRoot.replace(scope,scope.replace('-dev','-staging'))+'existing';
  const protectedRule={Effect:'Deny', Action:'ssm:GetParameter', Resource:privateParameter};
  fixture.PolicyVersion.Document.Statement.push(protectedRule);
  const bytes=Buffer.from(JSON.stringify(fixture));
  const result=workerBoundaryCandidate(c,stack,bytes,digest(bytes));
  const doc=result.Resources.WorkerBoundary.Properties.PolicyDocument;
  assert.ok(doc.Statement.some(s=>JSON.stringify(s)===JSON.stringify(protectedRule)));
  assert.ok(doc.Statement.some(s=>s.Action==='ssm:*' && s.NotResource===replace(parameterRoot)+'*'));
  assert.ok(JSON.stringify(doc).length<=6144);
});
