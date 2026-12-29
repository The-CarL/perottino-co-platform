import assert from 'node:assert/strict';
import test from 'node:test';
import { protectedResources } from '../infra/employee-protection.mjs';
import { applicationRolePolicy, managedPolicy, projectDeploymentAccess, projectManagedPolicies } from '../infra/project-permissions.mjs';
import { allows, decisionFor } from '../scripts/employee-policy-eval.mjs';

const scope = '11111111-1111-4111-8111-111111111111-dev';
const account = '111111111111', region = 'us-east-1';
const domain = 'apps.example.test', zoneId = 'ZEXAMPLE';
const options = {scope, account, region, factoryScopedNames:true,
  projectDns:{domain,zoneId,protectedRecords:['existing.'+domain]}};
const arn = (service,path) => 'arn:aws:'+service+':'+region+':'+account+':'+path;
const {prefix,tags,bucketPrefix} = projectDeploymentAccess(options);
const fn = arn('lambda','function:'+prefix+'original');
const table = arn('dynamodb','table/'+prefix+'original');
const cluster = arn('ecs','cluster/'+prefix+'original');
const api = 'arn:aws:apigateway:'+region+'::/apis/existing';
const bucket = 'arn:aws:s3:::'+bucketPrefix+'original';
const owned = {'aws:ResourceAccount':account,'aws:RequestedRegion':region,
  ...Object.fromEntries(Object.entries(tags).map(([k,v])=>['aws:ResourceTag/'+k,v]))};
const inline = config => projectDeploymentAccess(config).workerStatements(
  'arn:aws:iam::'+account+':role/factory/'+scope+'/runtime');
const managed = config => projectManagedPolicies(config).flatMap(p=>p.document.Statement);
const configured = {...options,protectedResourceArns:[fn,table,cluster,api,bucket]};
const identities = config => [...inline(config),...managed(config)];
const worker = identities(configured);
const wildcard = {Effect:'Allow',Action:'*',Resource:'*'};
const explicit = (rules,action,target,context=owned) =>
  assert.equal(decisionFor(rules,action,target,context),'explicitDeny',action+' on '+target);

test('the employee role has one managed unconditional wildcard Allow and only supplemental denies',()=>{
  for (const config of [configured, options, {...options,projectDns:undefined}]) {
    const policies=projectManagedPolicies(config);
    const allowPolicies=policies.filter(p=>p.document.Statement.some(s=>s.Effect==='Allow'));
    assert.equal(allowPolicies.length,1);
    const [grant]=allowPolicies;
    // Sids are labels. No extra action, resource, condition or service-specific
    // statement belongs in the identity grant, even for discovery or DNS.
    assert.deepEqual(grant.document.Statement.map(({Sid,...s})=>s),[wildcard]);
    const guards=[...inline(config), ...policies.filter(p=>p!==grant).flatMap(p=>p.document.Statement)];
    assert.ok(guards.length && guards.every(s=>s.Effect==='Deny'));
    const resource=arn('newservice','resource/'+prefix+'example');
    assert.equal(decisionFor(guards,'newservice:Operate',resource,owned),'implicitDeny');
    assert.equal(decisionFor([...guards,...grant.document.Statement],'newservice:Operate',resource,owned),'allowed');
  }
});

test('exact protections override the wildcard even on matching application names and tags',()=>{
  const unguarded=identities(options);
  for (const [action,target] of [
    ['lambda:UpdateFunctionCode',fn],['lambda:InvokeFunction',fn+':prod'],
    ['dynamodb:UpdateTable',table],['dynamodb:Query',table+'/index/by-date'],
    ['apigateway:POST',api+'/routes'],['ecs:DeleteCluster',cluster],
    ['ecs:DeleteService',arn('ecs','service/'+prefix+'original/'+prefix+'web')],
    ['s3:PutObject',bucket+'/new.txt'],
  ]) {
    const context={...owned,'s3:ResourceAccount':account};
    assert.ok(allows(unguarded,action,target,context),action);
    explicit(worker,action,target,context);
    assert.ok(allows(worker,action,target.replace('original','new').replace('existing','new'),context),action);
  }
  for (const tag of ['factory:s','perottino:assessment']) {
    explicit(worker,'lambda:DeleteFunction',fn+'new',{...owned,['aws:ResourceTag/'+tag]:'foreign'});
  }
  explicit(worker,'lambda:DeleteFunction',fn+'new',{...owned,'aws:ResourceTag/perottino:protected':'TRUE'});
  explicit(worker,'lambda:UntagResource',fn+'new',{'aws:TagKeys':['foo','PEROTTINO:protected']});
  explicit(worker,'ecs:RunTask',arn('ecs','task-definition/'+prefix+'worker:1'),
    {'ecs:cluster':cluster});
  explicit(worker,'iam:PutRolePolicy','arn:aws:iam::'+account+':role/owner');
  explicit(worker,'ecs:RunTask',arn('ecs','task-definition/'+prefix+'worker:1'),
    {'ecs:cluster':arn('ecs','cluster/factory-'+scope+'-r-employees')});
});

