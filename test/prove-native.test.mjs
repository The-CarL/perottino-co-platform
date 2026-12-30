import {strict as assert} from 'node:assert';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {target,template} from '../scripts/prove-project.mjs';
import {fixtureTemplate,fixtureArgument,verifyGuard} from '../scripts/proof-fixture.mjs';
import {proveNative} from '../scripts/prove-native.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const scope='11111111-1111-4111-8111-111111111111-dev';
const prefix='factory-'+scope+'-r-work-';
const region='us-east-1',account='111111111111',run='fa122ade',role='example-worker';
const zoneId='ZABC1234',domain='apps.example.org',commit='a'.repeat(40);
const executionRole='arn:aws:iam::'+account+':role/ecs-execution';
const image='public.ecr.aws/docker/library/nginx@sha256:'+hash('nginx');
const parameters={scope,prefix,zoneId,domain,run,commit,executionRole,image};
const roleId='AROA'+'A'.repeat(17),session='e'.repeat(32);
const arn='arn:aws:ecs:'+region+':'+account+':';
const task={LaunchType:'FARGATE',TaskARN:arn+'task/worker/'+session,Family:'Worker',Revision:'4',
  Containers:[{Type:'CNI_PAUSE'},{Name:'worker',ImageID:'sha256:'+hash('worker')}]};
const caller={Account:account,Arn:'arn:aws:sts::'+account+':assumed-role/'+role+'/'+session,UserId:roleId+':'+session};
const simulator={evidenceDigest:hash('policy'),roles:{WorkerRole:{roleIdHash:hash(roleId)}},
  worker:{imageDigest:hash('worker'),taskArnHash:hash(arn+'task-definition/Worker:4'),zoneIdHash:hash(zoneId)}};
const env={
  AWS_EXECUTION_ENV:'AWS_ECS_FARGATE',AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:'/v2/credentials/example',
  AWS_REGION:region,PEROTTINO_RELEASE:commit,PEROTTINO_SCOPE:scope,PEROTTINO_PROJECT_AWS_PREFIX:prefix,
  PEROTTINO_PROJECT_AWS_SCOPE:scope,PEROTTINO_PROJECT_RUNTIME_ROLE_ARN:'arn:aws:iam::'+account+':role/runtime',
  PEROTTINO_PROJECT_AWS_TAGS:JSON.stringify({'factory:s':scope,'perottino:assessment':scope,'perottino:purpose':'project-workload'}),
  PEROTTINO_PROJECT_DOMAIN:domain,PEROTTINO_PROJECT_ZONE_ID:zoneId,PEROTTINO_PROJECT_ECS_EXECUTION_ROLE_ARN:executionRole,
  PEROTTINO_PROJECT_DNS_RECORD_PREFIX:'app-'+hash(JSON.stringify([account,region,scope,zoneId,domain])).slice(0,12)+'-',
};
const args=['--run',run,'--commit',commit,'--account',account,'--role',role,'--region',region,'--repo','demo/platform',
  '--branch','feature/permissions','--author','Demo'];
const deny=(service,operation,awsCode='AccessDeniedException')=>{
  throw Object.assign(new Error('sensitive provider text'),{service,operation,awsCode});
};

