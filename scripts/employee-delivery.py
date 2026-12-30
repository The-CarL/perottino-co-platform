"""Build the one-shot worker override and bind its AWS observations.

Import from a reviewed operator checkout. No credentials, launches, IAM changes
or cleanup here. The operator owns resource selection, preflight and readback.
"""
import hashlib
import json
import re
from datetime import datetime, timezone


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def timestamp(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


# The guard is an operator-created, empty pk-only sentinel outside work-*.
# A denied write is independent evidence, never a substitute for app delivery.
WORKER = r"""
delete process.env.GH_TOKEN;
import {createHash} from 'node:crypto';
import {target,client,prove} from './scripts/prove-project.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
const {args,roleIdHash,definition,guard,nonce}=JSON.parse(process.argv[1]);
const env=process.env,c=target(args,env),aws=client(c,env);
const report=(stage,data)=>console.log(JSON.stringify({proof:c.run,stage,...data}));
let stop=false;
process.on('SIGTERM',()=>{stop=true});
try {
 const uri=env.ECS_CONTAINER_METADATA_URI_V4;
 if(!/^http:\/\/169\.254\.170\.2\/v4\/[\w-]+$/.test(uri))throw Error();
 const md=await(await fetch(uri+'/task',{redirect:'error',signal:AbortSignal.timeout(6000)})).json();
 const who=await aws('sts','get-caller-identity'),sid=md.TaskARN.split('/').at(-1);
 if(md.LaunchType!=='FARGATE'||md.Family+':'+md.Revision!==definition.split('/').at(-1)||
    who.Arn!=='arn:aws:sts::'+c.account+':assumed-role/'+c.role+'/'+sid||
    hash(who.UserId.split(':')[0])!==roleIdHash||who.UserId.split(':')[1]!==sid)throw Error();
 report('binding',{task:hash(md.TaskARN),session:hash(who.Arn),roleIdHash,stackNonce:hash(c.id)});
 let denied=false;
 try {
   await aws('dynamodb','put-item',{TableName:guard,Item:{pk:{S:nonce}},ConditionExpression:'attribute_not_exists(pk)'});
 } catch(e) {
   if(e.awsCode!=='AccessDeniedException')throw e;
   denied=true;
 }
 report('protection',{guard:hash(guard),denied});
 if(!denied)throw Error();
 await prove(c,{aws,report,stopped:()=>stop});
 report('passed');
} catch(e) {
 report('failed',{reason:e.constructor.name==='ProofError'?e.message:'Binding, denial or response failed'});
 process.exitCode=1;
}
"""


def override(*, run, commit, account, region, role, role_id, definition, repo, branch, author, scope, guard):
    require(re.fullmatch('[a-f0-9]{8}', run) and re.fullmatch('[a-f0-9]{40}', commit), 'Invalid release')
    require(re.fullmatch('[0-9]{12}', account) and re.fullmatch('[a-z]{2}-[a-z]+-[0-9]+', region)
            and re.fullmatch('[a-z0-9-]+', scope), 'Invalid installation')
    prefix = f'factory-{scope}-r-'
    name = guard['name']
    require(re.fullmatch(re.escape(prefix) + 'guard-[a-f0-9]{8}', name)
            and guard['arn'] == f'arn:aws:dynamodb:{region}:{account}:table/{name}'
            and guard['id'] == guard['tableId'] and guard['id']
            and guard['count'] == 0 and run in guard['attempts']
            and guard['scope'] == scope and guard['release'] == commit
            and guard['tags']['perottino:purpose'] == 'platform-delivery-guard'
            and 'perottino:assessment' not in guard['tags']
            and guard['tags']['perottino:fixture'] == guard['nonce']
            and re.fullmatch('[0-9a-f]{32}', guard['nonce']), 'Unverified sentinel')
    require(re.fullmatch(f'arn:aws:ecs:{region}:{account}:task-definition/[a-zA-Z0-9_-]+:[1-9][0-9]*',
                         definition) and role_id, 'Invalid task definition')
    params = dict(run=run, commit=commit, account=account, region=region, role=role,
                  repo=repo, branch=branch, author=author)
    payload = dict(args=[x for k,v in params.items() for x in ('--'+k,v)], definition=definition,
                   roleIdHash=digest(role_id), guard=name, nonce=guard['nonce'])
    command = ['node', '--input-type=module', '-e', WORKER, json.dumps(payload, separators=(',', ':'))]
    result = {'containerOverrides': [{'name': 'worker', 'command': command}]}
    require(len(json.dumps(result)) < 8192, 'Oversized ECS override')
    return result


def capture(*, target, events, guard, stack_nonce_hash, cleanup):
    """Join one complete ECS stream to trusted operator records, failing closed.

    The operator obtains these inputs independently from AWS. Always verify
    the result using the pinned gate in delivery mode. Never use for promotion.
    """
    require(target['exitCode'] == 0 and target['proof'] in guard['attempts'], 'Failed worker or wrong run')
    require(len(events) == 12, 'Incomplete or noisy task stream')
    rows = [json.loads(event['message']) for event in events]
    task = target['taskInstanceHash']
    run = target['proof']
    require(rows[0] == dict(proof=run, stage='binding', task=task, session=target['sessionArnHash'],
                            roleIdHash=target['roleIdHash'], stackNonce=stack_nonce_hash)
            and re.fullmatch('[0-9a-f]{64}', stack_nonce_hash), 'Incorrect worker or stack')
    require(rows[1] == dict(proof=run, stage='protection', guard=digest(guard['name']), denied=True)
            and rows[1]['denied'] is True, 'No verified sentinel denial')
    require(cleanup['guardId'] == guard['id'] and cleanup['guardCount'] == 0
            and cleanup['guardGone'] is True and cleanup['stackNonce'] == stack_nonce_hash
            and cleanup['taskInstanceHash'] == task and cleanup['fixtureDigest'] == target['fixtureDigest']
            and cleanup['active'] == [0, 0, 0] and cleanup['role'] is False
            and cleanup['status'] == 'DELETE_COMPLETE' and cleanup['remainingChecks'] == [],
            'Cleanup is incomplete or for another task')
    mandatory = {'Page', 'PublicUrl', 'AllowPublicUrl', 'AllowViaUrlOnly', 'Receipts', 'ProofLogs'}
    resources = cleanup['resources']
    require(mandatory <= resources.keys() <= mandatory | {'RejectedVersion'}
            and set(resources.values()) == {'DELETE_COMPLETE'}, 'Unverified stack resources')
    result = dict(caller='operator', complete=True, pending=False,
                  fixtureDigest=target['fixtureDigest'], taskInstanceHash=task,
                  inventoryDigest=digest(json.dumps(cleanup, sort_keys=True)), observedAt=cleanup['time'])
    delivery = []
    start, end = [datetime.fromisoformat(target[k].replace('Z', '+00:00')) for k in ('startedAt', 'finishedAt')]
    require(start.tzinfo and end.tzinfo and start < end, 'Invalid task window')
    previous = 0
    for index, (event, row) in enumerate(zip(events, rows)):
        ms = event['timestamp']
        require(type(ms) is int and ms >= previous and row['proof'] == run
                and not {'observedAt','taskInstanceHash'} & row.keys(), 'Untrusted event metadata')
        require(start <= datetime.fromtimestamp(ms / 1000, timezone.utc) <= end, 'Event outside task window')
        previous = ms
        if index >= 2:
            delivery.append(dict(row, observedAt=timestamp(ms), taskInstanceHash=task))
    return dict(target=target, delivery=delivery, cleanup=result)
