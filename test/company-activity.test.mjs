import assert from 'node:assert/strict';
import test from 'node:test';
import { createCompanyService } from '../src/company-service.mjs';
import { hostedAdapters } from '../src/company-adapters.mjs';
import { eventRows, withEmployeeTurn } from '../src/company-events.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { observeNativeTurn } from '../src/native-activity.mjs';
import { awsDenials, iamDenial } from '../src/aws-denials.mjs';
import { runCompanyPulse } from '../src/company-worker.mjs';
import { watchTurn } from '../src/resident-cadence.mjs';

const turnId='a'.repeat(64);
function fixture(t,adapters={}) {
  const records=makeSqliteRecords({filename:':memory:'});
  t.after(()=>records.close());
  const employee={id:'chief',role:'CEO',handle:'chief',name:'Chief',createdAt:'2020-01-01T00:00:00Z',desiredState:'active'};
  const store={employee:id=>id==='chief'?employee:undefined,listEmployees:()=>[employee],ceoId:()=>employee.id};
  const {execute}=createCompanyService({records,store,adapters});
  return {records,command:(op,input={})=>execute('chief',op,input),
    query:(input={})=>execute('owner','activity.timeline',input),execute,employee};
}
function stream(items,interrupt=false) {
  return {async runStreamed(){return {events:(async function*(){
    for(const item of items) yield item;
    if(interrupt) throw Error('Interrupted');
    yield {type:'item.completed',item:{id:'answer',type:'agent_message',text:'final private answer'}};
    yield {type:'turn.completed',usage:{input_tokens:5}};
  })()};}};
}

test('runtime streams native lifecycle into durable activity, filters by turn and never persists command text or output',async t=>{
  const {command,query,records,execute}=fixture(t);
  const native={id:'item-1',type:'command_execution',command:'/bin/bash -lc \'git push origin worker/private-secret\'',
    aggregated_output:'password-from-stdout'};
  const options={outputSchema:{type:'object'}};
  const publish=async event=>{
    await command('activity.record',{turnId,...event});
    await command('activity.record',{turnId,...event});
  };
  const result=await observeNativeTurn(stream([
    {type:'item.started',item:native},{type:'item.completed',item:{...native,status:'completed',exit_code:0}},
    {type:'item.completed',item:{id:'other',type:'command_execution',command:'npm test && echo unknown',status:'failed',exit_code:1}},
    {type:'item.completed',item:{id:'edit',type:'file_change',status:'completed',changes:[{path:'confidential-path',kind:'add'}]}},
  ]),'prompt',options,publish);
  assert.equal(result.finalResponse,'final private answer');
  assert.equal(result.usage.input_tokens,5);
  const {events}=await query({employeeId:'chief',turnId});
  assert.equal(events.length,4);
  assert.ok(events.every(event=>event.actor==='chief' && event.turnId===turnId));
  const push=events.filter(e=>e.action==='git.push');
  assert.equal(push.length,2);
  assert.equal(push[0].itemId,push[1].itemId);
  assert.deepEqual(push.map(e=>e.status).sort(),['started','succeeded']);
  assert.equal(events.find(e=>e.exitCode===1).action,undefined);
  assert.equal(events.find(e=>e.kind==='native.file').fileCount,1);
  assert.doesNotMatch(JSON.stringify(events),/private-secret|password-from-stdout|confidential-path|private answer|npm test/);
  assert.equal((await query({employeeId:'other'})).events.length,0);
  assert.equal((await query({turnId,kind:'native.shell',status:'failed'})).events.length,1);
  const first=await query({turnId,limit:1});
  const second=await query({turnId,after:first.next});
  assert.equal(new Set([...first.events,...second.events].map(e=>e.id)).size,4);
  await assert.rejects(query({turnId,kind:'native.shell',after:first.next}),{status:400});
  await assert.rejects(execute('chief','activity.timeline',{}),{status:403});
  await assert.rejects(execute('owner','activity.record',{}),{status:403});
  await assert.rejects(command('activity.record',{turnId,kind:'native.shell',itemId:turnId,status:'started',command:'forbidden'}),{status:400});
  await assert.rejects(command('activity.record',{turnId,kind:'native.shell',itemId:turnId,status:'started',
    guidance:{ownerVersion:'a'.repeat(64),soulVersion:1,instructions:'private text'}}),{status:400});
  assert.equal((await records.list('activity-turn#'+turnId)).items.length,4);
  await observeNativeTurn(stream([{type:'item.started',item:{...native,command:'node --test'}}],true),'',{},publish)
    .then(()=>assert.fail('Expected interruption'),e=>assert.match(e.message,/Interrupted/));
  assert.equal((await query({kind:'native.shell',status:'unknown'})).events[0].action,'tests.run');
});