function simulation(options={}) {
  const {nonce,stackName:name,template:doc}=fixtureTemplate(parameters);
  const labels=doc.Resources.Cluster.Properties.Tags;
  const tags=labels.map(({Key:key,Value:value})=>({key,value}));
  const cluster=arn+'cluster/'+name,revision=arn+'task-definition/'+name+':7';
  const ids={Guard:'perottino-guard-'+nonce,Queue:'https://sqs.'+region+'.amazonaws.com/'+account+'/'+name,
    Vpc:'vpc-aaaabbbb',Subnet:'subnet-aaaabbbb',Group:'sg-aaaabbbb',Cluster:name,Revision:revision,...options.ids};
  const stack={StackId:'arn:aws:cloudformation:'+region+':'+account+':stack/'+name+'/'+randomUUID(),
    StackName:name,StackStatus:'CREATE_COMPLETE',CreationTime:new Date().toISOString(),
    Outputs:Object.entries(ids).map(([OutputKey,OutputValue])=>({OutputKey,OutputValue}))};
  const fixture=fixtureArgument({stack,simulator,nonce});
  const config=target([...args,'--fixture',fixture,'--native-proof',...(options.discovery?['--discovery-only']:[])],env);
  const rows={},writes=[],operations=[];
  const records=[{Name:'proof-seed-'+run+'.'+domain+'.',Type:'TXT',ResourceRecords:[{Value:JSON.stringify(nonce)}]}];
  if(options.collision) records.push({Name:env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX+'proof-'+run+'.'+domain+'.',
    Type:'A',ResourceRecords:[{Value:'192.0.2.2'}]});
  let svc,mapped,receipt;
  const mapping=async (op,input)=>{
    writes.push(op+'-mapping');
    if (op==='create') {
      if (options.mappingDenied) deny('lambda','create-event-source-mapping');
      assert.equal(input.Enabled,false);
      mapped={...input,UUID:randomUUID(),State:'Disabled',FunctionArn:input.FunctionName};
      return mapped;
    }
    assert.equal(input.UUID,mapped.UUID);
    if (op==='update') {
      assert.equal(input.Enabled,true);
      mapped.State='Enabled';
      return mapped;
    }
    assert.equal(op,'delete');
    mapped=null;
    return {};
  };
  const aws=async(service,op,input)=>{
    operations.push(service+':'+op);
    if (op===options.denied) deny(service,op);
    switch(op) {
      case 'get-caller-identity': return {...caller,...options.caller};
      case 'describe-stacks': return {Stacks:[{...stack,...options.stack}]};
      case 'list-stacks': return {StackSummaries:[stack]};
      case 'describe-task-definition':
        assert.equal(input.taskDefinition,revision);
        assert.deepEqual(input.include,['TAGS']);
        return {tags,taskDefinition:{taskDefinitionArn:revision,family:name,status:'ACTIVE',networkMode:'awsvpc',
          requiresCompatibilities:['FARGATE'],executionRoleArn:executionRole,containerDefinitions:[{image}],...options.taskDefinition}};
      case 'list-resource-record-sets':
        assert.equal(input.HostedZoneId,zoneId);
        assert.equal(input.StartRecordType,undefined);
        return {ResourceRecordSets:records};
      case 'get-role':
        return {Role:{Arn:'arn:aws:iam::'+account+':role/aws-service-role/'+
          (input.RoleName==='AWSServiceRoleForECS'?'ecs':'elasticloadbalancing')+'.amazonaws.com/'+input.RoleName}};
      case 'put-item':
        writes.push('guard');
        assert.equal(input.TableName,'perottino-guard-'+nonce);
        if (options.unprotected) return {};
        return deny(service,op,options.guardCode);
      case 'change-resource-record-sets': {
        const [{Action,ResourceRecordSet:r}]=input.ChangeBatch.Changes;
        writes.push(Action);
        if(Action==='CREATE') records.push(r);
        else if(Action==='UPSERT') {
          const last=records.pop();
          assert.equal(last.Name,r.Name);
          assert.notEqual(last.ResourceRecords[0].Value,r.ResourceRecords[0].Value);
          records.push(r);
        }
        else {
          assert.equal(Action,'DELETE');
          assert.deepEqual(records.pop(),r);
        }
        return {ChangeInfo:{Id:'/change/C01',Status:'PENDING'}};
      }
      case 'get-change':return {ChangeInfo:{Id:input.Id,Status:'INSYNC'}};
      case 'describe-clusters':return {clusters:[{clusterArn:cluster,status:'ACTIVE',tags,pendingTasksCount:0,
        runningTasksCount:0,activeServicesCount:svc?1:0}]};
      case 'list-tasks':return {taskArns:[]};
      case 'list-services':return {serviceArns:[]};
      case 'describe-subnets':return {Subnets:[{SubnetId:ids.Subnet,VpcId:ids.Vpc,Tags:labels}]};
      case 'describe-security-groups':return {SecurityGroups:[{GroupId:ids.Group,VpcId:ids.Vpc,Tags:labels,
        IpPermissions:options.unsafeIngress?[{}]:[]}]};
      case 'describe-services':return svc?{services:[svc]}:{services:[],failures:[{reason:'MISSING'}]};
      case 'create-service':
        writes.push(op);
        assert.equal(input.cluster,cluster);
        assert.equal(input.taskDefinition,revision);
        assert.equal(input.networkConfiguration.awsvpcConfiguration.securityGroups[0],ids.Group);
        svc={...input,serviceArn:arn+'service/'+name+'/'+name,clusterArn:cluster,runningCount:1,pendingCount:0,
          status:'ACTIVE',deployments:[{rolloutState:'COMPLETED'}]};
        if (options.lostTags) svc.tags=[];
        return {service:svc};
      case 'update-service':
        writes.push(op);
        assert.equal(input.service,svc.serviceArn);
        assert.equal(input.desiredCount,0);
        svc.desiredCount=svc.runningCount=0;
        return {service:svc};
      case 'delete-service':
        writes.push(op);
        assert.equal(input.service,svc.serviceArn);
        assert.equal(svc.runningCount,0);
        svc=null;
        return {};
      case 'deregister-task-definition':
        writes.push(op);
        assert.equal(input.taskDefinition,revision);
        assert.equal(svc,null);
        return {taskDefinition:{taskDefinitionArn:revision,status:'INACTIVE'}};
      case 'delete-task-definitions':
        writes.push(op);
        assert.deepEqual(input.taskDefinitions,[revision]);
        return {taskDefinitions:[{taskDefinitionArn:revision}]};
      case 'list-task-definitions': return {taskDefinitionArns:options.retirementPending?[revision]:[]};
      case 'list-queue-tags':
        assert.equal(input.QueueUrl,ids.Queue);
        return {Tags:Object.fromEntries(tags.map(t=>[t.key,t.value]))};
      case 'list-event-source-mappings':
        return {EventSourceMappings:mapped?[mapped]:[]};
      case 'list-tags':
        return {Tags:config.tags};
      case 'send-message': {
        writes.push(op);
        assert.equal(mapped.State,'Enabled');
        assert.equal(input.QueueUrl,ids.Queue);
        const MessageId=randomUUID();
        const sandbox={exports:{},process:{env:{AWS_LAMBDA_FUNCTION_NAME:config.name}},require:()=>({
          DynamoDBClient:class { async send(cmd){receipt=cmd.Item;} },
          PutItemCommand:class { constructor(value){Object.assign(this,value);} },
        })};
        runInNewContext(template(config,'first').Resources.Page.Properties.Code.ZipFile,sandbox);
        await sandbox.exports.handler({Records:[{eventSource:'aws:sqs',messageId:MessageId,body:input.MessageBody}]});
        return {MessageId:options.staleMessage?randomUUID():MessageId};
      }
      case 'get-item':
        assert.equal(input.TableName,config.name);
        assert.equal(receipt.pk.S,input.Key.pk.S);
        assert.equal(input.ConsistentRead,true);
        return {Item:receipt};
      default: assert.fail(op);
    }
  };
  const proof=()=>proveNative(config,{...env,...options.env},{
    aws,delay:async()=>{},mapping,metadata:async()=>({...task,...options.task}),
    report:(stage,row)=>{assert.equal(stage,'requirement');rows[row.id]=row;},
    prove:async(c,{onPublished})=>{assert.equal(c,config);writes.push('publish');await onPublished();},
  });
  return {proof,rows,writes,operations,stack,nonce,fixture};
}