test('application runtime preserves its own data grants and the overlapping protected inventory',()=>{
  const destination={...options,protectedResourceArns:[fn,table]};
  const runtime=applicationRolePolicy(destination).document.Statement;
  assert.ok(!runtime.some(s=>s.Effect==='Allow' && s.Action==='*' && s.Resource==='*'));
  explicit([...runtime,wildcard],'lambda:InvokeFunction',fn+':latest');
  explicit([...runtime,wildcard],'dynamodb:PutItem',table);
  assert.ok(allows(runtime,'lambda:InvokeFunction',fn+'2',owned));
  assert.ok(allows(runtime,'dynamodb:PutItem',table+'2',owned));
  assert.ok(!allows(runtime,'lambda:DeleteFunction',fn+'2',owned));
});

test('direct DNS denies other zones and reserved names even in mixed requests',()=>{
  const action='route53:ChangeResourceRecordSets';
  const zone='arn:aws:route53:::hostedzone/';
  const batch=(names,types=['A'])=>({
    [action+'NormalizedRecordNames']:names,[action+'RecordTypes']:types,[action+'Actions']:['UPSERT'],
  });
  const name='stream.'+domain;
  assert.ok(allows(worker,action,zone+zoneId,batch([name])));
  explicit(worker,action,zone+'ZPARENT',batch([name]));
  explicit(worker,action,zone+'ZOTHER',batch([name]));
  explicit(identities({...options,projectDns:undefined}),action,zone+zoneId,batch([name]));
  for (const reserved of [domain,'existing.'+domain,'_acm.'+domain,'\\052.'+domain])
    explicit(worker,action,zone+zoneId,batch([name,reserved]));
  for (const type of ['NS','SOA','DS']) explicit(worker,action,zone+zoneId,batch([name],['A',type]));
  const except={Effect:'Deny',Action:action,NotResource:zone+zoneId};
  for (const malformed of [{...except,Effect:'Allow'},{...except,Resource:'*'},{...except,NotResource:'*'}])
    assert.throws(()=>managedPolicy(options,'invalid',[malformed]),/Invalid managed/);
});

test('large protected inventories remain intact across documents and reject unsafe identifiers',()=>{
  const arns=Array.from({length:125},(_,i)=>arn('dynamodb','table/existing-'+i));
  const inventory={...options,protectedResourceArns:arns};
  const policies=projectManagedPolicies(inventory);
  const exact=new Set(arns.flatMap(arn=>[arn,arn+'/*']));
  const protectsInventory=s=>s.Effect==='Deny' && [s.Resource].flat().some(arn=>exact.has(arn));
  const guards=policies.filter(p=>p.document.Statement.some(protectsInventory));
  assert.ok(guards.length>1,'the exact inventory spans multiple policies');
  assert.ok(policies.every(p=>JSON.stringify(p.document).length<=6144));
  // Isolate the inventory guards so an unrelated namespace restriction
  // cannot mask a missing entry or child ARN after packing.
  const rules=[wildcard,...guards.flatMap(p=>p.document.Statement.filter(protectsInventory))];
  for (const name of arns) {
    explicit(rules,'dynamodb:DeleteTable',name);
    explicit(rules,'dynamodb:Query',name+'/index/by-id');
  }
  for (const input of [null,'*',[fn,fn],[fn+'*'],[fn+'?'],[fn.replace(account,'222222222222')],
    [fn.replace(region,'us-west-2')],[api+'/routes'],[bucket+'/bad']])
    assert.throws(()=>protectedResources({...options,protectedResourceArns:input}),/protected/i);
});