test('a normal personal turn connects brokered tool receipts, domain effects and later reads to its observer timeline',async t=>{
  const {command,query,employee,records}=fixture(t);
  const state=await runCompanyPulse({actor:employee,workerId:'test-worker',execute:command,mode:'local',
    decide:async ctx=>!ctx.steps.length ? {op:'settings.effective',input:{}} :
      {op:'agenda.save',input:{goals:[],tasks:[],focus:'private-plan',decision:'private-decision',reason:'private-reason'}}});
  assert.equal(state,'worked');
  const {events}=await query({employeeId:'chief',kind:'turn.started'});
  assert.equal(events.length,1);
  const turn=events[0].turnId;
  const rows=(await query({turnId:turn})).events;
  assert.ok(rows.some(e=>e.kind==='agenda.saved'));
  assert.ok(rows.some(e=>e.kind==='tool.executed' && e.action==='settings.effective' && e.status==='succeeded'));
  assert.ok(rows.some(e=>e.kind==='tool.executed' && e.action==='agenda.save' && e.status==='started'));
  assert.doesNotMatch(JSON.stringify(rows),/private-plan|private-decision|private-reason/);
  await withEmployeeTurn('chief',turn,()=>records.transact(eventRows('file.written',{actor:'chief'},'receipt')));
  assert.equal((await query({turnId:turn,kind:'file.written'})).events.length,1);
  assert.equal((await query({since:'2100-01-01T00:00:00Z'})).events.length,0);
  assert.equal((await query({until:'2000-01-01T00:00:00Z'})).events.length,0);
});

