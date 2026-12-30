import assert from 'node:assert/strict';
import test from 'node:test';
import { allows, decisionFor } from '../scripts/employee-policy-eval.mjs';
import { workerInlineGuards } from '../infra/hosted.mjs';
import { infrastructureNames } from '../infra/naming.mjs';
import { projectDeploymentAccess, projectManagedPolicies, applicationRolePolicy, managedPolicy,
  packWorkloadStatements } from '../infra/project-permissions.mjs';

const target = { account: '111111111111', region: 'us-east-1',
  scope: '11111111-1111-4111-8111-111111111111-dev', factoryScopedNames: true };
const role = 'arn:aws:iam::111111111111:role/factory/' + target.scope + '/application-runtime';
const access = projectDeploymentAccess(target);
const roleArn = id => id === 'ProjectRuntimeRole' ? role : role + '-' + id;
const inline = workerInlineGuards(target, roleArn);
const managed = projectManagedPolicies(target);
const worker = [...inline, ...managed.flatMap(p => p.document.Statement)];
const arnFor = (service, name) => 'arn:aws:' + service + ':' + target.region + ':' + target.account + ':' + name;
const occurrences = (policy, action) => policy.filter(s => s.Effect==='Allow' && [s.Action].flat().includes(action));
const context = { 'aws:RequestedRegion':target.region, 'aws:ResourceAccount':target.account };
const tags = kind => Object.fromEntries(Object.entries(access.tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));
const request = { ...context, ...tags('Request') };
const owned = { ...context, ...tags('Resource') };
const expectDenied = (policy, action, resource, ctx) =>
  assert.equal(decisionFor(policy, action, resource, ctx), 'explicitDeny', action+' '+resource);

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

test('CloudFormation uses caller credentials and workers cannot delegate to unrelated roles', () => {
  const stack = arnFor('cloudformation','stack/'+access.prefix+'test/id');
  for (const action of ['CreateStack','UpdateStack','CreateChangeSet','ExecuteChangeSet','DeleteStack',
    'RollbackStack','ContinueUpdateRollback','CancelUpdateStack']) {
    const op = 'cloudformation:'+action;
    const ctx = action==='CreateStack' ? request : { ...request,...owned };
    assert.ok(allows(worker,op,stack,ctx),op);
    if (['CreateStack','UpdateStack','CreateChangeSet'].includes(action))
      expectDenied(worker,op,stack,{ ...ctx,'cloudformation:RoleArn':role+'-owner' });
  }
  const pass = 'iam:PassRole';
  assert.ok(allows(worker,pass,role,{...context,'iam:PassedToService':'lambda.amazonaws.com'}));
  for (const principal of ['cloudformation.amazonaws.com','ecs-tasks.amazonaws.com',undefined]) {
    expectDenied(worker,pass,role,{ ...owned,'iam:PassedToService':principal });
  }
  expectDenied(worker,pass,role+'-owner',{ ...owned,'iam:PassedToService':'lambda.amazonaws.com' });
  for (const action of ['cloudformation:ListStacks','ecs:DescribeTaskDefinition','lambda:ListFunctions',
    's3:ListAllMyBuckets','logs:DescribeLogGroups']) assert.ok(allows(worker,action,'*',context),action);
});

test('employees can publish and roll back project versions and transact on app data without account administration', () => {
  const fn = arnFor('lambda','function:'+access.prefix+'api');
  for (const action of ['PublishVersion','ListVersionsByFunction','CreateAlias','GetAlias','ListAliases','UpdateAlias',
    'DeleteAlias','CreateFunctionUrlConfig','PutFunctionConcurrency','DeleteFunctionConcurrency','GetFunctionConcurrency']) {
    const op = 'lambda:'+action;
    assert.ok(allows(worker,op,fn,owned),op);
    assert.ok(!allows(access.runtimeStatements,op,fn,owned),op);
  }
  for (const principal of ['*','apigateway.amazonaws.com','events.amazonaws.com'])
    assert.ok(allows(worker,'lambda:AddPermission',fn,{ ...owned,'lambda:Principal':principal }));
  for (const policy of [worker, access.runtimeStatements]) {
    assert.ok(allows(policy,'dynamodb:ConditionCheckItem',arnFor('dynamodb','table/'+access.prefix+'game'),owned));
    for (const op of ['iam:CreateUser','sts:AssumeRole','route53domains:RegisterDomain','organizations:CreateAccount'])
      assert.ok(!allows(policy,op,'*',context),op);
  }
});

