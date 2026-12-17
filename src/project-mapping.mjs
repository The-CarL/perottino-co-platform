import { createHash } from 'node:crypto';
import { LambdaClient, ListTagsCommand, GetFunctionConfigurationCommand, ListEventSourceMappingsCommand,
  CreateEventSourceMappingCommand, UpdateEventSourceMappingCommand, DeleteEventSourceMappingCommand } from '@aws-sdk/client-lambda';
import { SQSClient, ListQueueTagsCommand } from '@aws-sdk/client-sqs';
import { roleNamespace, rolePolicies, roleServices } from './project-roles.mjs';
import { fault, shaFormat } from './project-source.mjs';
import { mappingDiagnostics } from './mapping-diagnostics.mjs';
import { awsDenialDetails } from './aws-denials.mjs';

const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fail = (code, status = 409, extra) => { throw Object.assign(fault(status, mappingDiagnostics[code]), {code}, extra); };
const operations = {
  inspect: [],
  create: ['batchSize','enabled','commit','branch','author'],
  update: ['mappingId','batchSize','enabled'],
  delete: ['mappingId'],
};

// IAM can't constrain EventSourceArn. Build the entire provider request from
// two local names and verify both endpoints before any subscription starts.
// No caller-defined destinations, credentials, policies or Lambda SDK options.
export function createProjectMapping(env = process.env, { lambda, sqs, now = Date.now } = {}) {
  const { AWS_REGION: region, PEROTTINO_SCOPE: scope, PEROTTINO_PROJECT_AWS_PREFIX: prefix,
    PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN: boundaryArn, PEROTTINO_PROJECT_ROLE_POLICY_ARN: policyArn,
    PEROTTINO_PROJECT_RUNTIME_ROLE_ARN: runtime } = env;
  const account = /^arn:aws:iam::(\d{12}):policy\//.exec(boundaryArn)?.[1];
  const tags = JSON.parse(env.PEROTTINO_PROJECT_AWS_TAGS);
  const { base, suffixLength } = roleNamespace({ account, region, scope, prefix, tags });
  rolePolicies({ account, scope, boundaryArn, policyArn });
  if (!valid(runtime,new RegExp('^arn:aws:iam::'+account+':role/factory/'+scope+'/[\\w+=,.@-]+$')))
    throw new Error('Invalid application runtime role.');
  const role = new RegExp('^' + base + roleServices.lambda.code + '[0-9a-f]{' + suffixLength + '}$');
  const owned = labels => ['factory:s','perottino:assessment','perottino:purpose'].every(key=>labels?.[key]===tags[key]);
  const arn = 'arn:aws:lambda:' + region + ':' + account + ':';
  const config = { region, maxAttempts:1 };
  lambda ??= new LambdaClient(config);
  sqs ??= new SQSClient(config);
  return async input => {
    const { operation, queue, functionName, mappingId, batchSize, enabled, commit, branch, author, agentId, requestId } = input ?? {};
    const create = operation==='create', update = operation==='update';
    if (!valid(operation,/^[a-z]+$/) || !Object.hasOwn(operations,operation) ||
        Object.keys(input).some(k=>!['operation','queue','functionName','agentId','requestId',...operations[operation]].includes(k)) ||
        !valid(queue,/^[a-zA-Z0-9_-]+(?:\.fifo)?$/) || queue.length>80 || !queue.startsWith(prefix) || queue.replace(/\.fifo$/,'')===prefix ||
        !valid(functionName,/^[a-zA-Z0-9_-]{1,64}$/) || !functionName.startsWith(prefix) || functionName===prefix ||
        !valid(agentId,/^[\w-]{1,120}$/) || !valid(requestId,/^[\w.:-]{1,160}$/) ||
        ((update || operation==='delete') && !valid(mappingId,uuid)) ||
        ((create || update) && (typeof enabled!=='boolean' || !Number.isInteger(batchSize) || batchSize<1 ||
          batchSize>(queue.endsWith('.fifo')?10:10000))) ||
        (create && (!valid(commit,shaFormat) || !valid(branch,/^[\w./-]{1,256}$/) ||
          !valid(author,/^[\p{L}\p{N} ._-]{1,256}$/u) || author.trim()!==author))) fail('MAPPING_INPUT',400);

    const FunctionName = arn+'function:'+functionName;
    const EventSourceArn = 'arn:aws:sqs:'+region+':'+account+':'+queue;
    const QueueUrl = 'https://sqs.'+region+'.amazonaws.com/'+account+'/'+queue;
    const pair = { FunctionName, EventSourceArn };
    const receipt = createHash('sha256').update(JSON.stringify([agentId,requestId,FunctionName,EventSourceArn,
      commit,branch,author,batchSize,enabled])).digest('hex');
    async function send(command, write=false) {
      const isSqs = command instanceof ListQueueTagsCommand;
      try { return await (isSqs ? sqs : lambda).send(command,{ abortSignal: AbortSignal.timeout(4500) }); }
      catch(error) {
        if (['AccessDenied','AccessDeniedException','UnauthorizedOperation'].includes(error?.name)) {
          const action = (isSqs ? 'sqs:' : 'lambda:')+command.constructor.name.replace(/Command$/,'');
          const resourceId = 'aws-'+createHash('sha256').update(JSON.stringify(pair)).digest('hex').slice(0,16);
          fail('MAPPING_DENIED',403,{awsDenial:{ action,resourceId,...awsDenialDetails(error) }});
        }
        if (!write) fail('MAPPING_READ');
        if (['InvalidParameterValueException','ResourceConflictException','ResourceNotFoundException'].includes(error?.name))
          fail('MAPPING_REJECTED');
        fail('MAPPING_UNKNOWN');
      }
    }
    const exact = item => item?.FunctionArn===FunctionName && item.EventSourceArn===EventSourceArn && valid(item.UUID,uuid);
    const summary = item => ({ mappingId:item.UUID, state:item.State, batchSize:item.BatchSize });
    // The query is always filtered server-side, even on recovery after a lost
    // create response. Reject ambiguity instead of picking a mapping by order.
    const { EventSourceMappings: matches, NextMarker } = await send(new ListEventSourceMappingsCommand({...pair, MaxItems:2}));
    if (!Array.isArray(matches) || NextMarker || matches.length>1) fail('MAPPING_CONFLICT');
    const current = matches[0];
    if (current) {
      if (!exact(current) || (mappingId && current.UUID!==mappingId)) fail('MAPPING_CONFLICT');
      const { Tags } = await send(new ListTagsCommand({Resource:arn+'event-source-mapping:'+current.UUID}));
      if (!owned(Tags) || Tags['perottino:integration']!=='sqs-lambda') fail('MAPPING_CONFLICT');
      if (create && Tags['perottino:creation-receipt']!==receipt) fail('MAPPING_CONFLICT');
      if (create || operation==='inspect' || (operation==='delete' && current.State==='Deleting')) return summary(current);
    } else if (!create) {
      if (update) fail('MAPPING_CONFLICT');
      return {state:'absent'};
    }
    let command;
    if (create || update) {
      const [fn,labels,queueTags] = await Promise.all([
        send(new GetFunctionConfigurationCommand({FunctionName})),
        send(new ListTagsCommand({Resource:FunctionName})),
        send(new ListQueueTagsCommand({QueueUrl})),
      ]);
      if (fn.FunctionArn!==FunctionName || fn.State!=='Active' || !(fn.Role===runtime || valid(fn.Role,role)) ||
          !owned(labels.Tags) || !owned(queueTags.Tags)) fail('MAPPING_ENDPOINT');
      const settings = {Enabled:enabled, BatchSize:batchSize,
        ...(!queue.endsWith('.fifo') && {MaximumBatchingWindowInSeconds:batchSize>10?1:0})};
      if (create) {
        const Tags = {...tags,Name:functionName+'-queue','perottino:integration':'sqs-lambda','perottino:creation-receipt':receipt,
          'factory:created-by':agentId,'factory:created-at':new Date(now()).toISOString(),'factory:expires-at':'none',
          'factory:creation-run-id':requestId,'factory:last-run-id':requestId,'factory:source-commit':commit,
          'factory:last-source-commit':commit,'factory:source-branch':branch,'factory:last-source-branch':branch,
          'factory:source-author':author,'factory:last-source-author':author};
        command = new CreateEventSourceMappingCommand({...pair,...settings,Tags});
      } else {
        command = new UpdateEventSourceMappingCommand({UUID:mappingId,FunctionName,...settings});
      }
    } else {
      // Never retarget. An owned mapping can be retired even if one of its
      // inputs has already been removed.
      command = new DeleteEventSourceMappingCommand({UUID:mappingId});
    }
    const result = await send(command,true);
    if (!exact(result) || (mappingId && result.UUID!==mappingId)) fail('MAPPING_UNKNOWN');
    return summary(result);
  };
}
