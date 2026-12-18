import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { verifyEvidence } from '../scripts/employee-access-gate.mjs';

const python = body => JSON.parse(execFileSync('python3', ['-B','-c',`
import json, runpy, time, copy
d=runpy.run_path("scripts/employee-delivery.py")
digest=d['digest']
account='123456789012'
role='resident'
region='us-east-1'
scope='example-dev'
commit='c'*40
run='aabbccdd'
definition=f'arn:aws:ecs:{region}:{account}:task-definition/worker:12'
guardName='factory-'+scope+'-r-guard-'+run
nonce='e'*32
guard=dict(name=guardName,arn=f'arn:aws:dynamodb:{region}:{account}:table/{guardName}',id='table-id',
    tableId='table-id',count=0,attempts=[run],scope=scope,release=commit,nonce=nonce,
    tags={'perottino:purpose':'platform-delivery-guard','perottino:fixture':nonce})
def rejects(fn, params, key, bad):
    for replacement in bad:
        item=copy.deepcopy(params)
        item[key].update(replacement)
        try:fn(**item)
        except ValueError:continue
        raise AssertionError('accepted '+key+' substitution')
${body}
`], { encoding:'utf8' }));

test('Fargate override starts only the worker proof with a reserved synthetic table', () => {
  const overrides=python(`
args=dict(run=run,commit=commit,account=account,region=region,role=role,role_id='role-id',definition=definition,
    repo='example/repo',branch='main',author='Test',scope=scope,guard=guard)
rejects(d['override'],args,'guard',[{'name':'existing'},{'id':'new'},{'count':1},{'attempts':[]},
    {'release':'a'*40},{'tags':{**guard['tags'],'perottino:assessment':scope}},{'nonce':'9'*32}])
print(json.dumps(d['override'](**args)))
`);
  assert.deepEqual(Object.keys(overrides),['containerOverrides']);
  const [item]=overrides.containerOverrides;
  assert.equal(overrides.containerOverrides.length,1);
  assert.deepEqual(Object.keys(item).sort(),['command','name']);
  assert.equal(item.name,'worker');
  assert.deepEqual(item.command.slice(0,3),['node','--input-type=module','-e']);
  assert.ok(JSON.stringify(overrides).length<8192);
  execFileSync(process.execPath,['--input-type=module','--check'],{input:item.command[3]});
  const input=JSON.parse(item.command[4]);
  assert.equal(input.guard,'factory-example-dev-r-guard-aabbccdd');
  assert.ok(!input.args.includes('--native-proof'));
});

test('independent task, denial, rollback and removal observations yield only partial evidence', () => {
  const bundle=python(`
task=digest('task')
stamp=int(time.time()*1000)-30000
iso=d['timestamp']
fixture=digest('fixture')
target=dict(account=account,region=region,role=role,proof=run,release=commit,workerSource=commit,
    startedAt=iso(stamp),finishedAt=iso(stamp+16000),taskInstanceHash=task,exitCode=0,
    sessionArnHash=digest('session'),roleIdHash=digest('role'),imageDigest=digest('image'),
    policyDigest=digest('policy'),taskArnHash=digest(definition),zoneIdHash=digest('zone'),fixtureDigest=fixture)
rows=[]
def emit(stage,**data):
    rows.append(dict(timestamp=stamp+len(rows)*1000,message=json.dumps(dict(proof=run,stage=stage,**data))))
emit('binding',task=task,session=target['sessionArnHash'],roleIdHash=target['roleIdHash'],stackNonce=digest(nonce))
emit('protection',guard=digest(guardName),denied=True)
emit('identity',role=role,region=region,commit=commit,matched=True)
for release,status in [('first','CREATE_COMPLETE'),('second','UPDATE_COMPLETE'),('rejected','UPDATE_ROLLBACK_COMPLETE')]:
    emit('stack',release=release,state=status)
    if release=='first':emit('tagged',resources=['function','table','log-group'],reserved=False)
    emit('verified',release='first' if release=='first' else 'second',https=200,stored=True,logged=True)
emit('removed',stack=True,resources=True)
emit('passed')
cleanup=dict(guardId=guard['id'],guardCount=0,guardGone=True,taskInstanceHash=task,fixtureDigest=fixture,
    stackNonce=digest(nonce),active=[0,0,0],role=False,status='DELETE_COMPLETE',remainingChecks=[],
    time=iso(stamp+20000),resources={k:'DELETE_COMPLETE' for k in ['Page','PublicUrl','AllowPublicUrl',
        'AllowViaUrlOnly','Receipts','ProofLogs']})
args=dict(target=target,events=rows,guard=guard,stack_nonce_hash=digest(nonce),cleanup=cleanup)
rejects(d['capture'],args,'cleanup',[{'guardId':'other'},{'guardCount':1},{'guardGone':False},
    {'remainingChecks':['denied']},{'role':True},{'resources':{}},{'active':[1,0,0]},{'stackNonce':'other'}])
rejects(d['capture'],args,'target',[{'taskInstanceHash':digest('other')},{'exitCode':1},{'proof':'ffff0000'}])
early=copy.deepcopy(rows)
early[0]['timestamp']=stamp-10000
early[1]['timestamp']=stamp-9000
try:d['capture'](**{**args,'events':early})
except ValueError:pass
else:raise AssertionError('accepted stale task binding and denial')
for i,patch in [(0,{'session':digest('other')}),(1,{'denied':False}),(2,{'observedAt':iso(stamp)})]:
    bad=copy.deepcopy(rows)
    bad[i]['message']=json.dumps({**json.loads(bad[i]['message']),**patch})
    try:d['capture'](**{**args,'events':bad})
    except ValueError:continue
    raise AssertionError('accepted log substitution')
print(json.dumps(d['capture'](**args)))
`);
  assert.equal(verifyEvidence(bundle,'delivery').promoted,false);
  assert.throws(()=>verifyEvidence(bundle,'promote'));
});
