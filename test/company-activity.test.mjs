import assert from 'node:assert/strict';
import test from 'node:test';
import { createCompanyService } from '../src/company-service.mjs';
import { hostedAdapters } from '../src/company-adapters.mjs';
import { eventRows, withEmployeeTurn } from '../src/company-events.mjs';
import { makeSqliteRecords } from '../src/foundation-records.mjs';
import { observeNativeTurn } from '../src/native-activity.mjs';
import { awsDenials, validDenials } from '../src/aws-denials.mjs';
import { commandName } from '../src/command-observation.mjs';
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
  assert.ok(push.every(e=>e.commandName==='git push'));
  assert.ok(Number.isSafeInteger(push.find(e=>e.status==='succeeded').durationMs));
  assert.equal(push.find(e=>e.status==='started').durationMs,undefined);
  assert.equal(events.find(e=>e.exitCode===1).reasonCode,'nonzero_exit');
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
  const [unknown]=(await query({kind:'native.shell',status:'unknown'})).events;
  assert.equal(unknown.action,'tests.run');
  assert.equal(unknown.reasonCode,'interrupted');
  assert.ok(Number.isSafeInteger(unknown.durationMs));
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
        assert.doesNotMatch(JSON.stringify(event),/arn:aws:|private-|111111111111|botocore|--stack-name/);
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
  assert.ok(logs.every(e=>e.principalType==='assumed-role' && /^aws-[a-f0-9]{16}$/.test(e.principalId)));
  assert.equal(logs[0].principalId,logs[1].principalId);
  assert.match(logs[0].resourceId,/^aws-[a-f0-9]{16}$/);
  assert.equal(logs[0].resourceId,logs[1].resourceId);
  assert.ok(events.some(e=>e.action==='iam:PassRole' && e.resourceId!==logs[0].resourceId));
  assert.ok(events.some(e=>e.action==='ec2:RunInstances'));
  const reserved=events.find(e=>e.action==='lambda:PutFunctionConcurrency');
  assert.equal(reserved.reasonCode,'permissions_boundary');
  assert.equal(reserved.shellStatus,'succeeded');
  assert.equal(reserved.exitCode,0);
  assert.equal(reserved.commandName,'aws cloudformation describe-stack-events');
  const commandResult=(await query({kind:'native.shell',turnId:turn})).events.find(e=>e.itemId===reserved.itemId);
  assert.equal(commandResult.status,'succeeded');
  assert.equal(commandResult.exitCode,0);
  assert.equal(commandResult.denialCount,2);
  assert.equal(commandResult.reasonCode,undefined);
  assert.deepEqual((await query({turnId:turn,kind:'aws.denied',employeeId:'chief',status:'denied'})).events,events);
  assert.equal((await query({kind:'aws.denied',employeeId:'other'})).events.length,0);
  assert.doesNotMatch(JSON.stringify((await records.list('company-events')).items),/arn:aws:|private-|111111111111|botocore|--stack-name/);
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
    {...valid,resourceId:'arn:aws:logs:private'},{...valid,details:'private'},null,
    {...valid,awsRequestId:'private'},{...valid,principalType:'private'},{...valid,principalId:'private'},
    {...valid,actionId:'private'},{...valid,resourceScope:'private'},{...valid,actionSource:'private'},
    {...valid,iamAction:'iam:PassRole'},{...valid,requirementId:'worker.ecs.service'}]) {
    await assert.rejects(command('activity.record',{...report,denials:[denial]}),{status:400});
  }
  for(const invalid of [{status:'started'},{kind:'native.file'},{denials:[...Array(20).fill(valid)]},
    {commandName:'aws iam create-role --role-name private'},{commandName:'git push private'},
    {reasonCode:'private'},{durationMs:1.5},{durationMs:-1},{status:'succeeded',exitCode:1},
    {status:'succeeded',reasonCode:'disk_full'},{denialCount:10},
    {requirementId:'worker.ecs.service'},{accessPath:'employee-api'},{targetClass:'private'}])
    await assert.rejects(command('activity.record',{...report,denials:[valid],...invalid}),{status:400});
  await command('activity.record',{...report,denials:[valid]});
  await assert.rejects(command('activity.record',{...report,denials:[{...valid,action:'iam:PassRole'}]}),{status:409});
  assert.equal((await query({kind:'aws.denied'})).events.length,1);
});

