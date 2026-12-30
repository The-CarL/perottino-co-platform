import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDeploymentAccess, projectManagedPolicies } from '../infra/project-permissions.mjs';
import { decisionFor } from '../scripts/employee-policy-eval.mjs';
import { verifyEdgeInventory } from '../scripts/stage-project-policies.mjs';

const account='111111111111', region='us-east-1', scope='11111111-1111-4111-8111-111111111111-dev';
const domain='apps.co.example.org', zoneId='ZEXAMPLE';
const cf='arn:aws:cloudfront::'+account+':distribution/';
const target={account,region,scope,factoryScopedNames:true,
  projectDns:{domain,zoneId,protectedRecords:['reserved.'+domain]},protectedResourceArns:[cf+'EEXISTING']};
const access=projectDeploymentAccess(target);
const policies=config=>[...projectDeploymentAccess(config).workerStatements('arn:aws:iam::'+account+':role/runtime'),
  ...projectManagedPolicies(config).flatMap(p=>p.document.Statement)];
const statements=policies(target);
const ctx={'aws:ResourceAccount':account,'aws:RequestedRegion':region};
const tags=kind=>Object.fromEntries(Object.entries(access.tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));
const owned={...ctx,...tags('Resource')};
const create={...ctx,...tags('Request'),'aws:TagKeys':Object.keys(access.tags)};
const arn=(svc,path)=>'arn:aws:'+svc+':'+region+':'+account+':'+path;
const decision=(action,resource,context)=>decisionFor(statements,action,resource,context);
const ok=(...args)=>assert.equal(decision(...args),'allowed',args[0]);
// The unconditional worker grant removes any implicit denial. In these
// identity checks an explicit deny must be doing the work.
const no=(action,resource,context)=>assert.equal(decision(action,resource,context),
  'explicitDeny',action+' on '+resource);
// Replay the identical request after adding the target to the installation's
// protected inventory. Missing context or matching tags cannot silence a deny.
function checkInventory(action,resource) {
  const guarded=policies({...target,protectedResourceArns:[...target.protectedResourceArns,resource]});
  for (const context of [{},ctx,create,owned,{...owned,...create}])
    assert.equal(decisionFor(guarded,action,resource,context),'explicitDeny',action+' on '+resource);
  for (const key of Object.keys(owned))
    assert.equal(decisionFor(guarded,action,resource,{...owned,[key]:undefined}),'explicitDeny',key);
}

for(const [action,resource] of [
  ['athena:UpdateWorkGroup',arn('athena','workgroup/renamed')],
  ['example:FutureAction',arn('example','resource/abc')],
]) test('a wildcard covers '+action+' without a service grant and respects protected targets',()=>{
  if(action==='athena:UpdateWorkGroup') no(action,resource,ctx);
  else ok(action,resource,ctx);
  ok(action,resource,owned);
  checkInventory(action,resource);
  for(const key of Object.keys(owned)) no(action,resource,{...owned,[key]:'other'});
  no(action,resource,{...owned,'aws:ResourceTag/perottino:protected':'TRUE'});
  no(action,resource,{...owned,'aws:TagKeys':['FACTORY:S']});
});

test('workload tags alone cannot authorize privileged operations',()=>{
  for(const op of ['iam:AttachRolePolicy','iam:PassRole','sts:AssumeRole','ssm:StartSession',
    'route53:ChangeResourceRecordSets','secretsmanager:GetSecretValue','kms:Decrypt','cloudformation:CreateStack'])
    no(op,'*',owned);
});

// Exercise the complete policy union. Matching stored tags, account and
// region must never let the wildcard bypass a reserved name.
for (const [service,path,provision,operate,retire] of [
  ['ecr','repository/','CreateRepository','PutImage','DeleteRepository'],
  ['dynamodb','table/','CreateTable','UpdateTable','DeleteTable'],
  ['sqs','','CreateQueue','PurgeQueue','DeleteQueue'],
  ['kinesis','stream/','CreateStream','SplitShard','DeleteStream'],
  ['s3vectors','bucket/','CreateVectorBucket','GetVectorBucket','DeleteVectorBucket'],
]) test('BUG-017: '+service+' requires the project namespace throughout the resource lifecycle',()=>{
  const project=arn(service,path+access.prefix+'test');
  const unrelated=arn(service,path+'unrelated-smoke');
  ok(service+':'+provision,project,create);
  no(service+':'+provision,unrelated,create);
  for(const operation of [retire,operate]) {
    const action=service+':'+operation;
    ok(action,project,owned);
    no(action,unrelated,owned);
    no(action,unrelated,ctx);
    no(action,unrelated,create);
    no(action,project,ctx);
    no(action,project,{...owned,'aws:ResourceTag/factory:s':'other'});
    no(action,project,{...owned,'aws:ResourceTag/perottino:protected':'true'});
  }
});

