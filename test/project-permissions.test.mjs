import assert from 'node:assert/strict';
import test from 'node:test';
import { allows } from '../scripts/employee-policy-eval.mjs';
import { projectComputeStatements } from '../infra/project-compute.mjs';
import { projectDeploymentAccess, projectManagedPolicies, applicationRolePolicy, managedPolicy,
  packWorkloadStatements } from '../infra/project-permissions.mjs';

const target = { account: '111111111111', region: 'us-east-1',
  scope: '11111111-1111-4111-8111-111111111111-dev', factoryScopedNames: true };
const role = 'arn:aws:iam::111111111111:role/factory/' + target.scope + '/application-runtime';
const access = projectDeploymentAccess(target);
const inline = access.workerStatements(role);
const managed = projectManagedPolicies(target);
const worker = [...inline, ...managed.flatMap(p => p.document.Statement)];
const arnFor = (service, name) => 'arn:aws:' + service + ':' + target.region + ':' + target.account + ':' + name;
const occurrences = (policy, action) => policy.filter(s => s.Effect==='Allow' && [s.Action].flat().includes(action));
const match = (value,pattern) => new RegExp('^'+pattern.split('*').map(RegExp.escape).join('.*')+'$','i').test(value);
const applicable = (op,resource,effect='Allow') => worker.filter(s => s.Effect===effect &&
  (s.NotAction ? !s.NotAction.some(action=>match(op,action)) : [s.Action].flat().some(action=>match(op,action))) &&
  (s.NotResource ? !match(resource,s.NotResource) : [s.Resource].flat().some(arn=>match(resource,arn))));

test('native resource namespaces distinguish company workloads, accounts, regions and other installations', () => {
  assert.equal(access.prefix, 'factory-' + target.scope + '-r-work-');
  assert.equal(projectDeploymentAccess({ ...target, factoryScopedNames: false }).prefix, 'perottino-co-dev-app-');
  assert.ok((access.prefix + 'hello').length <= 64);
  assert.match(access.bucketPrefix, /^perottino-co-dev-app-[a-f0-9]{12}-$/);
  for (const delta of [{ account: '222222222222' }, { region: 'eu-west-1' },
    { scope: '22222222-2222-4222-8222-222222222222-dev' }]) {
    assert.notEqual(projectDeploymentAccess({ ...target, ...delta }).bucketPrefix, access.bucketPrefix);
  }
  assert.throws(() => projectDeploymentAccess({ ...target, account: '*' }));
  assert.throws(() => projectDeploymentAccess({ ...target, region: '*' }));
  assert.throws(() => access.workerStatements('arn:aws:iam::111111111111:role/*'));
  assert.throws(() => access.workerStatements('arn:aws:iam::222222222222:role/other'));
});

test('CloudFormation uses caller credentials and service roles remain bound to the selected recipient', () => {
  const stack = arnFor('cloudformation', 'stack/' + access.prefix + '*/*');
  const fn = arnFor('lambda', 'function:' + access.prefix + '*');
  const table = arnFor('dynamodb', 'table/' + access.prefix + '*');
  const definitions = arnFor('ecs','task-definition/' + access.prefix + '*:*');
  const paths = new Map([['l','lambda'],['e','ecs-tasks'],['b','codebuild'],['s','states']].map(([id,service])=>
    ['arn:aws:iam::'+target.account+':role/factory/'+target.scope+'/work/'+access.prefix+id+'???????',service+'.amazonaws.com']));
  paths.set(role,'lambda.amazonaws.com');
  const permitted = new Set([stack, fn, table, definitions, ...paths.keys()]);
  for (const s of inline.filter(s=>s.Effect==='Allow')) {
    for (const a of [s.Action].flat()) if (a.includes('*')) assert.ok(['lambda:Get*','lambda:List*','dynamodb:Describe*'].includes(a));
    for (const r of [s.Resource].flat()) assert.ok(permitted.has(r), r);
  }
  for (const a of ['CreateStack','UpdateStack','CreateChangeSet','DeleteStack']) {
    const [s] = occurrences(worker, 'cloudformation:' + a);
    assert.equal(s.Resource, stack);
    assert.equal(s.Condition.Null['cloudformation:RoleArn'], 'true');
  }
  const pass = occurrences(inline, 'iam:PassRole');
  assert.deepEqual(new Map(pass.flatMap(s=>[s.Resource].flat().map(r=>[r,s.Condition.StringEquals['iam:PassedToService']]))),paths);
  assert.ok(worker.filter(s=>s.Effect==='Allow').every(s => [s.Action].flat().every(a => !/^sts:|^iam:(?!(?:PassRole|GetRole)$)/.test(a))));
  for (const a of ['cloudformation:ListStacks','lambda:ListFunctions','s3:ListAllMyBuckets']) {
    assert.ok(occurrences(worker, a).some(s=>s.Resource==='*' && s.Condition.StringEquals['aws:RequestedRegion']===target.region), a);
  }
  assert.ok(occurrences(worker, 'lambda:CreateFunctionUrlConfig').length);
  assert.ok(occurrences(worker, 'cloudformation:ExecuteChangeSet').length);
  assert.deepEqual(occurrences(worker, 'lambda:AddPermission').map(s => [s.Resource,s.Condition]),
    [[fn, { StringEquals: { 'lambda:Principal': ['*', 'apigateway.amazonaws.com','events.amazonaws.com'] } }]]);
});

