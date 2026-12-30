import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projectDeploymentAccess,projectManagedPolicies} from '../infra/project-permissions.mjs';
import {projectDnsAccess,verifyNativeDns} from '../infra/project-dns.mjs';
import {workerDnsCeiling} from '../infra/worker-boundary.mjs';
import {allows} from './project-lifecycle-iam.mjs';
import {dnsAuthority} from '../infra/project-dns/authority.mjs';
const target={scope:'12345678-1111-2222-3333-0123456789ab-dev',account:'123456789012',
  region:'us-east-1',factoryScopedNames:true,projectDns:{domain:'apps.co.example.org',zoneId:'ZEXAMPLE'}};
const opts={...target,...projectDeploymentAccess(target)};
function employee(config,grant) {
  const project=projectDeploymentAccess(config);
  const identity=[...projectManagedPolicies(config).flatMap(p=>p.document.Statement),
    ...project.workerStatements('arn:aws:iam::'+config.account+':role/factory/'+config.scope+'/runtime')];
  assert.deepEqual(identity.filter(s=>s.Effect!=='Deny'),[{Effect:'Allow',Action:'*',Resource:'*'}]);
  const ceiling=workerDnsCeiling(grant);
  return {identity,ceiling,dns:(action,resource,ctx)=>
    allows(identity,action,resource,ctx)&&allows(ceiling,action,resource,ctx)};
}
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
  const {identity:policies,ceiling}=employee(target,grant);
  for(const s of grant.statements) {
    if(s.Effect==='Deny') assert.ok(policies.some(v=>JSON.stringify(s)===JSON.stringify(v)));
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
  assert.ok(allows(policies,'iam:PassRole',dns.roleArn,{'iam:PassedToService':'cloudformation.amazonaws.com'}));
  assert.ok(!allows(policies,'iam:PassRole',dns.roleArn,{'iam:PassedToService':'lambda.amazonaws.com'}));
  const stack=dns.stackArn.replace('*','preview').replace('*','id');
  const context={...create.Condition.StringEquals,'cloudformation:ResourceTypes':['AWS::Route53::RecordSet']};
  assert.ok(allows(policies,'cloudformation:CreateStack',stack,context));
  for (const patch of [{'aws:RequestTag/factory:s':undefined},{'cloudformation:RoleArn':undefined},
    {'cloudformation:ResourceTypes':undefined},{'cloudformation:ResourceTypes':['AWS::Route53::RecordSet','AWS::IAM::Role']}])
    assert.ok(!allows(policies,'cloudformation:CreateStack',stack,{...context,...patch}));
  assert.deepEqual(ceiling,[{Effect:'Allow',Action:['route53:GetHostedZone','route53:ListResourceRecordSets'],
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
  const {identity:worker,dns}=employee(native,grant);
  const context = { [names]:[name], [types]:['A'], [actions]:['CREATE'] };
  const change = (patch={},resource=zone) => dns('route53:ChangeResourceRecordSets',resource,{...context,...patch});
  const role=projectDnsAccess(opts).env.PEROTTINO_PROJECT_DNS_ROLE_ARN;
  assert.ok(!allows(worker,'iam:PassRole',role,{'iam:PassedToService':'cloudformation.amazonaws.com'}));
  assert.ok(dns('route53:GetChange','arn:aws:route53:::change/C123',{}));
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

const delegated=protectedRecords=>({...target,projectDns:{...target.projectDns,protectedRecords}});
const broad=delegated([game]);
const broadGrant=projectDnsAccess({...opts,projectDns:broad.projectDns});

test('reviewed child zone accepts ordinary native records, rejects every mixed or incomplete batch',()=>{
  const {env,statements}=broadGrant;
  assert.equal(env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS,JSON.stringify([game]));
  assert.equal(env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX,prefix);
  for(const key of ['DNS_CREATE_ONLY','DNS_ROLE_ARN','DNS_STACK_PREFIX']) assert.equal(env['PEROTTINO_PROJECT_'+key],undefined);
  assert.ok(statements.some(s=>s.Sid==='ProtectDNS' && s.Effect==='Deny'));
  assert.ok(!statements.some(s=>s.Effect==='Allow' && [s.Action].flat().includes('iam:PassRole')));
  const {identity:worker,dns}=employee(broad,broadGrant);
  const fn='route53:ChangeResourceRecordSets', app='play.'+domain;
  const ctx={ [names]:[app],[types]:['A'],[actions]:['CREATE'] };
  const change=(patch={},resource=zone)=>dns(fn,resource,{...ctx,...patch});
  assert.ok(change());
  assert.ok(change({[names]:[app,'patch.play.'+domain],[types]:['MX','CNAME','HTTPS','TXT','AAAA'],
    [actions]:['UPSERT','DELETE','CREATE']}));
  assert.ok(dns('route53:GetChange','arn:aws:route53:::change/C123',{}));
  assert.ok(!change({},zone+'OTHER'));
  const role=projectDnsAccess(opts).env.PEROTTINO_PROJECT_DNS_ROLE_ARN;
  assert.ok(!allows(worker,'iam:PassRole',role,{'iam:PassedToService':'cloudformation.amazonaws.com'}));
  for(const key of [names,types,actions]) {
    for(const value of [undefined,[],[''],[...ctx[key],'']]) assert.ok(!change({[key]:value}),key);
  }
  for(const other of [game,domain,'*.co.example.org','*.'+domain,'\\052.'+domain,'\\052.'+app,'_acm.'+domain,
    '_acme-challenge.'+app,'deep._validation.'+domain,'foo..'+domain,'.'+domain,'foo.'+domain+'.com','other.example.org']) {
    assert.ok(!change({[names]:[app,other]}),other);
  }
  for(const type of ['NS','SOA','DS','unknown']) assert.ok(!change({[types]:['A',type]}),type);
  assert.ok(!change({[actions]:['UPSERT','REMOVE']}));
  // A future overlapping allow must not defeat the explicit name protection.
  const overlapping=[...statements,{Effect:'Allow',Action:'route53:*',Resource:'*'}];
  for(const reserved of [domain,game,'_cert.'+domain,'\\052.'+domain])
    assert.ok(!allows(overlapping,fn,zone,{...ctx,[names]:[app,reserved]}));
});

test('broad DNS requires a deliberate normalized list and never mixes with the prefix policy',()=>{
  const config=patch=>projectDnsAccess({...opts,projectDns:{...target.projectDns,...patch}});
  for(const protectedRecords of [undefined,false,null,'',{},[game,game],[game+'.'],[game.toUpperCase()],
    ['game'],[domain],['*.'+domain],['?.'+domain],['other.example.org'],['x..'+domain],
    ['a'.repeat(64)+'.'+domain],[null],new Array(1)]) {
    assert.throws(()=>config({protectedRecords}),/protectedRecords/);
  }
  assert.throws(()=>config({protectedRecords:[],nativeRecords:{}}),/protectedRecords/);
  assert.equal(config({protectedRecords:[]}).env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS,'[]');
  assert.equal(config({protectedRecords:[game,'api.'+game]}).env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS,
    JSON.stringify(['api.'+game,game]));
});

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

test('broad DNS cutover reviews every existing name and preserves reservations across redeploys',async()=>{
  const initial=inventory([game.toUpperCase(),'_acm.'+domain,'\\052.'+domain]);
  await verifyNativeDns(broad,initial,async stacks=>{
    assert.equal(stacks[0].StackStatus,'DELETE_COMPLETE');
    return undefined;
  });
  await verifyNativeDns(delegated([]),inventory(['_acm.'+domain]));
  await assert.rejects(verifyNativeDns(delegated([]),initial),/Unreserved/);
  await assert.rejects(verifyNativeDns(broad,inventory(['new.'+game])),/Unreserved/);
  await assert.rejects(verifyNativeDns(broad,inventory(['other.example.org'])),/outside/);
  await assert.rejects(verifyNativeDns(broad,inventory([],{records:{ResourceRecordSets:[{Name:domain+'.',Type:'NS'}]}})),/apex/);
  await assert.rejects(verifyNativeDns(broad,inventory([],{zone:{Config:{PrivateZone:true}}})),/public application/);
  await assert.rejects(verifyNativeDns(broad,inventory([],{records:{NextRecordType:'A'}})),/Incomplete/);
  await assert.rejects(verifyNativeDns(broad,inventory([],{stacks:{StackSummaries:[
    {StackName:opts.prefix+'dns-old',StackStatus:'CREATE_COMPLETE'}]}})),/DNS stacks/);
  const installed = (overrides={})=>previous({...broadGrant.env,PEROTTINO_PROJECT_DNS_CREATE_ONLY:undefined,...overrides});
  await verifyNativeDns(broad,inventory([game,'new.'+domain]),installed());
  await assert.rejects(verifyNativeDns(delegated([]),inventory(),installed()),/cannot be removed/);
  for(const overrides of [{PEROTTINO_SCOPE:'another'}, {PEROTTINO_PROJECT_ZONE_ID:'ZOTHER'},
    {PEROTTINO_PROJECT_DOMAIN:'apps.other.org'}, {PEROTTINO_PROJECT_DNS_ROLE_ARN:'old'},
    {PEROTTINO_PROJECT_DNS_CREATE_ONLY:'[]'}, {PEROTTINO_PROJECT_DNS_RECORD_PREFIX:'changed'}]) {
    await assert.rejects(verifyNativeDns(broad,inventory([name]),installed(overrides)),/does not match/);
  }
});

test('release staging checks delegated zone identity, complete inventory and previous ownership', async () => {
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