test('shell and AWS outcomes retain safe diagnostics across employee callbacks and repeated listings',async t=>{
  const {command,query,records}=fixture(t);
  const id='acc370ae-44d5-4b8b-9689-20632c65c694';
  const identity='arn:aws:sts::111111111111:assumed-role/private-role/private-session';
  const blocked='AccessDeniedException: User: '+identity+' is not authorized to perform: ecs:ListClusters on resource: * '+
    'because no permissions boundary allows the ecs:ListClusters action (Service: AmazonECS; Request ID: '+id+')';
  const invoke={type:'command_execution',id:'private-item',
    command:"/bin/bash -lc 'set -euo pipefail; cd /private-dir && AWS_PROFILE=private-profile aws --region us-east-1 ecs list-clusters --output json'"};
  await observeNativeTurn(stream([
    {type:'item.started',item:invoke},
    {type:'item.completed',item:{...invoke,status:'completed',exit_code:254,
      aggregated_output:blocked+'\n'+blocked+'\nprivate-output\nAuthorization: Bearer planted-credential'}},
    {type:'item.completed',item:{...invoke,id:'other',command:'python3 private-path',status:'failed',
      exit_code:1,aggregated_output:'private data ENOSPC'}},
  ]),'',{},async event=>{
    await command('activity.record',{turnId,...event});
    await command('activity.record',{turnId,...event});
  });
  const {events}=await query({turnId});
  const denials=events.filter(e=>e.kind==='aws.denied');
  assert.equal(denials.length,1);
  const [denied]=denials;
  assert.equal(denied.commandName,'aws ecs list-clusters');
  assert.equal(denied.action,'ecs:ListClusters');
  assert.equal(denied.actionSource,'iam');
  assert.equal(denied.awsRequestId,id);
  assert.equal(denied.resourceScope,'*');
  assert.equal(denied.principalType,'assumed-role');
  assert.match(denied.principalId,/^aws-[a-f0-9]{16}$/);
  assert.equal(denied.reasonCode,'permissions_boundary');
  const failed=events.find(e=>e.itemId===denied.itemId && e.kind==='native.shell' && e.status==='failed');
  assert.equal(failed.denialCount,1);
  assert.equal(failed.reasonCode,'aws_denied');
  assert.equal(failed.durationMs,denied.durationMs);
  assert.ok(Number.isSafeInteger(failed.durationMs));
  assert.equal(failed.exitCode,254);
  assert.equal(events.find(e=>e.commandName==='python3').reasonCode,'disk_full');
  const itemId=denied.itemId;
  const scoped=await query({turnId,itemId,limit:1});
  const remaining=await query({turnId,itemId,after:scoped.next});
  assert.deepEqual([...scoped.events,...remaining.events],events.filter(e=>e.itemId===itemId));
  assert.equal(remaining.events.length,2);
  for (const invalid of [{itemId},{turnId,itemId:'private'},{turnId,itemId:[itemId]},
    {turnId,itemId:'e'.repeat(64),after:scoped.next},{turnId,after:scoped.next}])
    await assert.rejects(query(invalid),{status:400});
  assert.doesNotMatch(JSON.stringify((await records.list('company-events')).items),/private|planted|arn:aws:|111111111111|--output|Bearer/);
  const another=blocked.replace('private-session','another-session');
  const separate=awsDenials('aws ecs list-clusters',blocked+'\n'+another+'\n'+another.replace(id,'private-request'));
  assert.equal(separate.length,2);
  assert.equal(separate[0].principalId,separate[1].principalId);
  assert.match(separate[1].awsRequestId,/^aws-[a-f0-9]{16}$/);
  assert.ok(validDenials(separate));
  const wrapped=blocked.replace(/ (is not authorized|on resource|because no|Request ID)/g,'\n    $1');
  assert.deepEqual(awsDenials('aws ecs list-clusters',wrapped),[separate[0]]);
});