test('disposable operator setup is isolated and carries no employee policy on the protected table',()=>{
  const {template:{Resources:r}}=fixtureTemplate(parameters);
  assert.deepEqual(r.Guard.Properties.Tags.map(t=>t.Key),['perottino:fixture']);
  assert.equal(r.Group.Properties.SecurityGroupIngress,undefined);
  assert.equal(r.Revision.Properties.TaskRoleArn,undefined);
  assert.equal(r.Revision.Properties.ExecutionRoleArn,executionRole);
  assert.equal(r.Seed.Properties.HostedZoneId,zoneId);
  assert.throws(()=>fixtureTemplate({...parameters,image:'nginx:latest'}));
  const {stack,nonce}=simulation();
  assert.throws(()=>fixtureArgument({stack,nonce,simulator:{...simulator,evidenceDigest:null}}));
  assert.throws(()=>fixtureArgument({stack:{...stack,RoleARN:'other'},nonce,simulator}));
  assert.throws(()=>target([...args,'--fixture',''],env));
  assert.throws(()=>target([...args,'--native-proof'],env));
});

test('native worker proof binds the exact task, policy and identity, checks the lifecycle and confirms cleanup',async()=>{
  const {proof,writes,rows,operations,fixture}=simulation();
  await proof();
  assert.deepEqual(writes,['guard','CREATE','UPSERT','DELETE','create-service','update-service','delete-service',
    'deregister-task-definition','delete-task-definitions','publish','create-mapping','update-mapping','send-message','delete-mapping']);
  assert.equal(operations.filter(op=>op==='route53:get-change').length,3);
  assert.deepEqual(Object.keys(rows),['worker.cfn.list','worker.ecs.inspect','worker.dns.list','worker.iam.ecs',
    'worker.iam.elb','protect.existing','worker.dns.lifecycle','worker.ecs.service','worker.ecs.retire',
    'worker.lambda.mapping','worker.cfn.lifecycle']);
  for (const row of Object.values(rows)) {
    assert.equal(row.outcome,'passed');
    assert.equal(row.caller,'worker');
    assert.equal(row.direct,true);
    assert.equal(row.commit,commit);
    assert.equal(row.policyDigest,simulator.evidenceDigest);
    assert.equal(row.roleIdHash,hash(roleId));
    assert.equal(row.fixtureDigest,hash(Buffer.from(fixture,'base64url')));
    assert.equal(row.taskInstanceHash,hash(task.TaskARN));
    assert.equal(row.sessionArnHash,hash(caller.Arn));
  }
  assert.equal(rows['protect.existing'].expectedDenial,true);
  assert.doesNotMatch(JSON.stringify(rows),/arn:aws|sensitive provider text|docker\/library/);
});