test('employees can publish and roll back project versions and transact on app data without account administration', () => {
  const fn = arnFor('lambda', 'function:' + access.prefix + '*');
  for (const action of ['PublishVersion','ListVersionsByFunction','CreateAlias','GetAlias','ListAliases','UpdateAlias','DeleteAlias']) {
    assert.ok(applicable('lambda:'+action,fn).some(s=>s.Resource===fn));
    assert.equal(occurrences(access.runtimeStatements, 'lambda:' + action).length, 0);
  }
  for (const policy of [worker, access.runtimeStatements]) {
    assert.deepEqual(occurrences(policy, 'dynamodb:ConditionCheckItem').map(s => s.Resource),
      [arnFor('dynamodb', 'table/' + access.prefix + '*')]);
    const actions = policy.filter(s=>s.Effect==='Allow').flatMap(s => s.Action);
    assert.ok(!actions.some(a => /^(route53|route53domains|organizations|cloudfront):/.test(a)));
  }
});

test('ownership tags accompany resource creation, and protected tag keys cannot be dropped', () => {
  const request = Object.fromEntries(Object.entries(access.tags).map(([k,v]) => ['aws:RequestTag/' + k,v]));
  const targets = {
    cloudformation:'stack/'+access.prefix+'web/123', lambda:'function:'+access.prefix+'web',
    dynamodb:'table/'+access.prefix+'web', logs:'log-group:/aws/lambda/'+access.prefix+'web',
    sqs:access.prefix+'web', ecr:'repository/'+access.prefix+'web', sns:access.prefix+'web',
  };
  for (const action of ['cloudformation:CreateStack','cloudformation:UpdateStack','cloudformation:CreateChangeSet',
    'lambda:CreateFunction','dynamodb:CreateTable','logs:CreateLogGroup','sqs:CreateQueue','ecr:CreateRepository','sns:CreateTopic']) {
    const service = action.split(':')[0];
    const arn = arnFor(service,targets[service]);
    assert.ok(allows(worker,action,arn,request),action);
    for (const key of Object.keys(request)) {
      assert.ok(!allows(worker,action,arn,{ ...request,[key]:undefined }),action+' missing '+key);
      assert.ok(!allows(worker,action,arn,{ ...request,[key]:'unrelated' }),action+' incorrect '+key);
    }
  }
  for (const service of ['cloudformation','lambda','dynamodb','logs','sns','ecr']) {
    const arn=arnFor(service,targets[service]);
    assert.ok(allows(worker, service+':TagResource', arn, request));
    for (const key of Object.keys(access.tags)) {
      assert.ok(!allows(worker,service+':TagResource',arn,{ ...request,['aws:RequestTag/'+key]:'unrelated' }));
      assert.ok(!allows(worker,service+':TagResource',arn,{ ...request,['aws:ResourceTag/'+key]:'unrelated' }));
      assert.ok(!allows(worker,service+':UntagResource',arn,{ 'aws:TagKeys':[key.toUpperCase()] }));
    }
  }
});

test('project code can use its data and logs without receiving the worker deployment role', () => {
  for (const a of ['dynamodb:GetItem','dynamodb:PutItem','s3:GetObject','s3:PutObject','logs:PutLogEvents']) {
    assert.equal(occurrences(access.runtimeStatements, a).length, 1);
  }
  for (const s of access.runtimeStatements) for (const a of [s.Action].flat()) assert.match(a, /^(dynamodb|s3|logs|sqs|sns|events|xray):/);
  for (const a of ['s3:DeleteBucket','dynamodb:DeleteTable','cloudformation:CreateStack','iam:PassRole']) {
    assert.equal(occurrences(access.runtimeStatements, a).length, 0);
  }
});