test('the wildcard preserves resource restrictions and registry authentication',()=>{
  for (const [action,resource] of [
    ['appsync:DeleteGraphqlApi',arn('appsync','apis/example')],
    ['rds-db:connect',arn('rds-db','dbuser:cluster-test/app')],
  ]) {
    ok(action,resource,owned);
    no(action,resource,ctx);
    no(action,resource,create);
    checkInventory(action,resource);
  }
  no('apigateway:DELETE','arn:aws:apigateway:'+region+'::/domainnames/example.org',owned);
  ok('elasticfilesystem-endpoint:ClientMount',arn('elasticfilesystem','file-system/fs-123'),owned);
  no('elasticfilesystem-endpoint:ClientMount',arn('elasticfilesystem','file-system/fs-123'),ctx);
  ok('ecr:GetAuthorizationToken','*',ctx);
});

for(const [action,service,path] of [
  ['athena:CreateWorkGroup','athena','workgroup/'],
  ['glue:CreateJob','glue','job/'],
  ['codepipeline:CreatePipeline','codepipeline',''],
  ['newservice:CreateResource','newservice','resource/'],
]) test(action+' accepts new names and rejects protected targets, conflicting tags and other accounts',()=>{
  const resource=arn(service,path+access.prefix+'unit');
  ok(action,resource,create);
  // The wildcard is independent of the old pinned AWS service/name catalog.
  const fresh=arn(service,path+'unlisted-name');
  ok(action,fresh,create);
  ok(action,fresh,ctx);
  checkInventory(action,fresh);
  no(action,resource.replace(account,'222222222222'),{...create,'aws:ResourceAccount':'222222222222'});
  no(action,resource,{...create,'aws:ResourceTag/perottino:purpose':'platform'});
  no(action,resource,{...create,'aws:RequestTag/factory:s':'other'});
  no(action,resource,{...create,'aws:RequestTag/factory:s':undefined});
});

test('request tags cannot authorize adoption of an existing resource',()=>{
  no('tag:TagResources','*',create);
  checkInventory('athena:UpdateWorkGroup',arn('athena','workgroup/'+access.prefix+'unit'));
  no('iam:CreateRole','arn:aws:iam::'+account+':role/'+access.prefix+'unit',create);
  no('dynamodb:UpdateTable',arn('dynamodb','table/unrelated'),create);
});

test('parameter writes, versions and deletion stay inside owned application parameters',()=>{
  const path=arn('ssm','parameter/factory/'+scope+'/projects/login');
  ok('ssm:PutParameter',path,{...create,'ssm:Overwrite':'false'});
  ok('ssm:AddTagsToResource',path,create);
  no('ssm:PutParameter',path,{...create,'ssm:Overwrite':'true'});
  no('ssm:PutParameter',path,{...create,'aws:RequestTag/perottino:purpose':'other'});
  for(const op of ['PutParameter','GetParameter','DeleteParameter']) {
    ok('ssm:'+op,path,{...owned,'ssm:Overwrite':'true'});
    no('ssm:'+op,path.replace('/projects/','/admin/'),{...owned,...create});
    no('ssm:'+op,path,{});
  }
  no('ssm:GetParametersByPath',path,owned);
  no('ssm:SendCommand',path,owned);
  no('ssm:RemoveTagsFromResource',path,{...owned,'aws:TagKeys':['perottino:purpose']});
});

