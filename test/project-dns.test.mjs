import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projectDeploymentAccess,projectManagedPolicies} from '../infra/project-permissions.mjs';
import {projectDnsAccess,verifyNativeDns} from '../infra/project-dns.mjs';
import {allows} from './project-lifecycle-iam.mjs';
import {dnsAuthority} from '../infra/project-dns/authority.mjs';
const target={scope:'12345678-1111-2222-3333-0123456789ab-dev',account:'123456789012',
  region:'us-east-1',factoryScopedNames:true,projectDns:{domain:'apps.co.example.org',zoneId:'ZEXAMPLE'}};
const opts={...target,...projectDeploymentAccess(target)};
test('a project can pass the dedicated DNS role only for tagged record stacks',()=>{
  const grant=projectDnsAccess(opts);
  const dns=dnsAuthority({...target,domain:target.projectDns.domain},target.projectDns.zoneId);
  assert.equal(grant.env.PEROTTINO_PROJECT_DNS_ROLE_ARN,dns.roleArn);
  assert.equal(grant.env.PEROTTINO_PROJECT_ZONE_ID,'ZEXAMPLE');
  assert.equal(grant.env.PEROTTINO_PROJECT_DOMAIN,'apps.co.example.org');
  assert.equal(grant.env.PEROTTINO_PROJECT_DNS_STACK_PREFIX,opts.prefix+'dns-');
  const pass=grant.statements.find(s=>s.Action==='iam:PassRole');
  assert.equal(pass.Resource,dns.roleArn);
  assert.equal(pass.Condition.StringEquals['iam:PassedToService'],'cloudformation.amazonaws.com');
  const policies=projectManagedPolicies(target).flatMap(p=>p.document.Statement);
  for(const s of grant.statements) {
    assert.ok(policies.some(v=>JSON.stringify(s)===JSON.stringify(v)));
    if(s!==pass&&!s.Action.includes('route53:GetHostedZone')) assert.equal(s.Resource,dns.stackArn);
  }
  const create=grant.statements.find(s=>s.Effect==='Allow'&&s.Action.includes('cloudformation:CreateStack'));
  assert.equal(create.Condition.StringEquals['cloudformation:RoleArn'],dns.roleArn);
  assert.equal(create.Condition.StringEquals['aws:RequestTag/factory:s'],target.scope);
  assert.equal(create.Condition['ForAllValues:StringEquals']['cloudformation:ResourceTypes'],'AWS::Route53::RecordSet');
  assert.equal(create.Condition.Null['cloudformation:ResourceTypes'],'false');
  assert.ok(grant.statements.some(s=>s.Effect==='Deny'&&s.Action.includes('cloudformation:UpdateStack')&&
    s.Condition.StringNotEquals['cloudformation:RoleArn']===dns.roleArn));
  assert.ok(grant.statements.some(s=>s.Effect==='Deny'&&s.Action.includes('cloudformation:ExecuteChangeSet')));
  const reads=policies.filter(s=>s.Effect==='Allow'&&[s.Action].flat().some(a=>a.startsWith('route53:')));
  assert.deepEqual(reads,[{Effect:'Allow',Action:['route53:GetHostedZone','route53:ListResourceRecordSets'],
    Resource:'arn:aws:route53:::hostedzone/ZEXAMPLE'}]);
});
test('DNS exposure stays off without an operator installation and rejects malformed targets',()=>{
  assert.deepEqual(projectDnsAccess({...opts,projectDns:undefined}),{env:{},statements:[]});
  for(const bad of [{domain:'example.org'},{zoneId:'Z*'},{roleArn:'unverified'}]){
    assert.throws(()=>projectDnsAccess({...opts,projectDns:{...opts.projectDns,...bad}}));
  }
});
test('the optional application certificate belongs to the target account in us-east-1',()=>{
  const arn='arn:aws:acm:us-east-1:'+target.account+':certificate/12345678-1234-1234-1234-123456789abc';
  const config=certificateArn=>({...opts,projectDns:{...opts.projectDns,certificateArn}});
  const before=projectDnsAccess(opts),after=projectDnsAccess(config(arn));
  assert.deepEqual(after.env,{...before.env,PEROTTINO_PROJECT_CERTIFICATE_ARN:arn});
  assert.deepEqual(after.statements,before.statements);
  for (const bad of [null,'',[arn],arn.replace(target.account,'999999999999'),arn.replace('us-east-1','us-west-2'),
    arn.replace('acm','iam'),arn.slice(0,-1),arn+'*',arn+'\n']) {
    assert.throws(()=>projectDnsAccess(config(bad)),/certificate ARN/);
  }
  assert.throws(()=>projectDnsAccess({...opts,projectDns:{certificateArn:arn}}),/delegated hosted zone/);
});

