import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectMapping } from '../src/project-mapping.mjs';
import { projectDeploymentAccess } from '../infra/project-permissions.mjs';
import { validDenials } from '../src/aws-denials.mjs';

const account='111111111111',region='us-east-1',scope='11111111-1111-4111-8111-111111111111-dev';
const {prefix,tags}=projectDeploymentAccess({account,region,scope,factoryScopedNames:true});
const policy='arn:aws:iam::'+account+':policy/', role='arn:aws:iam::'+account+':role/factory/'+scope+'/';
const env={AWS_REGION:region,PEROTTINO_SCOPE:scope,PEROTTINO_PROJECT_AWS_PREFIX:prefix,
  PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN:policy+'Boundary',PEROTTINO_PROJECT_AWS_TAGS:JSON.stringify(tags),
  PEROTTINO_PROJECT_ROLE_POLICY_ARN:policy+'factory/'+scope+'/co-dev-application-runtime-1234567890abcdef',
  PEROTTINO_PROJECT_RUNTIME_ROLE_ARN:role+'runtime'};
const pair={agentId:'agent-1',requestId:'request-3',queue:prefix+'orders',functionName:prefix+'worker'};
const create={...pair,operation:'create',batchSize:30,enabled:false,
  commit:'a'.repeat(40),branch:'feat/jobs',author:'Sample Employee'};
const mappingId='ba003460-e43e-4fe2-88ab-ffa921a1651e';
const update={...pair,operation:'update',mappingId,batchSize:1,enabled:true};
const remove={...pair,operation:'delete',mappingId};
const inspect={...pair,operation:'inspect'};
const fn='arn:aws:lambda:'+region+':'+account+':function:'+pair.functionName;
const queue='arn:aws:sqs:'+region+':'+account+':'+pair.queue;
const arn='arn:aws:lambda:'+region+':'+account+':event-source-mapping:'+mappingId;

function fixture() {
  const f={calls:[],writes:[],queue:tags,fn:tags,role:env.PEROTTINO_PROJECT_RUNTIME_ROLE_ARN};
  const provider={async send(command) {
    const op=command.constructor.name.replace(/Command$/,''), input=command.input;
    f.calls.push(op);
    if (f.error===op) throw Object.assign(Error('unredacted provider output'),{name:f.code});
    switch (op) {
      case 'ListEventSourceMappings':
        assert.deepEqual(input,{FunctionName:fn,EventSourceArn:queue,MaxItems:2});
        return {EventSourceMappings:f.mapping?[f.mapping]:[], NextMarker:f.next};
      case 'ListTags':
        assert.ok([fn,arn].includes(input.Resource));
        return {Tags:input.Resource===fn?f.fn:f.tags};
      case 'GetFunctionConfiguration':
        assert.deepEqual(input,{FunctionName:fn});
        return {FunctionArn:fn,State:'Active',Role:f.role};
      case 'ListQueueTags':
        assert.deepEqual(input,{QueueUrl:'https://sqs.us-east-1.amazonaws.com/'+account+'/'+pair.queue});
        return {Tags:f.queue};
    }
    f.writes.push([op,input]);
    if (op==='CreateEventSourceMapping') {
      f.tags=input.Tags;
      f.mapping={UUID:mappingId,FunctionArn:fn,EventSourceArn:queue,State:'Creating',BatchSize:input.BatchSize,
        LastProcessingResult:'private provider details'};
    } else if (op==='UpdateEventSourceMapping') {
      f.mapping={...f.mapping,BatchSize:input.BatchSize,State:'Updating'};
    } else if (op==='DeleteEventSourceMapping') {
      f.mapping={...f.mapping,State:'Deleting'};
    } else throw new Error(op);
    return f.mapping;
  }};
  f.run=createProjectMapping(env,{lambda:provider,sqs:provider});
  return f;
}

