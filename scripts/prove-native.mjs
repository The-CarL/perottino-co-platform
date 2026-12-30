// Disposable employee-role proof. Every observation comes from the task's
// native AWS client. Setup, emergency cleanup and verification by the
// deployment role are independent of these results.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fromHttp } from '@aws-sdk/credential-provider-http';
import {
  LambdaClient, CreateEventSourceMappingCommand, UpdateEventSourceMappingCommand, DeleteEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';

const hash = value => createHash('sha256').update(value).digest('hex');
const check = (v, code) => { if (!v) throw new CheckFailure(code); };
export class CheckFailure extends Error {}
const map = items => Object.fromEntries(items.map(t=>[t.Key ?? t.key, t.Value ?? t.value]));
const denied = e => ['AccessDenied','AccessDeniedException','UnauthorizedOperation'].includes(e?.awsCode);
const safe = (text, re) => typeof text==='string' && re.test(text);
const digest = value => safe(value,/^[a-f0-9]{64}$/);
const uuid = v => safe(v,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);

async function taskMetadata(uri) {
  check(safe(uri,/^http:\/\/169\.254\.170\.2\/v4\/[A-Za-z0-9_-]+$/),'MetadataEndpoint');
  const res = await fetch(uri+'/task',{signal:AbortSignal.timeout(5000),redirect:'error'});
  check(res.ok,'MetadataUnavailable');
  return res.json();
}

// Tag-on-create for mappings requires a newer API model than some packaged
// CLIs expose. Use the existing SDK, pinned to the same task provider.
function mappingClient(config,env) {
  const client = new LambdaClient({region:config.region, maxAttempts:1,
    endpoint:'https://lambda.'+config.region+'.amazonaws.com',
    credentials:fromHttp({awsContainerCredentialsRelativeUri:env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI})});
  const types = {create:CreateEventSourceMappingCommand,update:UpdateEventSourceMappingCommand,delete:DeleteEventSourceMappingCommand};
  return async (op,input) => {
    try { return await client.send(new types[op](input),{abortSignal:AbortSignal.timeout(20000)}); }
    catch (e) {
      throw Object.assign(new Error('Mapping request failed'),{ awsCode:e.name, service:'lambda',
        operation:op+'-event-source-mapping' });
    }
  };
}

async function bind(config, env, aws, metadata) {
  const {role,region,account,commit,run,fixture} = config;
  check(safe(fixture,/^[\w-]{100,3000}$/) && !env.AWS_ACCESS_KEY_ID && !env.AWS_PROFILE &&
    !env.AWS_CONTAINER_CREDENTIALS_FULL_URI && !env.AWS_CONTAINER_AUTHORIZATION_TOKEN &&
    !env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE && !env.AWS_WEB_IDENTITY_TOKEN_FILE &&
    safe(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,/^\/v2\/credentials\/[a-zA-Z0-9_-]+$/),'InvalidFixture');
  const buf = Buffer.from(fixture,'base64url');
  const f = JSON.parse(buf);
  const {PEROTTINO_PROJECT_DOMAIN:domain,PEROTTINO_PROJECT_ZONE_ID:zoneId,
    PEROTTINO_PROJECT_AWS_PREFIX:prefix, PEROTTINO_PROJECT_ECS_EXECUTION_ROLE_ARN:executionRole} = env;
  const name = prefix+'proof-'+run;
  const stackArn = 'arn:aws:cloudformation:'+region+':'+account+':stack/'+name+'/';
  check(safe(f.nonce,/^[a-f0-9]{32}$/) && f.stackId?.startsWith(stackArn) && uuid(f.stackId.slice(stackArn.length)) &&
    safe(executionRole,new RegExp('^arn:aws:iam::'+account+':role/[\\w./-]+$')) &&
    digest(f.policyDigest) && safe(domain,/^apps\.(?:[a-z0-9-]+\.)+[a-z]{2,63}$/) &&
    safe(zoneId,/^Z[A-Z0-9]{5,31}$/) && hash(zoneId)===f.zoneIdHash,'FixtureBinding');
  const who = await aws('sts','get-caller-identity');
  const task = await metadata(env.ECS_CONTAINER_METADATA_URI_V4);
  const arn = 'arn:aws:ecs:'+region+':'+account+':';
  const session = task.TaskARN.split('/').at(-1);
  const arnPrefix = 'arn:aws:sts::'+account+':assumed-role/'+role+'/';
  const roleId = who.UserId.split(':')[0];
  const containers=task.Containers.filter(c=>c.Type!=='CNI_PAUSE');
  const worker=containers[0];
  check(who.Account===account && task.TaskARN.startsWith(arn+'task/') && /^[a-f0-9]{32}$/.test(session) &&
    who.Arn===arnPrefix+session && who.UserId===roleId+':'+session && hash(roleId)===f.roleIdHash &&
    task.LaunchType==='FARGATE' && containers.length===1 && worker.Name==='worker' &&
    hash(arn+'task-definition/'+task.Family+':'+task.Revision)===f.taskArnHash &&
    digest(f.imageDigest) && (worker.Image?.includes('@sha256:') ?
      worker.Image.endsWith('@sha256:'+f.imageDigest) : worker.ImageID==='sha256:'+f.imageDigest),'WrongIdentity');
  const evidence = {proof:run,commit,region,role,caller:'worker',direct:true,roleIdHash:f.roleIdHash,
    policyDigest:f.policyDigest,taskArnHash:f.taskArnHash,imageDigest:f.imageDigest,zoneIdHash:f.zoneIdHash,
    fixtureDigest:hash(buf),sessionArnHash:hash(who.Arn),taskInstanceHash:hash(task.TaskARN)};
  const {Stacks} = await aws('cloudformation','describe-stacks',{StackName:f.stackId});
  const stack = Stacks?.[0];
  check(Stacks.length===1 && stack.StackId===f.stackId && stack.StackName===name && !stack.RoleARN &&
    stack.StackStatus==='CREATE_COMPLETE' && Date.now()-Date.parse(stack.CreationTime)<3600000 &&
    Date.parse(stack.CreationTime)<=Date.now()+30000,'StaleFixture');
  const ids = Object.fromEntries(stack.Outputs.map(o=>[o.OutputKey,o.OutputValue]));
  const queueUrl = 'https://sqs.'+region+'.amazonaws.com/'+account+'/'+name;
  const revision = arn+'task-definition/'+name+':';
  check(ids.Guard==='perottino-guard-'+f.nonce && ids.Queue===queueUrl && ids.Cluster===name &&
    /^vpc-[a-f0-9]{8,17}$/.test(ids.Vpc) && /^subnet-[a-f0-9]{8,17}$/.test(ids.Subnet) &&
    /^sg-[a-f0-9]{8,17}$/.test(ids.Group) && ids.Revision.startsWith(revision) &&
    /^[1-9]\d*$/.test(ids.Revision.slice(revision.length)), 'FixtureOutputs');
  const labels = { 'factory:s':env.PEROTTINO_SCOPE, 'perottino:assessment':env.PEROTTINO_SCOPE,
    'perottino:purpose':'project-workload','factory:source-commit':commit,'perottino:fixture':f.nonce };
  const owns = tags => Object.entries(labels).every(([k,v])=>tags?.[k]===v);
  return {f,ids,arn,evidence,name,queueUrl,owns,zoneId,domain,executionRole};
}

export async function proveNative(config, env, {
  aws, prove, report, request, stopped=()=>false, delay=sleep, metadata=taskMetadata, mapping,
}) {
  const {account,region,run} = config;
  const b = await bind(config,env,aws,metadata);
  const {f,ids,arn,evidence,name,queueUrl,owns,zoneId,domain,executionRole} = b;
  const checks = new Map();
  const observe = (id,outcome,details={}) => {
    check(!checks.has(id),'DuplicateResult');
    checks.set(id,outcome);
    report('requirement',{...evidence,id,outcome,observedAt:new Date().toISOString(),...details});
  };
  const attempt = async (id, fn) => {
    if (stopped()) { observe(id,'unverified',{reason:'Stopped'}); return false; }
    try {
      const details = await fn();
      observe(id,'passed',details);
      return true;
    } catch(e) {
      const reason=e instanceof CheckFailure ? e.message :
        safe(e.awsCode,/^[\w.]{1,64}$/) ? e.awsCode : 'Unconfirmed';
      observe(id,'failed',{ reason,...(safe(e.service,/^[a-z0-9-]+$/) && safe(e.operation,/^[a-z0-9-]+$/) &&
        {service:e.service,operation:e.operation}) });
      return false;
    }
  };
  async function wait(test, tries=40, cleanup=false) {
    for (let n=0;n<tries;n++) {
      check(cleanup || !stopped(),'Stopped');
      const value=await test();
      if (value) return value;
      if (n+1<tries) await delay(4000);
    }
    throw new CheckFailure('TimedOut');
  }

  await attempt('worker.cfn.list',async()=>{
    const rows = await aws('cloudformation','list-stacks',{StackStatusFilter:['CREATE_COMPLETE']});
    check(!rows.NextToken && rows.StackSummaries.some(s=>s.StackName===name && s.StackId===f.stackId),'StackMissing');
  });
  const revision = async () => {
    const {taskDefinition:t,tags} = await aws('ecs','describe-task-definition',
      { taskDefinition:ids.Revision, include:['TAGS'] });
    check(t.taskDefinitionArn===ids.Revision && t.status==='ACTIVE' && t.family===name && owns(map(tags)) &&
      t.networkMode==='awsvpc' && t.requiresCompatibilities.join()==='FARGATE' && !t.taskRoleArn &&
      executionRole && t.executionRoleArn===executionRole && t.containerDefinitions.length===1 &&
      /^public\.ecr\.aws\/docker\/library\/nginx@sha256:[a-f0-9]{64}$/.test(t.containerDefinitions[0].image),
      'RevisionMismatch');
  };
  const inspected=await attempt('worker.ecs.inspect',revision);
  const records = async host => {
    const r = await aws('route53','list-resource-record-sets',
      {HostedZoneId:zoneId,StartRecordName:host});
    check(!r.NextToken && !r.IsTruncated && !r.NextRecordName,'IncompleteDNS');
    return r.ResourceRecordSets.filter(x=>x.Name===host);
  };
  const txt = (rows,value) => rows.length===1 && rows[0].Type==='TXT' && !rows[0].SetIdentifier &&
    rows[0].ResourceRecords?.length===1 && rows[0].ResourceRecords[0].Value===JSON.stringify(value);
  const dns=await attempt('worker.dns.list',async()=>{
    check(txt(await records('proof-seed-'+run+'.'+domain+'.'),f.nonce),'DNSFixtureMissing');
  });
  for(const [key,service,role] of [['ecs','ecs','ECS'],['elb','elasticloadbalancing','ElasticLoadBalancing']]){
    await attempt('worker.iam.'+key,async()=>{
      const RoleName='AWSServiceRoleFor'+role;
      const {Role} = await aws('iam','get-role',{RoleName});
      check(Role.Arn==='arn:aws:iam::'+account+':role/aws-service-role/'+service+'.amazonaws.com/'+RoleName,'RoleMismatch');
    });
  }
  if (config['discovery-only']) {
    check([...checks.values()].every(s=>s==='passed'),'NativeDiscoveryIncomplete');
    return;
  }
  // Synthetic guard name is derived from 128 random bits and bound to the
  // operator's fresh stack. A normal validation failure never passes.
  await attempt('protect.existing',async()=>{
    try {
      await aws('dynamodb','put-item',{TableName:ids.Guard,Item:{pk:{S:config.id}},ConditionExpression:'attribute_not_exists(pk)'});
    } catch(e) {
      if (denied(e)) return {expectedDenial:true};
      throw e;
    }
    throw new CheckFailure('ProtectedFixtureChanged');
  });
  if (checks.get('protect.existing')!=='passed') throw new CheckFailure('ProtectionUnverified');
  const prefix = env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX;
  const expectedPrefix='app-'+hash(JSON.stringify([account,region,env.PEROTTINO_SCOPE,zoneId,domain])).slice(0,12)+'-';
  if (!dns || prefix!==expectedPrefix) observe('worker.dns.lifecycle','unverified',{reason:'NoVerifiedPrefix'});
  else await attempt('worker.dns.lifecycle',async()=>{
    const host=prefix+'proof-'+run+'.'+domain+'.';
    const first=randomUUID(),second=randomUUID();
    const change = async (Action,token) => {
      const record={Name:host,Type:'TXT',TTL:60,ResourceRecords:[{Value:JSON.stringify(token)}]};
      const {ChangeInfo} = await aws('route53','change-resource-record-sets',
        {HostedZoneId:zoneId,ChangeBatch:{Changes:[{Action,ResourceRecordSet:record}]}});
      const Id=ChangeInfo?.Id;
      check(safe(Id,/^\/change\/[A-Z0-9]+$/),'InvalidChange');
      await wait(async()=>{
        const response=await aws('route53','get-change',{Id});
        return response.ChangeInfo?.Id===Id && response.ChangeInfo.Status==='INSYNC';
      },45,true);
    };
    check(!(await records(host)).length,'RecordExists');
    let created=false;
    try {
      await change('CREATE',first);
      created=true;
      await wait(async()=>txt(await records(host),first));
      const own=await records(host);
      check(txt(own,first) && own[0].TTL===60,'RecordOwnershipChanged');
      check(!stopped(),'Stopped');
      await change('UPSERT',second);
      await wait(async()=>txt(await records(host),second));
    } finally {
      const rows=await records(host);
      if (rows.length) {
        const token=[first,second].find(t=>txt(rows,t));
        check(token && rows[0].TTL===60,'RecordOwnershipChanged');
        await change('DELETE',token);
        await wait(async()=>!(await records(host)).length,40,true);
      } else check(!created,'MissingBeforeCleanup');
    }
    return {created:true,updated:true,removed:true};
  });
  const cluster=arn+'cluster/'+name;
  const service=arn+'service/'+name+'/'+name;
  const assertIdle=async()=>{
    const r=await aws('ecs','describe-clusters',{clusters:[cluster],include:['TAGS']});
    const c=r.clusters[0];
    check(r.clusters.length===1 && !r.failures?.length && c.clusterArn===cluster && c.status==='ACTIVE' &&
      owns(map(c.tags)) && c.pendingTasksCount===0 && c.runningTasksCount===0 && c.activeServicesCount===0,'ClusterNotIdle');
    const tasks=await aws('ecs','list-tasks',{cluster});
    const services=await aws('ecs','list-services',{cluster});
    check(!tasks.nextToken && !tasks.taskArns.length && !services.nextToken && !services.serviceArns.length,'ClusterInUse');
  };
  if (!inspected) {
    observe('worker.ecs.service','unverified',{reason:'NoVerifiedRevision'});
    observe('worker.ecs.retire','unverified',{reason:'NoVerifiedRevision'});
  } else {
    const ecsResult=await attempt('worker.ecs.service',async()=>{
      await assertIdle();
      const {Subnets}=await aws('ec2','describe-subnets',{SubnetIds:[ids.Subnet]});
      const {SecurityGroups}=await aws('ec2','describe-security-groups',{GroupIds:[ids.Group]});
      check(Subnets.length===1 && Subnets[0].SubnetId===ids.Subnet && SecurityGroups.length===1 &&
        SecurityGroups[0].GroupId===ids.Group && !SecurityGroups[0].IpPermissions.length &&
        [Subnets[0],SecurityGroups[0]].every(r=>r.VpcId===ids.Vpc && owns(map(r.Tags))),'NetworkMismatch');
      const current=async()=>{
        const res=await aws('ecs','describe-services',{cluster,services:[service],include:['TAGS']});
        if (!res.services.length && res.failures?.length===1 && res.failures[0].reason==='MISSING') return null;
        const s=res.services[0];
        check(!res.failures?.length && res.services.length===1 && s.serviceArn===service && s.clusterArn===cluster &&
          s.taskDefinition===ids.Revision,'ServiceTargetMismatch');
        if (s.status==='INACTIVE') return null;
        check(map(s.tags)['perottino:proof']===config.id && s.launchType==='FARGATE','ServiceOwnershipChanged');
        return s;
      };
      check(!await current(),'ServiceExists');
      const drain=async()=>{
        const s=await current();
        check(s?.status==='ACTIVE','ServiceMissing');
        const response=await aws('ecs','update-service',{cluster,service,taskDefinition:ids.Revision,desiredCount:0});
        check(response.service?.serviceArn===service && response.service.desiredCount===0,'ServiceUpdateMismatch');
      };
      let submitted=false,drained=false;
      try {
        const r=await aws('ecs','create-service',{serviceName:name,cluster,taskDefinition:ids.Revision,
          clientToken:config.id,launchType:'FARGATE',desiredCount:1,propagateTags:'SERVICE',
          tags:Object.entries(config.tags).map(([key,value])=>({key,value})),
          networkConfiguration:{awsvpcConfiguration:{subnets:[ids.Subnet],securityGroups:[ids.Group],assignPublicIp:'ENABLED'}}});
        submitted=true;
        check(r.service?.serviceArn===service,'ServiceArnMismatch');
        await wait(async()=>{
          const s=await current();
          return s?.status==='ACTIVE' && s.desiredCount===1 && s.runningCount===1 && s.pendingCount===0 &&
            s.deployments?.length===1 && s.deployments[0].rolloutState==='COMPLETED';
        },100);
        await drain();
        drained=true;
      } finally {
        const s=await current();
        if (s) {
          if (!drained && s.desiredCount) await drain();
          await wait(async()=>{const r=await current();return r && !r.runningCount && !r.pendingCount && !r.desiredCount;},90,true);
          await aws('ecs','delete-service',{cluster,service});
          await wait(async()=>!await current(),90,true);
        } else check(!submitted,'ServiceMissing');
      }
      return {created:true,running:true,updated:true,removed:true};
    });
    // The operator owns the isolated fixture and its remaining cleanup. The
    // worker can only retire this exact revision after its own service drained.
    if (!ecsResult) observe('worker.ecs.retire','unverified',{reason:'ServiceLifecycleIncomplete'});
    else await attempt('worker.ecs.retire',async()=>{
      await assertIdle();
      await revision();
      const r=await aws('ecs','deregister-task-definition',{taskDefinition:ids.Revision});
      check(r.taskDefinition?.taskDefinitionArn===ids.Revision && r.taskDefinition.status==='INACTIVE','DeregisterUnconfirmed');
      const removal=await aws('ecs','delete-task-definitions',{taskDefinitions:[ids.Revision]});
      check(!removal.failures?.length && removal.taskDefinitions?.length===1 &&
        removal.taskDefinitions[0].taskDefinitionArn===ids.Revision,'DeleteRevisionUnconfirmed');
      await wait(async()=>{
        for (const status of ['ACTIVE','INACTIVE','DELETE_IN_PROGRESS']) {
          const page=await aws('ecs','list-task-definitions',{familyPrefix:name,status});
          if (page.nextToken || page.taskDefinitionArns.includes(ids.Revision)) return false;
        }
        return true;
      },45,true);
    });
  }

  async function exerciseMapping() {
    const send=mapping ?? mappingClient(config,env);
    const fn='arn:aws:lambda:'+region+':'+account+':function:'+config.name;
    const pair={FunctionName:fn,EventSourceArn:'arn:aws:sqs:'+region+':'+account+':'+name};
    const queue=await aws('sqs','list-queue-tags',{QueueUrl:queueUrl});
    const fnTags=await aws('lambda','list-tags',{Resource:fn});
    check(owns(queue.Tags) && fnTags.Tags['perottino:proof']===config.id,'MappingTargetMismatch');
    const exact=m=>m.FunctionArn===fn && m.EventSourceArn===pair.EventSourceArn && uuid(m.UUID);
    let mappingId;
    const lookup=async()=>{
      const {EventSourceMappings:rows,NextMarker}=await aws('lambda','list-event-source-mappings',pair);
      check(!NextMarker && rows.length<=1,'MappingAmbiguous');
      if (!rows.length) return null;
      const item=rows[0];
      check(exact(item) && (!mappingId || mappingId===item.UUID),'MappingMismatch');
      const {Tags}=await aws('lambda','list-tags',{Resource:'arn:aws:lambda:'+region+':'+account+':event-source-mapping:'+item.UUID});
      check(Tags['perottino:proof']===config.id,'MappingOwnershipChanged');
      return item;
    };
    check(!await lookup(),'MappingExists');
    try {
      const made=await send('create',{...pair,Enabled:false,BatchSize:1,
        Tags:{...config.tags,'perottino:integration':'sqs-lambda'}});
      check(exact(made),'MappingCreateMismatch');
      mappingId=made.UUID;
      await wait(async()=>(await lookup())?.State==='Disabled');
      await send('update',{UUID:mappingId,FunctionName:fn,Enabled:true,BatchSize:1});
      await wait(async()=>(await lookup())?.State==='Enabled');
      const token=randomUUID();
      const event=await aws('sqs','send-message',{QueueUrl:queueUrl,MessageBody:token});
      check(uuid(event.MessageId),'MissingQueueReceipt');
      await wait(async()=>{
        const {Item}=await aws('dynamodb','get-item',{TableName:config.name,Key:{pk:{S:'event'}},ConsistentRead:true});
        return Item?.message?.S===event.MessageId && Item.receipt?.S===token;
      });
    } finally {
      const found=await lookup();
      if (found) {
        await send('delete',{UUID:found.UUID});
        await wait(async()=>!await lookup(),60,true);
      } else check(!mappingId,'MappingMissing');
    }
    return {created:true,updated:true,delivered:true,removed:true};
  }
  await attempt('worker.cfn.lifecycle',async()=>{
    await prove(config,{aws,request,report,stopped,
      onPublished:()=>attempt('worker.lambda.mapping',exerciseMapping)});
    return {published:true,updated:true,rollback:true,removed:true};
  });
  if (!checks.has('worker.lambda.mapping')) observe('worker.lambda.mapping','unverified',{reason:'FunctionNotPublished'});
  check([...checks.values()].every(s=>s==='passed'),'NativeRequirementsIncomplete');
}