test('safe command names retain common operations and never return arguments, filenames or unlisted tools',()=>{
  for(const [raw,label] of [
    ["bash -lc 'node --test'",'node --test'],['npm run build -- private','npm run build'],
    ['git commit -m "private message"','git commit'],['gh pr create --body private','gh pr create'],
    ['aws cognito-idp create-user-pool-client --client-name private','aws cognito-idp create-user-pool-client'],
    ['aws ecs deregister-task-definition --task-definition private','aws ecs deregister-task-definition'],
    ['aws ecs private-command --secret private','aws ecs'],['aws private-service private-key','aws'],
    ['python3 -m pytest private','python3 -m pytest'],['./private-tool','shell'],
    ['node -e "private code"','node'],['npm run private','npm run'],['private','shell'],
  ]) assert.equal(commandName(raw),label);
});

test('AWS output parsing ignores unrelated forbidden responses and never reflects unfamiliar tokens',()=>{
  assert.deepEqual(awsDenials('curl https://example.test','HTTP 403 Forbidden\nAccessDenied'),[]);
  assert.deepEqual(awsDenials('npm test','AccessDeniedException: no permission'),[]);
  assert.deepEqual(awsDenials('aws s3api get-object','An error occurred (403) when calling the HeadObject operation: Forbidden'),
    [{action:'s3:HeadObject',actionSource:'api',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws elbv2 describe-target-health','AccessDeniedException: private target'),
    [{action:'elasticloadbalancing:DescribeTargetHealth',actionSource:'cli',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws --region us-east-1 logs create-log-group','AccessDeniedException: No access'),
    [{action:'logs:CreateLogGroup',actionSource:'cli',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws cloudformation describe-stack-events',
    'Resource handler returned message: "Access denied for operation AWS::Logs::LogGroup." (HandlerErrorCode: AccessDenied)'),
    [{action:'logs:UnknownAction',actionSource:'unknown',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('aws cloudformation describe-stack-events',
    'Resource handler returned message: "Access denied." (HandlerErrorCode: AccessDenied)'),
    [{action:'aws:UnknownAction',actionSource:'unknown',reasonCode:'access_denied'}]);
  assert.deepEqual(awsDenials('node deploy','An error occurred (AccessDenied) when calling the PassRole operation: denied'),
    [{action:'iam:PassRole',actionSource:'api',reasonCode:'access_denied'}]);
  const [unknown]=awsDenials('aws iam read-private-key','User is not authorized to perform: iam:PrivateToken on resource: private-key');
  assert.deepEqual(unknown,{action:'iam:UnknownAction',actionId:unknown.actionId,actionSource:'iam',reasonCode:'access_denied'});
  assert.match(unknown.actionId,/^aws-[a-f0-9]{16}$/);
  const many=Array.from({length:100},(_,i)=>'User is not authorized to perform: logs:CreateLogGroup on resource: arn:aws:logs:us-east-1:111111111111:log-group:private-'+i).join('\n');
  const reports=awsDenials('aws cloudformation describe-stack-events',many);
  assert.equal(reports.length,16);
  assert.doesNotMatch(JSON.stringify(reports),/arn:aws|private|111111111111/);
});

test('AWS command and denial records derive access requirements independently without trusting shell text',async t=>{
  const {command,query}=fixture(t);
  const cases=[
    ['cloudformation list-stacks','cloudformation:ListStacks','worker.cfn.list','stack'],
    ['cloudformation create-stack','cloudformation:CreateStack','worker.cfn.lifecycle','stack'],
    ['cloudformation update-stack','cloudformation:UpdateStack','worker.cfn.lifecycle','stack'],
    ['cloudformation delete-stack','cloudformation:DeleteStack','worker.cfn.lifecycle','stack'],
    ['ecs describe-task-definition','ecs:DescribeTaskDefinition','worker.ecs.inspect','task-definition'],
    ['route53 list-resource-record-sets','route53:ListResourceRecordSets','worker.dns.list','hosted-zone'],
    ['route53 change-resource-record-sets','route53:ChangeResourceRecordSets','worker.dns.lifecycle','record-set'],
    ['ecs create-service','ecs:CreateService','worker.ecs.service','service'],
    ['ecs update-service','ecs:UpdateService','worker.ecs.service','service'],
    ['ecs deregister-task-definition','ecs:DeregisterTaskDefinition','worker.ecs.retire','task-definition'],
    ['lambda create-event-source-mapping','lambda:CreateEventSourceMapping','worker.lambda.mapping','event-source-mapping'],
  ];
  const items=cases.map(([cli,action])=>({type:'item.completed',item:{
    type:'command_execution',id:action,status:'failed',exit_code:254,
    command:'aws --region us-east-1 '+cli+' --private-token private-argument',
    aggregated_output:'User private-person is not authorized to perform: '+action+' private-output',
  }}));
  items.push({type:'item.completed',item:{type:'command_execution',id:'history',status:'completed',exit_code:0,
    command:'aws cloudformation describe-stack-events',aggregated_output:
      'ResourceStatusReason: User private-person is not authorized to perform: ecs:CreateService'}});
  await observeNativeTurn(stream(items),'',{},event=>command('activity.record',{turnId,...event}));
  const {events}=await query({turnId});
  for (const [cli,action,requirementId,targetClass] of cases) {
    const pair=events.filter(e=>e.commandName==='aws '+cli);
    assert.equal(pair.length,2,cli);
    assert.equal(pair.find(e=>e.kind==='aws.denied').action,action);
    assert.ok(pair.every(e=>e.accessPath==='worker-shell' && e.requirementId===requirementId && e.targetClass===targetClass),cli);
  }
  const history=events.filter(e=>e.commandName==='aws cloudformation describe-stack-events');
  assert.equal(history.find(e=>e.kind==='aws.denied').requirementId,'worker.ecs.service');
  assert.equal(history.find(e=>e.kind==='native.shell').requirementId,undefined);
  assert.doesNotMatch(JSON.stringify(events),/private-|--region/);
});

test('the employee API rejects retired infrastructure operations even with old role configuration',async t=>{
  const adapters=hostedAdapters({PEROTTINO_PROJECT_ROLE_POLICY_ARN:'previous-release'});
  for (const key of ['projectRoles','projectEcs','projectMapping']) assert.equal(adapters[key],undefined);
  const calls=[];
  const {execute,command}=fixture(t,{projectRoles:()=>calls.push('role'),
    projectEcs:()=>calls.push('service'),projectMapping:()=>calls.push('source')});
  for (const op of ['application.role','application.ecs','application.mapping']) {
    await assert.rejects(command(op,{requestId:'employee'}),{status:404});
    await assert.rejects(execute('owner',op,{requestId:'owner'}),{status:404});
  }
  assert.deepEqual(calls,[]);
});

test('historical employee API permission failures remain visible after direct AWS cutover',async t=>{
  const {records,query}=fixture(t);
  await withEmployeeTurn('chief',turnId,()=>records.transact(eventRows('aws.denied',{
    actor:'chief',employeeId:'chief',status:'denied',action:'iam:PassRole',apiAction:'ecs:UpdateService',
    actionSource:'iam',reasonCode:'access_denied',awsRequestId:'aws-0123456789abcdef',
  },'prior-denial')));
  const {events}=await query({turnId,kind:'aws.denied'});
  assert.equal(events.length,1);
  assert.equal(events[0].apiAction,'ecs:UpdateService');
  assert.equal(events[0].requirementId,'worker.ecs.service');
  assert.equal(events[0].accessPath,'employee-api');
  assert.equal(events[0].targetClass,'service');
  assert.equal(events[0].actionSource,'iam');
  assert.equal(events[0].action,'iam:PassRole');
  assert.equal(events[0].awsRequestId,'aws-0123456789abcdef');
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