test('one SQS pair can be created, reconciled after a lost response, enabled, inspected and removed',async()=>{
  const f=fixture();
  assert.deepEqual(await f.run(inspect),{state:'absent'});
  const result=await f.run(create);
  assert.deepEqual(result,{mappingId,state:'Creating',batchSize:30});
  const [operation,input]=f.writes[0];
  assert.equal(operation,'CreateEventSourceMapping');
  assert.deepEqual(input,{Enabled:false,BatchSize:30,MaximumBatchingWindowInSeconds:1,FunctionName:fn,EventSourceArn:queue,Tags:f.tags});
  assert.equal(f.tags['factory:created-by'],create.agentId);
  assert.equal(f.tags['factory:source-commit'],create.commit);
  assert.equal(f.tags['perottino:integration'],'sqs-lambda');
  assert.deepEqual(await f.run(create),result);
  await assert.rejects(f.run({...create,requestId:'new'}),{code:'MAPPING_CONFLICT'});
  await assert.rejects(f.run({...create,batchSize:2}),{code:'MAPPING_CONFLICT'});
  f.role=role+'work/'+prefix+'l'+'f'.repeat(63-prefix.length);
  f.mapping.State='Disabled';
  assert.deepEqual(await f.run(update),{mappingId,state:'Updating',batchSize:1});
  assert.deepEqual(f.writes[1],['UpdateEventSourceMapping',{UUID:mappingId,FunctionName:fn,BatchSize:1,Enabled:true,MaximumBatchingWindowInSeconds:0}]);
  f.mapping.State='Enabled';
  assert.deepEqual(await f.run(inspect),{mappingId,state:'Enabled',batchSize:1});
  assert.equal((await f.run(remove)).state,'Deleting');
  assert.deepEqual(f.writes[2],['DeleteEventSourceMapping',{UUID:mappingId}]);
  assert.equal((await f.run(remove)).state,'Deleting');
  f.mapping=null;
  assert.deepEqual(await f.run(remove),{state:'absent'});
  assert.equal(f.writes.length,3);
});

test('malformed identifiers, foreign resources, raw AWS options and stale references fail closed',async()=>{
  const f=fixture();
  for (const delta of [{functionName:'owner-api'},{functionName:fn},{queue:'other'},{queue},
    {queue:pair.queue+'.fifo'},{batchSize:10001},{batchSize:0},{enabled:'yes'},{branch:null},
    {operation:'constructor'},{DestinationConfig:{}},{RoleArn:'other'},{operation:'delete'}])
    await assert.rejects(f.run({...create,...delta}),{code:'MAPPING_INPUT'});
  assert.equal(f.calls.length,0);
  for(const attr of ['queue','fn','role']){
    const prior=f[attr];
    f[attr]=attr==='role'?role+'employee-runtime':{...tags,'factory:s':'other'};
    await assert.rejects(f.run(create),{code:'MAPPING_ENDPOINT'});
    f[attr]=prior;
  }
  assert.equal(f.writes.length,0);
  await f.run(create);
  await assert.rejects(f.run({...remove,mappingId:'f'+mappingId.slice(1)}),{code:'MAPPING_CONFLICT'});
  f.next='unexpected';
  await assert.rejects(f.run(remove),{code:'MAPPING_CONFLICT'});
  f.next=undefined;
  f.mapping.EventSourceArn='foreign';
  await assert.rejects(f.run(update),{code:'MAPPING_CONFLICT'});
  f.mapping.EventSourceArn=queue;
  f.tags['perottino:integration']='unmanaged';
  await assert.rejects(f.run(remove),{code:'MAPPING_CONFLICT'});
  assert.equal(f.writes.length,1);
});

test('IAM denials retain only operational identifiers, and uncertain provider writes are never auto-retried',async()=>{
  for(const [op,code] of [['ListQueueTags','AccessDeniedException'],['CreateEventSourceMapping','AccessDeniedException'],
    ['ListTags','NetworkError'],['CreateEventSourceMapping','TimeoutError'],['CreateEventSourceMapping','InvalidParameterValueException']]){
    const f=fixture();
    f.error=op;
    f.code=code;
    await assert.rejects(f.run(create),error=>{
      assert.doesNotMatch(error.message+JSON.stringify(error),/unredacted|arn:|orders|worker/);
      if (code==='AccessDeniedException') {
        assert.equal(error.code,'MAPPING_DENIED');
        assert.ok(validDenials([error.awsDenial]));
        assert.equal(error.awsDenial.action,(op==='ListQueueTags'?'sqs:':'lambda:')+op);
      } else assert.equal(error.code,code==='NetworkError'?'MAPPING_READ':
        code==='InvalidParameterValueException'?'MAPPING_REJECTED':'MAPPING_UNKNOWN');
      return true;
    });
    assert.equal(f.calls.filter(action=>action===op).length,1);
  }
});