test('the worker provisions queues and consumers, while runtimes only poll tagged queues and cannot manage triggers',()=>{
  const queue=arnFor('sqs',access.prefix+'*');
  const runtime=applicationRolePolicy(target).document.Statement;
  for (const action of ['sqs:CreateQueue','sqs:SetQueueAttributes','sqs:DeleteQueue','lambda:CreateFunction','lambda:UpdateFunctionCode','lambda:DeleteFunction']) {
    assert.ok(applicable(action,action.startsWith('sqs:')?queue:arnFor('lambda','function:'+access.prefix+'test')).length);
    assert.equal(occurrences(runtime,action).length,0);
  }
  for (const statements of [worker,runtime,access.runtimeStatements]) {
    if (statements!==worker) assert.ok(!statements.flatMap(s=>s.Action).some(a=>/EventSourceMapping/.test(a)));
    for (const action of ['sqs:ReceiveMessage','sqs:DeleteMessage','sqs:GetQueueAttributes']) {
      const [grant]=occurrences(statements,statements===worker?'sqs:*':action);
      assert.ok([grant.Resource].flat().includes(queue));
      for(const [key,value] of Object.entries(access.tags)) assert.equal(grant.Condition.StringEquals['aws:ResourceTag/'+key],value);
    }
  }
});

test('release packing uses spare document capacity and preserves statement conditions and denies',()=>{
  const s=(size,key,Effect='Allow')=>({Effect,Action:'test:'+key,Resource:'x'.repeat(size),Condition:{StringEquals:{key}}});
  const groups={one:[s(3500,'a'),s(3500,'b')],two:[s(2000,'c','Deny')]}, extra=[s(1300,'d')];
  const pack=packWorkloadStatements(groups,extra);
  assert.equal(Object.keys(pack).length,2);
  assert.deepEqual(new Set(Object.values(pack).flat()),new Set([...Object.values(groups).flat(),...extra]));
  assert.throws(()=>packWorkloadStatements({},[s(6200,'big')]),/6,144/);
  assert.throws(()=>packWorkloadStatements({},Array.from({length:21},(_,i)=>s(4000,String(i)))),/attachments/);
  assert.throws(()=>managedPolicy(target,'invalid',[{Effect:'Allow',Resource:'*'}]),/Invalid managed policy/);
  assert.throws(()=>managedPolicy(target,'empty',[]),/Invalid IAM policy size/);
});

test('the worker provisions only owned, bounded roles and passes each role to its designated service', () => {
  const boundary='arn:aws:iam::'+target.account+':policy/boundary';
  const config={ ...target, permissionsBoundaryArn:boundary };
  const installed = ['ecs-tasks','ecs-tasks','codebuild','states'].map((service,i)=>({
    principal:service+'.amazonaws.com', arn: role+'-'+i,
  }));
  const rules=[...projectDeploymentAccess(config).workerStatements(role,installed),
    ...projectManagedPolicies(config).flatMap(p=>p.document.Statement)];
  const path='arn:aws:iam::'+target.account+':role/factory/'+target.scope+'/work/'+access.prefix;
  const request=Object.fromEntries(Object.entries(access.tags).map(([k,v])=>['aws:RequestTag/'+k,v]));
  const owned=Object.fromEntries(Object.entries(access.tags).map(([k,v])=>['aws:ResourceTag/'+k,v]));
  const app=path+'e123abcd';
  const create={ ...request,'iam:PermissionsBoundary':boundary };
  const attach={ ...owned,'iam:PermissionsBoundary':boundary,'iam:PolicyARN':applicationRolePolicy(config).arn };
  for(const [op,context] of [['CreateRole',create],['TagRole',request],['AttachRolePolicy',attach],['DetachRolePolicy',attach],['DeleteRole',attach]]) {
    const accepts=(arn,c)=>allows(rules,'iam:'+op,arn,c);
    assert.ok(accepts(app,context),op);
    assert.ok(!accepts(role,context),op);
    assert.ok(!accepts(app.replace('/work/','/other/'),context),op);
    if(op!=='TagRole')assert.ok(!accepts(app,{...context,'iam:PermissionsBoundary':boundary+'-foreign'}),op);
    if(op.endsWith('Policy'))assert.ok(!accepts(app,{...context,'iam:PolicyARN':boundary}),op);
    for(const key of Object.keys(op==='CreateRole'||op==='TagRole'?request:owned)) {
      assert.ok(!accepts(app,{...context,[key]:undefined}),op);
      assert.ok(!accepts(app,{...context,[key]:'other'}),op);
    }
  }
  for(const service of ['lambda','ecs-tasks','codebuild','states']) {
    const pass={ 'iam:PassedToService':service+'.amazonaws.com' };
    assert.equal(allows(rules,'iam:PassRole',app,pass),service==='ecs-tasks');
    for(const {arn,principal} of installed) assert.equal(allows(rules,'iam:PassRole',arn,pass),pass['iam:PassedToService']===principal);
  }
  assert.equal(occurrences(rules,'ecs:RunTask').length,1);
  assert.equal(occurrences(rules,'ecs:CreateService').length,1);
  assert.equal(occurrences(rules,'lambda:CreateEventSourceMapping').length,1);
  assert.ok(!allows(worker,'iam:CreateRole',app,create));
  assert.throws(()=>projectManagedPolicies({...config,permissionsBoundaryArn:'*'}),/Invalid application role policies/);
});