test('AWS denials survive the resident callback and native receipt retries without persisting command contents',async t=>{
  const {command,query,employee,records}=fixture(t);
  const target='arn:aws:logs:us-east-1:111111111111:log-group:/aws/lambda/private-demo:*';
  const denial='User: arn:aws:sts::111111111111:assumed-role/private-principal/test is not authorized to perform: logs:CreateLogGroup on resource: '+target+' because no identity-based policy allows the logs:CreateLogGroup action';
  const shell=(id,cmd,output,exit_code)=>({type:'item.completed',item:{type:'command_execution',id,
    status:exit_code?'failed':'completed',command:cmd,aggregated_output:output,exit_code}});
  let turn;
  const state=await runCompanyPulse({actor:employee,workerId:'test-worker',execute:command,mode:'local',nativeWorkspace:true,
    decide:async (ctx,signal,{onNativeActivity})=>{
      turn=ctx.turnId;
      await observeNativeTurn(stream([
        shell('one',"bash -lc 'aws logs create-log-group --log-group-name private-demo'",
          'An error occurred (AccessDeniedException) when calling the CreateLogGroup operation: '+denial+'\nprivate-stdout',254),
        shell('two','aws cloudformation describe-stack-events --stack-name private-demo',
          JSON.stringify([{ResourceStatusReason:'Resource handler returned message: '+denial+' (HandlerErrorCode: AccessDenied)'},
            {ResourceStatusReason:denial},
            {ResourceStatusReason:'User: private-employee is not authorized to perform: lambda:PutFunctionConcurrency with an explicit deny in a permissions boundary'}]),0),
        shell('three','python deploy.py','botocore.exceptions.ClientError: An error occurred (UnauthorizedOperation) when calling the RunInstances operation: You are not authorized to perform this operation.',1),
        shell('four','node app.mjs','AccessDeniedException: User: private-person is not authorized to perform iam:PassRole on resource arn:aws:iam::111111111111:role/private-role',1),
        shell('five','curl example.invalid','403 AccessDenied',22),
      ]),'',{},async event=>{
        assert.doesNotMatch(JSON.stringify(event),/arn:aws:|private-|111111111111|botocore|describe-stack-events/);
        await onNativeActivity(event);
        await onNativeActivity(event);
      });
      return {op:'pass',input:{}};
    }});
  assert.equal(state,'worked');
  const {events}=await query({kind:'aws.denied'});
  assert.equal(events.length,5);
  assert.ok(events.every(e=>e.employeeId===employee.id && e.status==='denied' && e.turnId===turn && Number.isFinite(Date.parse(e.at))));
  const logs=events.filter(e=>e.action==='logs:CreateLogGroup');
  assert.equal(logs.length,2);
  assert.ok(logs.every(e=>e.reasonCode==='no_identity_policy'));
  assert.match(logs[0].resourceId,/^aws-[a-f0-9]{16}$/);
  assert.equal(logs[0].resourceId,logs[1].resourceId);
  assert.ok(events.some(e=>e.action==='iam:PassRole' && e.resourceId!==logs[0].resourceId));
  assert.ok(events.some(e=>e.action==='ec2:RunInstances'));
  const reserved=events.find(e=>e.action==='lambda:PutFunctionConcurrency');
  assert.equal(reserved.reasonCode,'permissions_boundary');
  const commandResult=(await query({kind:'native.shell',turnId:turn})).events.find(e=>e.itemId===reserved.itemId);
  assert.equal(commandResult.status,'succeeded');
  assert.equal(commandResult.exitCode,0);
  assert.deepEqual((await query({turnId:turn,kind:'aws.denied',employeeId:'chief',status:'denied'})).events,events);
  assert.equal((await query({kind:'aws.denied',employeeId:'other'})).events.length,0);
  assert.doesNotMatch(JSON.stringify((await records.list('company-events')).items),/arn:aws:|private-|111111111111|botocore|describe-stack-events/);
  const first=await query({kind:'aws.denied',limit:2});
  const rest=await query({kind:'aws.denied',after:first.next});
  assert.deepEqual([...first.events,...rest.events],events);
  await assert.rejects(query({after:first.next}),{status:400});
});

test('shell denials are a bounded vocabulary, validated again by the broker',async t=>{
  const {command,query}=fixture(t);
  const report={kind:'native.shell',itemId:turnId,turnId,status:'failed'};
  const valid={action:'logs:CreateLogGroup',reasonCode:'access_denied',resourceId:'aws-'+'1'.repeat(16)};
  for(const denial of [{...valid,action:'logs:PrivateText'},{...valid,reasonCode:'private'},
    {...valid,resourceId:'arn:aws:logs:private'},{...valid,details:'private'},null]) {
    await assert.rejects(command('activity.record',{...report,denials:[denial]}),{status:400});
  }
  for(const invalid of [{status:'started'},{kind:'native.file'},{denials:[...Array(20).fill(valid)]}])
    await assert.rejects(command('activity.record',{...report,denials:[valid],...invalid}),{status:400});
  await command('activity.record',{...report,denials:[valid]});
  await assert.rejects(command('activity.record',{...report,denials:[{...valid,action:'iam:PassRole'}]}),{status:409});
  assert.equal((await query({kind:'aws.denied'})).events.length,1);
});

