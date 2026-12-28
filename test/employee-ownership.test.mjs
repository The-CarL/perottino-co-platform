import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDeploymentAccess, projectManagedPolicies, managedPolicy } from '../infra/project-permissions.mjs';
import { decisionFor } from '../scripts/employee-policy-eval.mjs';
import { verifyEdgeInventory } from '../scripts/stage-project-policies.mjs';
import { namedWorkloads } from '../infra/employee-ownership.mjs';

const account='111111111111', region='us-east-1', scope='11111111-1111-4111-8111-111111111111-dev';
const domain='apps.co.example.org', zoneId='ZEXAMPLE';
const cf='arn:aws:cloudfront::'+account+':distribution/';
const target={account,region,scope,factoryScopedNames:true,
  projectDns:{domain,zoneId,protectedRecords:['reserved.'+domain]},protectedResourceArns:[cf+'EEXISTING']};
const access=projectDeploymentAccess(target);
const statements=[...access.workerStatements('arn:aws:iam::'+account+':role/runtime'),
  ...projectManagedPolicies(target).flatMap(p=>p.document.Statement)];
const ctx={'aws:ResourceAccount':account,'aws:RequestedRegion':region};
const tags=kind=>Object.fromEntries(Object.entries(access.tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));
const owned={...ctx,...tags('Resource')};
const create={...ctx,...tags('Request'),'aws:TagKeys':Object.keys(access.tags)};
const arn=(svc,path)=>'arn:aws:'+svc+':'+region+':'+account+':'+path;
const decision=(action,resource,context)=>decisionFor(statements,action,resource,context);
const ok=(...args)=>assert.equal(decision(...args),'allowed',args[0]);
const no=(...args)=>assert.notEqual(decision(...args),'allowed',args[0]);

test('default covers owned regional resources across services without a service entry',()=>{
  const rule=statements.find(s=>s.NotAction);
  for(const [action,resource] of [
    ['athena:UpdateWorkGroup',arn('athena','workgroup/renamed')],
    ['example:FutureAction',arn('example','resource/abc')],
  ]) {
    ok(action,resource,owned);
    for(const key of Object.keys(owned)) {
      no(action,resource,{...owned,[key]:undefined});
      no(action,resource,{...owned,[key]:'other'});
    }
    no(action,resource,{...owned,'aws:ResourceTag/perottino:protected':'TRUE'});
    no(action,resource,create);
    no(action,resource,{...owned,'aws:TagKeys':['FACTORY:S']});
  }
  for(const op of ['iam:AttachRolePolicy','iam:PassRole','sts:AssumeRole','ssm:StartSession',
    'route53:ChangeResourceRecordSets','secretsmanager:GetSecretValue','kms:Decrypt','cloudformation:CreateStack'])
    no(op,'*',owned);
  for(const unsafe of [{...rule,Condition:{}},{...rule,NotAction:['sts:*']},{...rule,Action:'*'}])
    assert.throws(()=>managedPolicy(target,'unsafe',[unsafe]),/Invalid managed/);
});

// Exercise the complete policy union. Matching stored tags, account and
// region must never let the ownership fallback bypass a reserved name.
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
    assert.equal(decision(action,unrelated,owned),'explicitDeny');
    // Even if a future policy reintroduces a blanket Allow, the guard wins.
    assert.equal(decisionFor([...statements,{Effect:'Allow',Action:'*',Resource:'*'}],
      action,unrelated,owned),'explicitDeny');
    no(action,project,ctx);
    no(action,project,{...owned,'aws:ResourceTag/factory:s':'other'});
    no(action,project,{...owned,'aws:ResourceTag/perottino:protected':'true'});
  }
});

test('specialized services cannot inherit broader operations from either generic grant',()=>{
  const fallback=statements.find(s=>s.NotAction);
  const specialized=new Set(statements.filter(s=>s.Effect==='Allow' && s.Action && s.Action!=='*')
    .flatMap(s=>s.Action).map(a=>a.split(':')[0]));
  for(const service of specialized)assert.ok(fallback.NotAction.includes(service+':*'),service);
  for(const rule of namedWorkloads({...target,...access}))
    for(const resource of rule.Resource)assert.ok(!specialized.has(resource.split(':')[2]),resource);
  no('appsync:DeleteGraphqlApi',arn('appsync','apis/other'),owned);
  no('apigateway:DELETE','arn:aws:apigateway:'+region+'::/domainnames/example.org',owned);
  no('rds-db:connect',arn('rds-db','dbuser:cluster-test/other'),owned);
  ok('elasticfilesystem-endpoint:ClientMount',arn('elasticfilesystem','file-system/fs-123'),owned);
  no('elasticfilesystem-endpoint:ClientMount',arn('elasticfilesystem','file-system/fs-123'),ctx);
  ok('ecr:GetAuthorizationToken','*',ctx);
});

test('creation uses AWS name formats and rejects collisions, tag claims and other accounts',()=>{
  const rules=namedWorkloads({...target,...access});
  const names=rules.flatMap(s=>s.Resource);
  assert.ok(new Set(names.map(arn=>arn.split(':')[2])).size>=45);
  assert.ok(names.every(n=>!n.includes('arn:aws:*:') && n.endsWith(access.prefix+'*')));
  for(const [action,service,path] of [['athena:CreateWorkGroup','athena','workgroup/'],
    ['glue:CreateJob','glue','job/'],['codepipeline:CreatePipeline','codepipeline','']]) {
    const resource=arn(service,path+access.prefix+'unit');
    ok(action,resource,create);
    no(action,resource.replace(access.prefix,'other-'),create);
    no(action,resource.replace(account,'222222222222'),create);
    no(action,resource,{...create,'aws:ResourceTag/perottino:purpose':'platform'});
    no(action,resource,{...create,'aws:RequestTag/factory:s':'other'});
    no(action,resource,{...create,'aws:RequestTag/factory:s':undefined});
    no(action,resource,{});
  }
  no('tag:TagResources','*',create);
  no('athena:UpdateWorkGroup',arn('athena','workgroup/'+access.prefix+'unit'),ctx);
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