test('longer region and installation names compact only equivalent grants without widening authority',()=>{
  const staging={...target,region:'ap-southeast-2',scope:target.scope.replace('-dev','-staging'),resourceNamePrefix:'a'.repeat(32)};
  const full={...target,projectDns:{domain:'apps.co.example.org',zoneId:'ZEXAMPLE',
    certificateArn:'arn:aws:acm:us-east-1:111111111111:certificate/11111111-1111-4111-8111-111111111111',
    sites:[{host:'game',functionName:access.prefix+'game'}]}};
  const native={...full,projectDns:{...full.projectDns,zoneId:'ZEXAMPLE0123456789543',
    nativeRecords:{createOnly:['game']}}};
  for (const original of [staging,full,native]) for (const permissionsBoundaryArn of [undefined,'arn:aws:iam::111111111111:policy/boundary']) {
    const config = { ...original, permissionsBoundaryArn };
    const runtime=applicationRolePolicy(config).document;
    assert.ok(JSON.stringify(runtime).length<=6144);
    const policies=projectManagedPolicies(config);
    assert.ok(policies.length<=20);
    assert.ok(policies.every(p=>JSON.stringify(p.document).length<=6144));
  }
  const s=(Action,Resource)=>({Effect:'Allow',Action,Resource});
  const a='a'.repeat(2700), b='b'.repeat(2700);
  const result=managedPolicy(target,'merge',[s('s3:GetObject',a),s('s3:PutObject',a),s('s3:GetObject',b)]);
  assert.deepEqual(result.document.Statement,[s(['s3:GetObject','s3:PutObject'],a),s('s3:GetObject',b)]);
});

test('packed log grants preserve each action, resource and ownership check', () => {
  // Request tag values are enforced across the entire role. Compare remaining
  // conditions, then explicitly check each key for absence and wrong values.
  const unpack = statements => statements.flatMap(({ Effect, Action, Resource, Condition }) => {
    const fields=Object.entries(Condition??{}).flatMap(([op,checks])=>Object.entries(checks)
      .filter(([key])=>!key.startsWith('aws:RequestTag/')).map(([key,v])=>[op,key,v])).sort();
    return [Action ?? []].flat().filter(a=>a.startsWith('logs:')).flatMap(a=>
      [Resource].flat().map(r=>JSON.stringify([Effect,a,r,fields])));
  }).sort();
  const request=Object.fromEntries(Object.entries(access.tags).map(([k,v])=>['aws:RequestTag/'+k,v]));
  for(const group of ['/aws/codebuild/','/aws/lambda/','/ecs/']) {
    const arn=arnFor('logs','log-group:'+group+access.prefix+'test');
    assert.ok(allows(worker,'logs:CreateLogGroup',arn,request));
    for(const key of Object.keys(request)) {
      assert.ok(!allows(worker,'logs:CreateLogGroup',arn,{...request,[key]:undefined}));
      assert.ok(!allows(worker,'logs:CreateLogGroup',arn,{...request,[key]:'foreign'}));
    }
  }
  const compute = projectComputeStatements({ ...target, ...access });
  assert.deepEqual(unpack(managed.flatMap(p => p.document.Statement)),
    unpack([...access.storage, ...access.services, ...access.publicApi, ...access.inspection, ...compute]));
});