const native = {...target, projectDns:{...target.projectDns, nativeRecords:{createOnly:['game']}}};
const {domain, zoneId} = native.projectDns;
const grant = projectDnsAccess({...native,...projectDeploymentAccess(native)});
const prefix = grant.env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX;
const zone = 'arn:aws:route53:::hostedzone/' + zoneId;
const name = prefix + 'first.' + domain, game = 'game.' + domain;
const names = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
const types = 'route53:ChangeResourceRecordSetsRecordTypes';
const actions = 'route53:ChangeResourceRecordSetsActions';

test('direct changes are confined to reserved names and every operation in the batch', () => {
  assert.match(prefix,/^app-[a-f0-9]{12}-$/);
  assert.equal(grant.env.PEROTTINO_PROJECT_DNS_ROLE_ARN,undefined);
  assert.equal(grant.env.PEROTTINO_PROJECT_DNS_STACK_PREFIX,undefined);
  assert.equal(grant.env.PEROTTINO_PROJECT_DNS_CREATE_ONLY,'["game"]');
  const worker = projectManagedPolicies(native).flatMap(p=>p.document.Statement);
  const context = { [names]:[name], [types]:['A'], [actions]:['CREATE'] };
  const change = (patch={},resource=zone) => allows(worker,'route53:ChangeResourceRecordSets',resource,{...context,...patch});
  const role=projectDnsAccess(opts).env.PEROTTINO_PROJECT_DNS_ROLE_ARN;
  assert.ok(!allows(worker,'iam:PassRole',role,{'iam:PassedToService':'cloudformation.amazonaws.com'}));
  assert.ok(allows(worker,'route53:GetChange','arn:aws:route53:::change/C123',{}));
  assert.ok(change());
  assert.ok(change({[names]:[name,prefix+'second.'+domain],[types]:['AAAA','TXT','CNAME','CAA'],
    [actions]:['CREATE','UPSERT','DELETE']}));
  for (const other of ['foreign.'+domain,game,domain,'_validation.'+domain,prefix+'test.nested.'+domain,
    prefix+'test\\052.'+domain,'*.'+domain,prefix+'.'+domain]) {
    assert.ok(!change({[names]:[name,other]}),other);
  }
  for (const key of [names,types,actions]) {
    assert.ok(!change({[key]:undefined}));
    assert.ok(!change({[key]:[]}));
  }
  for (const type of ['NS','SOA','MX','DS']) assert.ok(!change({[types]:['A',type]}));
  assert.ok(!change({[actions]:['CREATE','invalid']}));
  assert.ok(!change({},'arn:aws:route53:::hostedzone/ZPARENT'));
  const alias = { [names]:[game], [types]:['CNAME'] };
  assert.ok(change(alias));
  for (const action of ['DELETE','UPSERT']) assert.ok(!change({...alias,[actions]:['CREATE',action]}));
  assert.ok(!change({...alias,[names]:[game,'other.'+domain]}));
  assert.ok(!change({...alias,[types]:['CNAME','A']}));
});