test('AWS output parsing ignores unrelated forbidden responses and never reflects unfamiliar tokens',()=>{
  assert.deepEqual(awsDenials('curl https://example.test','HTTP 403 Forbidden\nAccessDenied'),[]);
  assert.deepEqual(awsDenials('npm test','AccessDeniedException: no permission'),[]);
  assert.deepEqual(awsDenials('aws s3api get-object','An error occurred (403) when calling the HeadObject operation: Forbidden'),
    [{action:'s3:HeadObject',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws elbv2 describe-target-health','AccessDeniedException: private target'),
    [{action:'elasticloadbalancing:DescribeTargetHealth',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws --region us-east-1 logs create-log-group','AccessDeniedException: No access'),
    [{action:'logs:CreateLogGroup',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws cloudformation describe-stack-events',
    'Resource handler returned message: "Access denied for operation AWS::Logs::LogGroup." (HandlerErrorCode: AccessDenied)'),
    [{action:'logs:UnknownAction',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws cloudformation describe-stack-events',
    'Resource handler returned message: "Access denied." (HandlerErrorCode: AccessDenied)'),
    [{action:'aws:UnknownAction',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('node deploy','An error occurred (AccessDenied) when calling the PassRole operation: denied'),
    [{action:'iam:PassRole',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws iam read-private-key','User is not authorized to perform: iam:PrivateToken on resource: private-key'),
    [{action:'iam:UnknownAction',reasonCode:'access_denied'}]);
  const many=Array.from({length:100},(_,i)=>'User is not authorized to perform: logs:CreateLogGroup on resource: arn:aws:logs:us-east-1:111111111111:log-group:private-'+i).join('\n');
  const reports=awsDenials('aws cloudformation describe-stack-events',many);
  assert.equal(reports.length,16);
  assert.doesNotMatch(JSON.stringify(reports),/arn:aws|private|111111111111/);
});

test('only active, network-enabled employees can request roles and provider denials link to their turn',async t=>{
  const calls=[];
  const roleArn='arn:aws:iam::111111111111:role/private-role';
  const denial=iamDenial(new (class ListAttachedRolePoliciesCommand {})(),roleArn);
  const {query,execute,command,employee}=fixture(t,{projectRoles:async input=>{
    calls.push(input);
    if (input.operation==='delete')
      throw Object.assign(new Error('Synthetic IAM rejection'),{status:403,awsDenial:denial});
    return {roleArn,state:'ready'};
  }});
  const params={operation:'ensure',name:'test',service:'lambda',commit:'a'.repeat(40),
    author:'private-author',branch:'private-branch',requestId:'private-id'};
  const request=input=>command('application.role',input);
  await assert.rejects(execute('owner','application.role',params),{status:403});
  for (const extra of [{agentId:'ceo'},{policy:'different'},{requestId:''}])
    await assert.rejects(request({...params,...extra}),{status:400});
  employee.desiredState='paused';
  await assert.rejects(request(params),{status:403});
  employee.desiredState='active';
  await execute('owner','settings.update',{requestId:'offline',settings:{networkAccess:false}});
  await assert.rejects(request(params),{status:403});
  assert.equal(calls.length,0);
  assert.deepEqual((await query({kind:'aws.denied'})).events,[]);
  await execute('owner','settings.update',{requestId:'online',settings:{networkAccess:true}});
  assert.deepEqual(await request(params),{roleArn,state:'ready'});
  assert.deepEqual(calls,[{...params,agentId:'chief'}]);
  const remove={operation:'delete',name:'test',service:'lambda',roleId:'private-role-id',requestId:'private-delete'};
  for (let n=0;n<2;n++) await assert.rejects(withEmployeeTurn(employee.id,turnId,()=>request(remove)),{status:403});
  const {events}=await query({kind:'aws.denied'});
  assert.equal(events.length,1);
  assert.equal(events[0].action,'iam:ListAttachedRolePolicies');
  assert.equal(events[0].actor,employee.id);
  assert.equal(events[0].turnId,turnId);
  assert.equal(events[0].resourceId,denial.resourceId);
  assert.doesNotMatch(JSON.stringify(events),/arn:aws|111111111111|private|Synthetic/);
  await assert.rejects(fixture(t).command('application.role',params),{status:503});
});

test('ECS service changes check the caller and network policy and attribute only verified AWS denials',async t=>{
  assert.equal(hostedAdapters({}).projectEcs,undefined);
  assert.equal(typeof hostedAdapters({PEROTTINO_PROJECT_ROLE_POLICY_ARN:'fixture'}).projectEcs,'function');
  const calls=[];
  let action='ecs:UpdateService';
  const {query,execute,command,employee}=fixture(t,{projectEcs:async input=>{
    calls.push(input);
    throw Object.assign(new Error('private-provider-error'),{status:403,code:'ECS_DENIED',
      awsDenial:{action,reasonCode:'access_denied',resourceId:'aws-'+'2'.repeat(16)}});
  }});
  const params={operation:'update',cluster:'private-cluster',service:'private-service',
    taskDefinitionArn:'private-task:1',subnets:['subnet-abcdef12'],securityGroups:['sg-abcdef12'],
    desiredCount:0,requestId:'private-id'};
  const request=extra=>command('application.ecs',{...params,...extra});
  await assert.rejects(fixture(t).command('application.ecs',params),{status:503});
  await assert.rejects(execute('owner','application.ecs',params),{status:403});
  for (const extra of [{agentId:'ceo'},{roleId:'untrusted'},{requestId:''},{networkConfiguration:{}}])
    await assert.rejects(request(extra),{status:400});
  employee.desiredState='paused';
  await assert.rejects(request(),{status:403});
  employee.desiredState='active';
  await execute('owner','settings.update',{requestId:'offline',settings:{networkAccess:false}});
  await assert.rejects(request(),{status:403});
  assert.equal(calls.length,0);
  await execute('owner','settings.update',{requestId:'online',settings:{networkAccess:true}});
  const actions=['ecs:UpdateService','ecs:DescribeTaskDefinition','ec2:DescribeVpcs','elasticloadbalancing:DescribeTags'];
  for (action of [...actions,actions[0],'iam:CreateRole','ecs:PrivateAction'])
    await assert.rejects(withEmployeeTurn(employee.id,turnId,request),{status:403});
  assert.deepEqual(calls[0],{...params,agentId:employee.id});
  const {events}=await query({kind:'aws.denied',turnId});
  assert.deepEqual(events.map(e=>e.action).sort(),actions.sort());
  assert.ok(events.every(e=>e.actor===employee.id && e.status==='denied'));
  assert.doesNotMatch(JSON.stringify(events),/private|subnet-|sg-/);
});

test('only active employees with network access can manage SQS triggers and denial evidence stays private',async t=>{
  assert.equal(hostedAdapters({}).projectMapping,undefined);
  assert.equal(typeof hostedAdapters({PEROTTINO_PROJECT_ROLE_POLICY_ARN:'fixture'}).projectMapping,'function');
  const calls=[];
  const {query,execute,command,employee}=fixture(t,{projectMapping:async input=>{
    calls.push(input);
    throw Object.assign(new Error('private-provider-error'),{status:403,code:'MAPPING_DENIED',
      awsDenial:{action:'lambda:CreateEventSourceMapping',reasonCode:'access_denied',resourceId:'aws-'+'2'.repeat(16)}});
  }});
  const params={operation:'create',queue:'private-queue',functionName:'private-function',requestId:'private-id'};
  const op='application.mapping', request=()=>command(op,params);
  await assert.rejects(fixture(t).command(op,params),{status:503});
  await assert.rejects(execute('owner',op,params),{status:403});
  await assert.rejects(command(op,{...params,agentId:'other'}),{status:400});
  employee.desiredState='paused';
  await assert.rejects(request(),{status:403});
  employee.desiredState='active';
  await execute('owner','settings.update',{requestId:'offline',settings:{networkAccess:false}});
  await assert.rejects(request(),{status:403});
  assert.equal(calls.length,0);
  await execute('owner','settings.update',{requestId:'online',settings:{networkAccess:true}});
  await assert.rejects(withEmployeeTurn(employee.id,turnId,request),{status:403,code:'MAPPING_DENIED'});
  assert.deepEqual(calls,[{...params,agentId:employee.id}]);
  const {events}=await query({kind:'aws.denied',turnId});
  assert.deepEqual(events.map(e=>e.action),['lambda:CreateEventSourceMapping']);
  assert.doesNotMatch(JSON.stringify(events),/private/);
});

test('SDK subagent operations reach the parent turn timeline once without child identities, work or output',async t=>{
  const {command,query,employee}=fixture(t);
  const event=(type,id,tool,status)=>({type,item:{
    type:'collab_tool_call',id:'private-item-'+id,tool,status,prompt:'private-task',
    sender_thread_id:'private-parent',receiver_thread_ids:['private-child'],
    agents_states:{'private-child':{status:'errored',message:'private-output'}},exit_code:3,
  }});
  let turn;
  const observed=[];
  const state=await runCompanyPulse({actor:employee,workerId:'test-worker',execute:command,mode:'local',nativeWorkspace:true,
    decide:async (ctx,signal,{onNativeActivity})=>{
      turn=ctx.turnId;
      const result=await observeNativeTurn(stream([
        event('item.started',1,'spawn_agent','in_progress'),event('item.completed',1,'spawn_agent','completed'),
        event('item.completed',2,'wait','failed'),event('item.completed',3,'send_input','private-status'),
        event('item.completed',4,'private-tool','completed'),
      ]),'',{},async item=>{
        observed.push(item);
        await onNativeActivity(item);
        await onNativeActivity(item);
      });
      assert.deepEqual(result.items,[]);
      return {op:'pass',input:{}};
    }});
  assert.equal(state,'worked');
  assert.deepEqual(observed.map(e=>[e.action,e.status]),[
    ['spawn_agent','started'],['spawn_agent','succeeded'],['wait','failed'],['send_input','unknown']]);
  assert.ok(observed.every(e=>Object.keys(e).sort().join(',')==='action,itemId,kind,status' && /^[a-f0-9]{64}$/.test(e.itemId)));
  assert.equal(observed[0].itemId,observed[1].itemId);
  const {events}=await query({turnId:turn,kind:'native.subagent'});
  assert.equal(events.length,4);
  assert.ok(events.every(e=>e.actor===employee.id && e.turnId===turn && e.kind==='native.subagent'));
  assert.doesNotMatch(JSON.stringify({events,observed}),/private-|receiver_thread_ids|agents_states|prompt|exitCode/);
  const record={turnId:turn,...observed[0]};
  for (const invalid of [{action:'private-tool'},{prompt:'private-task'},{receiver_thread_ids:[]},{agents_states:{}},
      {action:undefined},{status:'private-status'},{kind:'native.shell'},{action:'git.push'},{exitCode:1},{fileCount:1}])
    await assert.rejects(command('activity.record',{...record,...invalid}),{status:400});
});

test('a subagent wait signals progress without disabling the inactivity deadline',async()=>{
  let now=0,tick,aborted;
  const monitor=watchTurn({actor:{id:'chief'},turn:{id:turnId,source:{channel:'timer'}},
    signal:new AbortController().signal,abort:error=>{aborted=error;},settings:{inactivitySeconds:30},now:()=>now,
    wait:()=>new Promise(resolve=>{tick=resolve;})});
  const advance=async ms=>{now+=ms;tick();await new Promise(setImmediate);};
  monitor.progress({kind:'native.shell',itemId:'command',status:'started'});
  await advance(30000);
  assert.equal(aborted,undefined);
  monitor.progress({kind:'native.shell',itemId:'command',status:'succeeded'});
  await advance(15000);
  monitor.progress({kind:'native.subagent',itemId:'wait',action:'wait',status:'started'});
  await advance(15000);
  assert.equal(aborted,undefined);
  await advance(15000);
  assert.equal(aborted?.name,'TimeoutError');
  await monitor.close('test');
});