test('S3 bucket and object wildcards cannot bypass private tagged creation in the target region', () => {
  for (const region of ['us-east-1','eu-west-1']) {
    const config = { ...target, region };
    const p = projectDeploymentAccess(config);
    const policy = [...p.workerStatements(role), ...projectManagedPolicies(config).flatMap(m=>m.document.Statement)];
    const bucket = 'arn:aws:s3:::'+p.bucketPrefix+'web';
    const tags = Object.fromEntries(Object.entries(p.tags).map(([k,v])=>['aws:RequestTag/'+k,v]));
    const create = context=>allows(policy,'s3:CreateBucket',bucket,context);
    for (const owner of [undefined,target.account]) {
      const context = { ...tags,'aws:RequestedRegion':region,'s3:ResourceAccount':owner,
        ...(region!=='us-east-1' && {'s3:LocationConstraint':region}) };
      assert.ok(create(context));
      for (const key of Object.keys(tags)) {
        assert.ok(!create({...context,[key]:undefined}),key);
        assert.ok(!create({...context,[key]:'foreign'}),key);
      }
      if (region!=='us-east-1') assert.ok(!create({...context,'s3:LocationConstraint':undefined}));
      for (const [key,value] of Object.entries({
        's3:LocationConstraint':'us-west-2','aws:RequestedRegion':'us-west-2','s3:ResourceAccount':'222222222222',
        's3:x-amz-acl':'public-read','s3:x-amz-object-ownership':'ObjectWriter','s3:x-amz-grant-read':'foreign',
      })) assert.ok(!create({...context,[key]:value}),key);
    }
  }
});

test('only the worker can manage project bucket policies and public access protections stay intact', () => {
  const bucket = 'arn:aws:s3:::'+access.bucketPrefix+'web';
  const context = {'aws:RequestedRegion':target.region,'s3:ResourceAccount':target.account};
  const protectedPolicy = projectManagedPolicies({...target,protectedResourceArns:[bucket]}).flatMap(m=>m.document.Statement);
  const runtimes = [access.runtimeStatements,applicationRolePolicy(target).document.Statement];
  for (const policy of [worker,...runtimes]) {
    assert.ok(allows(policy,'s3:GetObject',bucket+'/index.html',context));
    assert.ok(!allows(policy,'s3:GetObject',bucket+'/index.html',{...context,'s3:ResourceAccount':'222222222222'}));
    assert.ok(!allows(policy,'s3:GetObject',bucket+'/index.html',{...context,'aws:RequestedRegion':'eu-west-1'}));
    assert.ok(!allows(policy,'s3:PutAccountPublicAccessBlock','*',context));
  }
  for (const action of ['s3:PutBucketPolicy','s3:DeleteBucketPolicy','s3:PutBucketWebsite']) {
    assert.ok(allows(worker,action,bucket,context),action);
    assert.ok(!allows(worker,action,'arn:aws:s3:::personal-site',context));
    assert.ok(!allows(protectedPolicy,action,bucket,context));
    for (const policy of runtimes) {
      assert.ok(!allows(policy,action,bucket,context));
    }
    for (const extra of [{'s3:ResourceAccount':undefined},{'s3:ResourceAccount':'222222222222'},
      {'aws:RequestedRegion':'eu-west-1'},{'aws:ResourceTag/perottino:protected':'true'},
      {'aws:ResourceTag/perottino:purpose':'unrelated'}]) {
      assert.ok(!allows(worker,action,bucket,{...context,...extra}));
    }
  }
  for (const op of ['PutBucketAcl','PutBucketOwnershipControls','PutBucketPublicAccessBlock','PutBucketTagging',
    'PutBucketObjectLockConfiguration','PutReplicationConfiguration','UntagResource']) {
    assert.ok(!allows(worker,'s3:'+op,bucket,context),op);
  }
  for (const op of ['PutObjectAcl','PutObjectVersionAcl','PutObjectRetention','PutObjectLegalHold','BypassGovernanceRetention']) {
    assert.ok(!allows(worker,'s3:'+op,bucket+'/index.html',context),op);
  }
  assert.ok(allows(worker,'s3:UntagResource',bucket,{...context,'aws:TagKeys':['app:version']}));
  for (const key of Object.keys(access.tags)) {
    assert.ok(!allows(worker,'s3:UntagResource',bucket,{...context,'aws:TagKeys':['app:version',key]}));
    assert.ok(!allows(worker,'s3:TagResource',bucket,{...context,['aws:RequestTag/'+key]:'foreign'}));
  }
});