test('operators cannot accidentally configure blank, wildcard, duplicate, nested or mutable aliases', () => {
  for (const nativeRecords of [false,null,[],{prefix:'*'},{createOnly:'game'}, ...[
    [''],[null],['foo.bar'],['_validation'],['*'],['\\052'],['game','game'],[prefix+'first'],
  ].map(createOnly=>({createOnly}))]) {
    assert.throws(()=>projectDnsAccess({...opts,projectDns:{...opts.projectDns,nativeRecords}}),/Native application DNS/);
  }
  const next = {...native,scope:native.scope.replace('-dev','-prd')};
  assert.notEqual(projectDnsAccess({...next,...projectDeploymentAccess(next)}).env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX,prefix);
});

test('release staging checks delegated zone identity, complete inventory and previous ownership', async () => {
  const inventory = (extra=[],settings={}) => async (service,op,arg,id) => {
    if (service==='cloudformation') {
      assert.equal(op,'list-stacks');
      return {StackSummaries:[{StackName:opts.prefix+'dns-game',StackStatus:'DELETE_COMPLETE'}], ...settings.stacks};
    }
    assert.equal(service,'route53');
    assert.equal(id,zoneId);
    if (op==='get-hosted-zone') {
      assert.equal(arg,'--id');
      return {HostedZone:{Name:domain+'.', Id:'/hostedzone/'+id, Config:{PrivateZone:false},...settings.zone}};
    }
    assert.equal(op,'list-resource-record-sets');
    assert.equal(arg,'--hosted-zone-id');
    return {ResourceRecordSets:[{Name:domain+'.',Type:'NS'},{Name:domain+'.',Type:'SOA'},
      ...extra.map(n=>({Name:n+'.',Type:'CNAME'}))], ...settings.records};
  };
  const previous = (overrides={}) => ({Resources:{WorkerTask:{Type:'AWS::ECS::TaskDefinition',
    Properties:{ContainerDefinitions:[{Environment:Object.entries({
      PEROTTINO_SCOPE:target.scope,...grant.env,...overrides,
    }).map(([Name,Value])=>({Name,Value}))}]}}}});
  await verifyNativeDns(target,()=>assert.fail('DNS discovery was not enabled'));
  await verifyNativeDns(native,inventory(['other.'+domain,'_acm.'+domain]),()=>assert.fail('no lookup for vacant labels'));
  for (const stacks of [{NextToken:'more'}, {StackSummaries:[{StackName:opts.prefix+'dns-game',StackStatus:'CREATE_COMPLETE'}]}]) {
    await assert.rejects(verifyNativeDns(native,inventory([],{stacks})),/DNS stacks/);
  }
  for (const zone of [{Id:'ZPARENT'},{Name:'other.'},{Config:{PrivateZone:true}}]) {
    await assert.rejects(verifyNativeDns(native,inventory([],{zone})),/application DNS zone/);
  }
  for (const records of [{IsTruncated:true},{NextToken:'more'},{NextRecordName:'more'},{ResourceRecordSets:[]}]) {
    await assert.rejects(verifyNativeDns(native,inventory([],{records})),/Incomplete application DNS/);
  }
  for (const occupied of [name,game,'child.'+name,'child.'+game,game.toUpperCase()]) {
    await assert.rejects(verifyNativeDns(native,inventory([occupied])),/already in use/);
    await verifyNativeDns(native,inventory([occupied]),async()=>previous());
  }
  for (const overrides of [{PEROTTINO_SCOPE:'other'}, {PEROTTINO_PROJECT_ZONE_ID:'ZPARENT'},
    {PEROTTINO_PROJECT_DOMAIN:'other.org'}, {PEROTTINO_PROJECT_DNS_RECORD_PREFIX:'other-'},
    {PEROTTINO_PROJECT_DNS_CREATE_ONLY:'[]'}]) {
    await assert.rejects(verifyNativeDns(native,inventory([name,game]),previous(overrides)),/already in use/);
  }
});