test('identity drift, stale, foreign or malformed fixtures abort before any mutation',async()=>{
  for(const opts of [
    {env:{AWS_ACCESS_KEY_ID:'invalid'}}, {env:{PEROTTINO_PROJECT_ZONE_ID:'ZWRONG'}}, {caller:{UserId:'other:'+session}},
    {caller:{Arn:caller.Arn+'1'}}, {task:{Revision:'5'}}, {task:{Containers:[{Name:'worker',ImageID:'sha256:'+hash('other')}]}},
    {stack:{RoleARN:'foreign'}}, {stack:{CreationTime:new Date(Date.now()-7200000).toISOString()}},
    {ids:{Guard:'real-data'}}, {ids:{Revision:'real-service'}},
  ]) {
    const f=simulation(opts);
    await assert.rejects(f.proof());
    assert.deepEqual(f.writes,[]);
  }
});

test('read-only discovery never attempts a guard or a write and supplies no lifecycle observations',async()=>{
  const f=simulation({discovery:true});
  await f.proof();
  assert.deepEqual(f.writes,[]);
  assert.equal(Object.keys(f.rows).length,5);
  assert.throws(()=>target([...args,'--discovery-only'],env));
  const bad=simulation({discovery:true,denied:'list-stacks'});
  await assert.rejects(bad.proof(),/NativeDiscoveryIncomplete/);
  assert.deepEqual(bad.writes,[]);
});

test('authorization denials on protected fixtures are distinct from validation and transport failures',async()=>{
  for(const opts of [{guardCode:'ValidationException'},{guardCode:'Timeout'},{unprotected:true}]) {
    const f=simulation(opts);
    await assert.rejects(f.proof(),/ProtectionUnverified/);
    assert.equal(f.rows['protect.existing'].outcome,'failed');
    assert.deepEqual(f.writes,['guard']);
  }
});