test('employee policies are immutable, regional and fit both IAM quotas', () => {
  for (const config of [target, { ...target, region:'eu-west-1' }, { ...target, factoryScopedNames:false }]) {
    const policies = projectManagedPolicies(config);
    assert.ok(policies.length <= 20 && policies.length >= 1);
    assert.deepEqual(policies, projectManagedPolicies(config));
    assert.equal(new Set(policies.map(x=>x.arn)).size, policies.length);
    for (const p of policies) {
      assert.equal(p.path, '/factory/'+target.scope+'/');
      assert.equal(p.arn, 'arn:aws:iam::'+target.account+':policy'+p.path+p.name);
      assert.ok(JSON.stringify(p.document).length <= 6144);
      assert.ok(p.document.Statement.length);
      for (const s of p.document.Statement.filter(s=>s.Effect==='Allow')) {
        if(s.Action==='*') {
          assert.match(s.Sid,/^EmployeeNamedWorkloads\d+$/);
          assert.ok(s.Resource.every(r=>r.startsWith('arn:aws:') &&
            r.includes(':'+config.region+':'+config.account+':') &&
            r.endsWith(projectDeploymentAccess(config).prefix+'*') &&
            !['iam','sts','route53','ssm','ecs','s3'].includes(r.split(':')[2])));
          for(const [k,v] of Object.entries(access.tags)) {
            assert.equal(s.Condition.StringEquals['aws:RequestTag/'+k],v);
            assert.equal(s.Condition.StringEqualsIfExists['aws:ResourceTag/'+k],v);
          }
          continue;
        }
        if(s.NotAction) {
          assert.equal(s.Sid,'EmployeeOwnedResources');
          assert.equal(s.Resource,'*');
          for(const service of ['iam','sts','route53','organizations','ssm','secretsmanager','ec2','ecs','s3'])
            assert.ok(s.NotAction.includes(service+':*'));
          assert.deepEqual(s.Condition.StringEquals,{
            ...Object.fromEntries(Object.entries(access.tags).map(([k,v])=>['aws:ResourceTag/'+k,v])),
            'aws:ResourceAccount':config.account, 'aws:RequestedRegion':config.region,
          });
          continue;
        }
        for (const action of [s.Action].flat()) {
          assert.doesNotMatch(action,/^[^:]*[*?]|^(?:route53|organizations|sts):/);
          if (/[*?]/.test(action)) {
            if (s.Resource==='*') {
              if(action.startsWith('ec2:Describe')) {
                assert.match(action,/^ec2:Describe(?:(?:Address|InstanceType|Network|Route|SecurityGroup|Volume|Vpc)\*|\*(?:Gateways|PrefixLists))$/);
                assert.equal(s.Condition.StringEquals['ec2:Region'],config.region);
                continue;
              }
              assert.equal(action,'elasticloadbalancing:Describe*');
              assert.equal(s.Condition.StringEquals['aws:RequestedRegion'],config.region);
              continue;
            }
            assert.ok(![s.Resource].flat().includes('*'),action);
            const conditions=s.Condition?.StringEquals ?? {};
            if(action.startsWith('s3:')) assert.equal(conditions['s3:ResourceAccount'],config.account);
            else if(action==='states:*'&&s.Resource.includes(':execution:')) assert.ok(s.Resource.includes(access.prefix)||!config.factoryScopedNames);
            else if(['lambda:Get*','lambda:List*','dynamodb:Describe*'].includes(action)) assert.ok(s.Resource.endsWith((config.factoryScopedNames?access.prefix:projectDeploymentAccess(config).prefix)+'*'));
            else for (const [k,v] of Object.entries(access.tags)) assert.equal(conditions['aws:ResourceTag/'+k],v,action);
          }
          if(action==='iam:GetRole') {
            assert.equal(s.Resource.length,2);
            for (const arn of s.Resource) assert.match(arn,/^arn:aws:iam::111111111111:role\/aws-service-role\/(ecs|elasticloadbalancing)\.amazonaws\.com\/AWSServiceRoleFor(ECS|ElasticLoadBalancing)$/);
            continue;
          }
          if(action.startsWith('iam:')) {
            assert.equal(action,'iam:PassRole');
            assert.ok(s.Resource.startsWith('arn:aws:iam::'+config.account+':role/factory/'+config.scope+'/work/'));
            assert.ok(['lambda','codebuild','ecs-tasks','states'].some(k=>k+'.amazonaws.com'===s.Condition.StringEquals['iam:PassedToService']));
          }
          if(action.startsWith('secretsmanager:'))assert.ok([s.Resource].flat().filter(a=>a.includes(':secretsmanager:')).every(a=>a.endsWith(':secret:/factory/'+config.scope+'/projects/*')));
          if ([s.Resource].flat().includes('*')) {
            // Wildcard target permissions are only for regional discovery and recognized creation/dependency checks.
            if (/^[a-z0-9-]+:(?:Describe|List)\w+$/.test(action) && s.Condition?.StringEquals?.['aws:RequestedRegion']===config.region) continue;
            if(action==='lambda:CreateEventSourceMapping') {
              assert.equal(s.Condition.StringEquals['aws:RequestedRegion'],config.region);
              assert.equal(s.Condition.ArnLike['lambda:FunctionArn'],'arn:aws:lambda:'+config.region+':'+config.account+':function:'+projectDeploymentAccess(config).prefix+'*');
              continue;
            }
            assert.match(action,/^(?:logs:DescribeLogGroups|cloudwatch:PutMetricData|ecs:List(?:Services|Tasks)|elasticloadbalancing:Describe\w+|ec2:Describe\w+|ecr:GetAuthorizationToken|cognito-idp:(?:CreateUserPool|DescribeUserPoolDomain)|secretsmanager:ListSecrets|elasticfilesystem:CreateFileSystem|cloudformation:ValidateTemplate)$/);
          }
        }
      }
    }
  }
  // Region-neutral guards can be shared only when their entire document is identical.
  for (const p of projectManagedPolicies({...target,region:'eu-central-1'})) {
    const same = managed.find(m=>m.arn===p.arn);
    if (same) {
      assert.deepEqual(p.document,same.document);
      assert.doesNotMatch(JSON.stringify(p.document), /us-east-1/);
    }
  }
});