test('creation guards reject missing ownership and other operations cannot change or drop ownership', () => {
  const targets = {
    cloudformation:'stack/'+access.prefix+'web/123', lambda:'function:'+access.prefix+'web',
    dynamodb:'table/'+access.prefix+'web', logs:'log-group:/aws/lambda/'+access.prefix+'web',
    sqs:access.prefix+'web', ecr:'repository/'+access.prefix+'web', sns:access.prefix+'web',
  };
  const requireTags=['cloudformation:CreateStack','lambda:CreateFunction','dynamodb:CreateTable',
    'sqs:CreateQueue','ecr:CreateRepository'];
  for (const action of [...requireTags,'cloudformation:UpdateStack','cloudformation:CreateChangeSet',
    'logs:CreateLogGroup','sns:CreateTopic']) {
    const service = action.split(':')[0];
    const arn = arnFor(service,targets[service]);
    assert.ok(allows(worker,action,arn,request),action);
    for (const key of Object.keys(tags('Request'))) {
      if (requireTags.includes(action))
        assert.ok(!allows(worker,action,arn,{ ...request,[key]:undefined }),action+' missing '+key);
      assert.ok(!allows(worker,action,arn,{ ...request,[key]:'unrelated' }),action+' incorrect '+key);
    }
  }
  for (const service of ['cloudformation','lambda','dynamodb','logs','sns','ecr']) {
    const arn=arnFor(service,targets[service]);
    assert.ok(allows(worker, service+':TagResource', arn, request));
    for (const key of Object.keys(access.tags)) {
      for (const kind of ['Request','Resource'])
        assert.ok(!allows(worker,service+':TagResource',arn,{ ...request,['aws:'+kind+'Tag/'+key]:'unrelated' }),
          service+' must reject a conflicting '+kind+'Tag/'+key);
      expectDenied(worker,service+':UntagResource',arn,{ ...owned, 'aws:TagKeys':[key.toUpperCase()] });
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

test('the worker provisions queues and consumers, while runtimes poll tagged queues and cannot manage triggers',()=>{
  const queue=arnFor('sqs',access.prefix+'test');
  const fn=arnFor('lambda','function:'+access.prefix+'test');
  const runtime=applicationRolePolicy(target).document.Statement;
  for (const action of ['sqs:CreateQueue','sqs:SetQueueAttributes','sqs:DeleteQueue','lambda:CreateFunction',
    'lambda:UpdateFunctionCode','lambda:DeleteFunction']) {
    const arn=action.startsWith('sqs:')?queue:fn;
    const ctx=action.includes(':Create')?request:owned;
    assert.ok(allows(worker,action,arn,ctx),action);
    assert.ok(!allows(runtime,action,arn,ctx),action);
  }
  for (const statements of [worker,runtime,access.runtimeStatements]) {
    if (statements!==worker) assert.ok(!statements.flatMap(s=>s.Action).some(a=>/EventSourceMapping/.test(a)));
    for (const action of ['sqs:ReceiveMessage','sqs:DeleteMessage','sqs:GetQueueAttributes']) {
      assert.ok(allows(statements,action,queue,owned),action);
      assert.ok(!allows(statements,action,arnFor('sqs','personal'),owned),action);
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
    for(const key of Object.keys(tags(op==='CreateRole'||op==='TagRole'?'Request':'Resource'))) {
      assert.ok(!accepts(app,{...context,[key]:undefined}),op);
      assert.ok(!accepts(app,{...context,[key]:'other'}),op);
    }
  }
  for(const service of ['lambda','ecs-tasks','codebuild','states']) {
    const pass={ ...context,'iam:PassedToService':service+'.amazonaws.com' };
    assert.equal(allows(rules,'iam:PassRole',app,pass),service==='ecs-tasks');
    for(const {arn,principal} of installed) assert.equal(allows(rules,'iam:PassRole',arn,pass),pass['iam:PassedToService']===principal);
  }
  expectDenied(rules,'iam:PassRole',app,context);
  expectDenied(rules,'iam:PassRole',role+'-owner',{ ...context,'iam:PassedToService':'lambda.amazonaws.com' });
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

test('project logs support creation through cleanup while preserving ownership', () => {
  for (const path of ['/aws/codebuild/','/aws/lambda/','/ecs/']) {
    const group=arnFor('logs','log-group:'+path+access.prefix+'test');
    for (const action of ['CreateLogGroup','TagResource','ListTagsForResource','FilterLogEvents',
      'PutRetentionPolicy','DeleteRetentionPolicy','DeleteLogGroup']) {
      const ctx=['CreateLogGroup','TagResource'].includes(action)?request:owned;
      assert.ok(allows(worker,'logs:'+action,group,ctx),action);
    }
    for (const key of Object.keys(tags('Request'))) {
      expectDenied(worker,'logs:CreateLogGroup',group,{...request,[key]:'foreign'});
      expectDenied(worker,'logs:TagResource',group,{...request,[key]:'foreign'});
    }
    expectDenied(worker,'logs:DeleteLogGroup',group,{ ...owned,'aws:ResourceTag/perottino:protected':'true' });
  }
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
  for (const action of ['s3:PutBucketPolicy','s3:DeleteBucketPolicy','s3:PutBucketWebsite','s3:DeleteBucketWebsite']) {
    assert.ok(allows(worker,action,bucket,context),action);
    assert.ok(!allows(worker,action,'arn:aws:s3:::personal-site',context));
    assert.ok(!allows(protectedPolicy,action,bucket,context));
    for (const policy of runtimes) {
      assert.ok(!allows(policy,action,bucket,context));
    }
    for (const extra of [{'s3:ResourceAccount':undefined},{'s3:ResourceAccount':'222222222222'},
      {'aws:RequestedRegion':'eu-west-1'},{'aws:ResourceTag/perottino:protected':'true'},
      {'aws:ResourceTag/perottino:purpose':'unrelated'}]) {
      assert.ok(!allows(worker,action,bucket,{...context,...extra}),action+' '+Object.keys(extra)[0]);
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
    }
    const grant = { Effect:'Allow', Action:'*', Resource:'*' };
    const inline = workerInlineGuards(config,roleArn);
    const rules = [...inline, ...policies.flatMap(p=>p.document.Statement)];
    assert.deepEqual(rules.filter(r=>r.Effect==='Allow'),[grant]);
    assert.ok(inline.every(r=>r.Effect==='Deny'));
    assert.equal(policies.filter(p=>p.document.Statement.some(r=>r.Effect==='Allow')).length,1);
    assert.ok(policies.every(p=>p.document.Statement.every(r=>r.Effect==='Deny') ||
      (p.document.Statement.length===1 && p.document.Statement[0].Effect==='Allow')));
    assert.ok(JSON.stringify({ Version:'2012-10-17', Statement:inline }).length <= 10240);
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

test('platform function permissions stay separate from project and employee API calls', () => {
  const workerApi=arnFor('lambda','function:'+infrastructureNames(target.scope,target).lambda('employee-api'));
  assert.ok(allows(worker,'lambda:InvokeFunction',workerApi,context));
  expectDenied(worker,'lambda:UpdateFunctionCode',workerApi,owned);
  expectDenied(worker,'lambda:InvokeFunction',workerApi+':alias',context);
  expectDenied(worker,'lambda:InvokeFunction',arnFor('lambda','function:personal'),owned);
  assert.ok(allows(worker,'lambda:InvokeFunction',arnFor('lambda','function:'+access.prefix+'api'),owned));
});

test('independent protections override the wildcard for DNS, platform, prior apps and unrelated infrastructure',()=>{
  const prior=arnFor('logs','log-group:/aws/lambda/factory-'+target.scope+'-r-app-old');
  const stack=arnFor('cloudformation','stack/factory-'+target.scope+'-r-events/abcd');
  const targets=[
    ['route53:ChangeResourceRecordSets','arn:aws:route53:::hostedzone/ZEXAMPLE'],
    ['s3:PutObject','arn:aws:s3:::personal-site'],
    ['dynamodb:DeleteTable',arnFor('dynamodb','table/platform')],
    ['lambda:DeleteFunction',arnFor('lambda','function:personal')],
    ['logs:DeleteLogGroup',prior],['cloudformation:DeleteStack',stack],
    ['apigateway:DELETE','arn:aws:apigateway:us-east-1::/apis/abc123'],
  ];
  const protectedResourceArns=targets.map(([,resource])=>resource);
  const rules=[...inline,...projectManagedPolicies({...target,protectedResourceArns}).flatMap(p=>p.document.Statement)];
  for(const [op,targetArn] of targets) {
    const resource=op==='s3:PutObject'?targetArn+'/file':targetArn;
    for(const ctx of [context,request,owned]) {
      expectDenied(rules,op,resource,ctx);
      assert.ok(!allows(access.runtimeStatements,op,resource,ctx),op);
    }
  }
  const topic=arnFor('sns',access.prefix+'test');
  const subscription={ ...owned,'sns:Protocol':'sqs','sns:Endpoint':arnFor('sqs',access.prefix+'test') };
  assert.ok(allows(worker,'sns:Subscribe',topic,subscription));
  expectDenied(worker,'sns:Subscribe',topic,{ ...subscription,'sns:Protocol':'https' });
  expectDenied(worker,'sns:Subscribe',topic,{ ...subscription,'sns:Endpoint':arnFor('sqs','personal') });
});

test('workflow roles, state machines and executions stay inside the project namespace', () => {
  const machine = arnFor('states','stateMachine:'+access.prefix+'test');
  const execution = arnFor('states','execution:'+access.prefix+'test:run');
  assert.ok(allows(worker,'states:CreateStateMachine',machine,request));
  for(const op of ['states:StartExecution','states:StartSyncExecution','states:UpdateStateMachine'])
    assert.ok(allows(worker,op,machine,owned),op);
  for(const op of ['states:DescribeExecution','states:StopExecution','states:RedriveExecution'])
    assert.ok(allows(worker,op,execution,context),op);
  for(const key of Object.keys(access.tags))
    expectDenied(worker,'states:UntagResource',machine,{...owned,'aws:TagKeys':[key]});
  const workflowRole=roleArn('ApplicationStatesRole');
  assert.ok(allows(worker,'iam:PassRole',workflowRole,{...context,'iam:PassedToService':'states.amazonaws.com'}));
  expectDenied(worker,'iam:PassRole',workflowRole,{...context,'iam:PassedToService':'codebuild.amazonaws.com'});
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
    assert.ok(allows(worker,service+':'+example,own,owned),service);
    for(const other of ['personal','platform','other-installation']) {
      const ctx={'aws:ResourceAccount':target.account,'aws:RequestedRegion':target.region};
      for(const owned of [{},{'aws:ResourceTag/factory:s':'other'}])
        assert.equal(allows(worker,service+':'+example,arnFor(service,resource+other),{...ctx,...owned}),false,service);
    }
  }
  for(const op of ['iam:CreateRole','sts:AssumeRole','route53:ChangeResourceRecordSets','logs:PutAccountPolicy']) {
    expectDenied(worker,op,'*',context);
  }
  for(const [action,arn] of [['s3:PutObjectAcl','arn:aws:s3:::'+access.bucketPrefix+'files/x'],
    ['ecr:SetRepositoryPolicy',arnFor('ecr','repository/'+access.prefix+'game')],
    ['dynamodb:PutResourcePolicy',arnFor('dynamodb','table/'+access.prefix+'game')],
    ['ecs:ExecuteCommand',arnFor('ecs','task/'+access.prefix+'game/id')],['logs:PutResourcePolicy',group]]) {
    expectDenied(worker,action,arn,owned);
  }
});