test('CloudFront creation needs all four tags and cannot adopt inventoried distributions',async()=>{
  const edge={...create,'aws:RequestTag/perottino:edge-domain':domain};
  const dist=cf+'ENEW';
  ok('cloudfront:CreateDistribution','*',edge);
  no('cloudfront:CreateDistribution','*',create);
  ok('cloudfront:TagResource',dist,edge);
  no('cloudfront:TagResource',dist,{...edge,'aws:ResourceTag/factory:s':'other'});
  const issued={...owned,'aws:ResourceTag/perottino:edge-domain':domain};
  for(const action of ['cloudfront:UpdateDistribution','cloudfront:DeleteDistribution']){
    ok(action,dist,issued);
    no(action,dist,edge);
    no(action,dist,owned);
    no(action,dist,{...issued,'aws:ResourceTag/perottino:edge-domain':'outside.org'});
  }
  no('cloudfront:AssociateAlias',dist,issued);
  for(const op of ['TagResource','UpdateDistribution','DeleteDistribution'])
    assert.equal(decision('cloudfront:'+op,cf+'EEXISTING',{...issued,...edge}),'explicitDeny');
  const entry={ARN:cf+'EEXISTING',Id:'EEXISTING'};
  const list={Quantity:1,Items:[entry],IsTruncated:false};
  await verifyEdgeInventory(target,async()=>({DistributionList:list}));
  const mixed={...list,Quantity:2,Items:[entry,{ARN:dist,Id:'ENEW'}]};
  const check=items=>verifyEdgeInventory(target,async(...args)=>{
    if(args[1]==='list-distributions')return {DistributionList:mixed};
    assert.deepEqual(args,['cloudfront','list-tags-for-resource','--resource',dist]);
    return {Tags:{Items:items}};
  });
  const tags=Object.entries({...access.tags,'perottino:edge-domain':domain}).map(([Key,Value])=>({Key,Value}));
  await check(tags);
  for(const change of [undefined,[],tags.slice(1),[...tags,{Key:'perottino:protected',Value:'true'}],
    [...tags,{Key:'Factory:S',Value:'other'}],tags.map(t=>({...t,Value:'other'}))])
    await assert.rejects(check(change),/CloudFront/);
  for(const change of [{Quantity:2},{NextMarker:'next'},{IsTruncated:true},{Items:[{ARN:dist,Id:'ENEW'}]}])
    await assert.rejects(verifyEdgeInventory(target,async()=>({DistributionList:{...list,...change}})),/CloudFront/);
});

test('worker can follow its own Bedrock profile and cannot invoke a remote model directly',()=>{
  const model='arn:aws:bedrock:us-west-2::foundation-model/example';
  const dest={'aws:RequestedRegion':'us-west-2','aws:ResourceAccount':'aws'};
  const key='bedrock:InferenceProfileArn';
  for (const action of ['bedrock:InvokeModel','bedrock:InvokeModelWithResponseStream']) {
    ok(action,model.replace('us-west-2',region),ctx);
    ok(action,model,{...dest,[key]:arn('bedrock','inference-profile/example')});
    no(action,model,dest);
    no(action,model,{...dest,[key]:arn('bedrock','inference-profile/example').replace(account,'222222222222')});
  }
});

test('project secret decryption through the service cannot become direct key access',()=>{
  const key=arn('kms','key/example');
  const via={...ctx,'kms:ViaService':'secretsmanager.'+region+'.amazonaws.com'};
  const name='kms:EncryptionContext:SecretARN';
  const request={...via,[name]:arn('secretsmanager','secret:/factory/'+scope+'/projects/unit')};
  ok('kms:Decrypt',key,request);
  no('kms:Decrypt',key,{...request,'kms:ViaService':undefined});
  no('kms:Decrypt',key,{...via,[name]:arn('secretsmanager','secret:/other')});
  no('kms:PutKeyPolicy',key,request);
});

test('employee identity permits a shared project method and denies owner enrollment even with matching tags',()=>{
  const secret=path=>arn('secretsmanager','secret:/factory/'+scope+'/'+path+'-ABC123');
  const method=secret('projects/finance/checkout');
  for (const action of ['secretsmanager:GetSecretValue','secretsmanager:DescribeSecret']) {
    ok(action,method,owned);
    no(action,secret('payment-methods/company/pm-test'),owned);
  }
  for (const operation of ['PutSecretValue','DeleteSecret','TagResource','UntagResource','PutResourcePolicy',
    'UpdateSecretVersionStage','UpdateSecret','RotateSecret','ReplicateSecretToRegions']) {
    no('secretsmanager:'+operation,method,owned);
  }
  ok('secretsmanager:PutSecretValue',secret('projects/finance/checkout-tools'),owned);
  no('secretsmanager:PutSecretValue',secret('payment-methods/company/pm-test'),owned);
});

test('a creation request cannot claim another workgroup or its network dependencies',()=>{
  for(const [action,resource] of [
    ['athena:TagResource',arn('athena','workgroup/existing')],
    ['ec2:CreateSecurityGroup',arn('ec2','vpc/existing')],
    ['ec2:RunInstances',arn('ec2','subnet/existing')],
    ['ec2:AuthorizeSecurityGroupIngress',arn('ec2','security-group/existing')],
  ]) {
    no(action,resource,create);
    ok(action,resource,{...create,...owned});
  }
});