test('app log lifecycle, tagging and reserved capacity are independent of platform logs and Lambda', () => {
  const group = arnFor('logs','log-group:/aws/lambda/'+access.prefix+'*');
  for (const action of ['CreateLogGroup','DeleteLogGroup','ListTagsForResource','TagResource','FilterLogEvents','PutRetentionPolicy','DeleteRetentionPolicy']) {
    assert.deepEqual(occurrences(worker,'logs:'+action).flatMap(s=>s.Resource).sort(),[group,
      ...['/aws/codebuild/','/ecs/',...(['CreateLogGroup','TagResource'].includes(action)?['']:[])].map(path=>arnFor('logs','log-group:'+path+access.prefix+'*'))].sort());
  }
  for(const action of ['PutFunctionConcurrency','DeleteFunctionConcurrency','GetFunctionConcurrency']) {
    const [s]=applicable('lambda:'+action,arnFor('lambda','function:'+access.prefix+'game')).filter(s=>typeof s.Resource==='string');
    assert.equal(s.Resource,arnFor('lambda','function:'+access.prefix+'*'));
    if(!action.startsWith('Get'))assert.equal(s.Condition.StringEquals['aws:ResourceTag/perottino:purpose'],'project-workload');
  }
  for(const action of ['RollbackStack','ContinueUpdateRollback','CancelUpdateStack']) {
    assert.equal(occurrences(worker,'cloudformation:'+action)[0].Condition.Null['cloudformation:RoleArn'],'true');
  }
  assert.ok(applicable('s3:PutBucketTagging','arn:aws:s3:::'+access.bucketPrefix+'test','Deny').length);
  assert.equal(occurrences(worker,'s3:CreateBucket')[0].Condition.Null['aws:RequestTag/factory:s'],'false');
});

test('DNS, the platform, prior app namespace and unrelated infrastructure are outside employee grants', () => {
  const match=(arn,pattern)=>new RegExp('^'+pattern.replaceAll('*','.*').replaceAll('?','.')+'$').test(arn);
  for (const policy of [worker,access.runtimeStatements]) {
    for(const s of policy.filter(s=>s.Effect==='Allow')) {
      for(const resource of [s.Resource].flat()) {
        if (resource==='*') continue;
        for (const arn of ['arn:aws:route53:::hostedzone/EXAMPLE', 'arn:aws:s3:::personal-site/file',
          arnFor('dynamodb','table/platform'),arnFor('lambda','function:personal'),
          arnFor('logs','log-group:/aws/lambda/factory-'+target.scope+'-r-app-old'),
          arnFor('cloudformation','stack/factory-'+target.scope+'-r-events/abcd')]) {
          assert.ok(!match(arn,resource), arn+' matches '+resource);
        }
      }
    }
  }
  const [dns]=applicable('route53:ChangeResourceRecordSets','arn:aws:route53:::hostedzone/ZEXAMPLE','Deny');
  assert.equal(dns.Effect,'Deny');
  const [rest]=occurrences(worker,'apigateway:*');
  assert.deepEqual(rest.Resource,['restapis','apis'].map(type=>'arn:aws:apigateway:us-east-1::/'+type+'/*'));
  assert.equal(rest.Condition.StringEquals['aws:ResourceTag/factory:s'],target.scope);
  assert.equal(rest.Condition.StringEquals['aws:ResourceTag/perottino:purpose'],'project-workload');
  const subscriptions=applicable('sns:Subscribe',arnFor('sns',access.prefix+'test'),'Deny').filter(s=>s.Action==='sns:Subscribe');
  assert.equal(subscriptions.find(s=>s.Condition.StringNotEquals).Condition.StringNotEquals['sns:Protocol'],'sqs');
  assert.equal(subscriptions.find(s=>s.Condition.StringNotLike).Condition.StringNotLike['sns:Endpoint'],arnFor('sqs',access.prefix+'*'));
});