test('a direct read denial or blocked write remains a failure despite successful unrelated checks',async()=>{
  for(const [denied,id] of [['list-stacks','worker.cfn.list'],['describe-task-definition','worker.ecs.inspect'],
    ['list-resource-record-sets','worker.dns.list'],['create-service','worker.ecs.service'],
    ['deregister-task-definition','worker.ecs.retire'],['get-role','worker.iam.ecs']]) {
    const f=simulation({denied});
    await assert.rejects(f.proof(),/NativeRequirementsIncomplete/);
    assert.equal(f.rows[id].outcome,'failed');
    assert.equal(f.rows[id].reason,'AccessDeniedException');
    assert.equal(f.rows[id].operation,denied);
    assert.equal(f.rows['worker.cfn.lifecycle'].outcome,'passed');
    assert.doesNotMatch(JSON.stringify(f.rows),/sensitive provider text/);
    if (denied==='describe-task-definition') assert.ok(!f.writes.includes('create-service'));
    if (denied==='list-resource-record-sets') assert.ok(!f.writes.includes('CREATE'));
  }
});

test('DNS collisions or prefix mismatch never adopt or replace unrelated records',async()=>{
  for (const opts of [{collision:true},{env:{PEROTTINO_PROJECT_DNS_RECORD_PREFIX:'app-ffffffffffff-'}}]) {
    const f=simulation(opts);
    await assert.rejects(f.proof(),/NativeRequirementsIncomplete/);
    assert.ok(!f.writes.includes('CREATE') && !f.writes.includes('DELETE'));
    assert.notEqual(f.rows['worker.dns.lifecycle'].outcome,'passed');
  }
});

test('foreign placement, service ownership drift and pending retirement cannot satisfy the ECS lifecycle',async()=>{
  for (const opts of [{unsafeIngress:true},{lostTags:true},{retirementPending:true},{taskDefinition:{taskRoleArn:'other'}}]){
    const f=simulation(opts);
    await assert.rejects(f.proof(),/NativeRequirementsIncomplete/);
    assert.notEqual(f.rows['worker.ecs.retire'].outcome,'passed');
    if(!opts.retirementPending) assert.ok(!f.writes.includes('delete-service'));
    if(opts.unsafeIngress || opts.taskDefinition) assert.ok(!f.writes.includes('create-service'));
  }
});

test('the mapping check requires the actual SQS message ID and receipt before removing the exact mapping',async()=>{
  for(const opts of [{mappingDenied:true},{staleMessage:true}]) {
    const f=simulation(opts);
    await assert.rejects(f.proof(),/NativeRequirementsIncomplete/);
    assert.equal(f.rows['worker.lambda.mapping'].outcome,'failed');
    assert.equal(f.writes.includes('delete-mapping'),!!opts.staleMessage);
  }
});

test('operator guard evidence binds both direct observations to the same empty table',()=>{
  const {nonce,stack,fixture}=simulation();
  const TableName='perottino-guard-'+nonce;
  const before={at:new Date(Date.now()-1000).toISOString(),scan:{Count:0,ScannedCount:0},tags:{Tags:[
    {Key:'perottino:fixture',Value:nonce},{Key:'aws:cloudformation:stack-id',Value:stack.StackId},
    {Key:'aws:cloudformation:logical-id',Value:'Guard'}]},
    table:{Table:{TableName,TableArn:'arn:aws:dynamodb:'+region+':'+account+':table/'+TableName,TableId:randomUUID(),
      TableStatus:'ACTIVE',CreationDateTime:stack.CreationTime,KeySchema:[{AttributeName:'pk',KeyType:'HASH'}],
      AttributeDefinitions:[{AttributeName:'pk',AttributeType:'S'}]}}};
  const after={...before,at:new Date().toISOString()};
  const result=verifyGuard({fixture,before,after});
  assert.equal(result.fixtureDigest,hash(Buffer.from(fixture,'base64url')));
  assert.equal(result.unchanged,true);
  assert.equal(result.caller,'operator');
  for (const change of [{scan:{Count:1,ScannedCount:1}}, {tags:{Tags:[]}}, {table:{Table:{...after.table.Table,TableId:randomUUID()}}},
    {at:before.at}]){
    assert.throws(()=>verifyGuard({fixture,before,after:{...after,...change}}));
  }
});