test('workflow roles, state machines and executions stay inside the project namespace', () => {
  const machine = arnFor('states', 'stateMachine:' + access.prefix + '*');
  const execution = arnFor('states', 'execution:' + access.prefix + '*:*');
  const [create] = occurrences(worker, 'states:CreateStateMachine');
  assert.equal(create.Resource, machine);
  for (const [k,v] of Object.entries(access.tags)) {
    assert.equal(create.Condition.Null['aws:RequestTag/'+k],'false');
    assert.equal(create.Condition.StringEqualsIfExists['aws:ResourceTag/'+k],v);
  }
  for (const action of ['states:StartExecution','states:StartSyncExecution','states:UpdateStateMachine*']) {
    const [grant]=applicable(action,machine);
    assert.equal(grant.Resource,machine);
    assert.deepEqual(grant.Condition.StringEquals,create.Condition.StringEqualsIfExists);
  }
  for (const action of ['states:DescribeExecution','states:StopExecution','states:RedriveExecution'])
    assert.deepEqual(applicable(action,execution).map(g=>g.Resource),[execution]);
  const roleGrants=occurrences(worker,'iam:PassRole').filter(s=>s.Condition.StringEquals['iam:PassedToService']==='states.amazonaws.com');
  assert.equal(roleGrants.length,1);
  assert.ok(roleGrants[0].Resource.endsWith('/work/'+access.prefix+'s???????'));
  assert.ok(applicable('states:UntagResource',machine,'Deny').some(s=>s.Condition?.['ForAnyValue:StringEqualsIgnoreCase']));
});

test('whole-service actions cover owned applications without touching the platform or personal projects', () => {
  const group=arnFor('logs','log-group:/aws/lambda/'+access.prefix+'game');
  for (const [service,resource,example] of [
    ['dynamodb','table/','UpdateTable'], ['lambda','function:','UpdateFunctionCode'],
    ['ecr','repository/','PutImage'], ['sqs','','PurgeQueue'], ['sns','','Publish'],
    ['logs','log-group:/aws/lambda/','PutRetentionPolicy'], ['states','stateMachine:','PublishStateMachineVersion'],
    ['ecs','cluster/','DeleteCluster'], ['kinesis','stream/','SplitShard'],
  ]) {
    const own=arnFor(service,resource+access.prefix+'game');
    const matches=applicable(service+':'+example,own);
    assert.ok(matches.some(g=>[g.Action].flat().includes(service+':*')),service);
    for(const other of ['personal','platform','other-installation']) {
      const ctx={'aws:ResourceAccount':target.account,'aws:RequestedRegion':target.region};
      for(const owned of [{},{'aws:ResourceTag/factory:s':'other'}])
        assert.equal(allows(worker,service+':'+example,arnFor(service,resource+other),{...ctx,...owned}),false,service);
    }
  }
  for(const op of ['iam:CreateRole','sts:AssumeRole','route53:ChangeResourceRecordSets','logs:PutAccountPolicy']) {
    assert.equal(applicable(op,'*').length,0,op);
  }
  for(const [action,arn] of [['s3:PutObjectAcl','arn:aws:s3:::'+access.bucketPrefix+'files/x'],
    ['ecr:SetRepositoryPolicy',arnFor('ecr','repository/'+access.prefix+'game')],
    ['dynamodb:PutResourcePolicy',arnFor('dynamodb','table/'+access.prefix+'game')],
    ['ecs:ExecuteCommand',arnFor('ecs','task/'+access.prefix+'game/id')],['logs:PutResourcePolicy',group]]) {
    assert.ok(applicable(action,arn,'Deny').some(s=>!s.Condition),action);
  }
  for (const [k,v] of Object.entries(access.tags)) {
    const key='aws:RequestTag/'+k;
    assert.ok(applicable('logs:TagResource',group,'Deny').some(s=>s.Condition?.Null?.[key]==='false' &&
      s.Condition?.StringNotEquals?.[key]===v),key);
  }
});
