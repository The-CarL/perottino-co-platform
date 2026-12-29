import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { synthHosted } from '../infra/hosted.mjs';
import { stageHostedTemplate } from '../scripts/stage-hosted-template.mjs';

const readExample=async file=>JSON.parse(await readFile(new URL('../infra/'+file,import.meta.url),'utf8'));
async function assembly(t, options = {}, environment) {
  const dir=await mkdtemp(join(tmpdir(),'perottino-release-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=await readExample('example-hosted.json'),p=await readExample('example-provenance.json');
  if(options.factoryScopedNames)p.tags['factory:environment']=environment ?? 'dev';
  const scope=p.tags['factory:project-id']+'-'+p.tags['factory:environment'];
  const prefix=options.resourceNamePrefix ?? 'perottino-co-'+p.tags['factory:environment'];
  const workerPermissionsBoundaryArn='arn:aws:iam::'+c.account+':policy/factory-boundaries/'+scope+'/'+
    prefix+'-employee-boundary-0123456789abcdef';
  const stack=synthHosted({...c,workerPermissionsBoundaryArn,...options},p,dir);
  const content=JSON.stringify(stack.template)+'\n';
  await writeFile(stack.templateFullPath,content);
  const tags=p.tags;
  return {...options,assembly:dir,account:c.account,region:c.region,scope,
    source:tags['factory:last-source-commit'],content,registry:c.lambdaImage.split('@')[0]};
}
function provider(o,certificateOverrides={}) {
  const calls=[], policies=new Map();
  const iamError=code=>Object.assign(new Error(code),{code});
  const prefix=o.resourceNamePrefix ?? 'perottino-co-'+o.scope.slice(37);
  const bootstrap=o.existingDeployment ? 'factory-'+o.scope+'-r-runtime' :
    (o.factoryScopedNames?'factory-'+o.scope+'-r':prefix)+'-release-bootstrap';
  const parameters={ResourceNamePrefix:prefix,ProjectScope:o.scope,
    FactoryScopedNames:o.factoryScopedNames?(o.scope.length>40?'compact':'true'):'false'};
  const bucket='synthetic-release-bucket';
  let stored, publicBlock=true, account=o.account, damaged=false;
  async function request(service,op,...args) {
    calls.push(op);
    const arg=x=>args[args.indexOf(x)+1];
    if(service==='acm'){
      assert.equal(arg('--region'),'us-east-1');
      assert.equal(op,'describe-certificate');
      const wildcard='*.'+o.projectDns.domain;
      return {Certificate:{CertificateArn:arg('--certificate-arn'),Status:'ISSUED',Type:'AMAZON_ISSUED',
        DomainName:wildcard,SubjectAlternativeNames:[wildcard],Options:{Export:'DISABLED'},
        DomainValidationOptions:[{DomainName:wildcard,ValidationMethod:'DNS',ValidationStatus:'SUCCESS'}],
        ...certificateOverrides}};
    }
    assert.equal(arg('--region'),o.region);
    if(service==='sts')return {Account:account,Arn:'arn:aws:sts::'+account+':assumed-role/operator/fixture'};
    if(service==='cloudfront' && op==='list-distributions')return {DistributionList:{Quantity:0,IsTruncated:false}};
    if(service==='iam'){
      if(op==='create-policy'){
        const PolicyName=arg('--policy-name'), Path=arg('--path');
        const Arn='arn:aws:iam::'+account+':policy'+Path+PolicyName;
        if(policies.has(Arn))throw iamError('EntityAlreadyExists');
        policies.set(Arn,{
          Policy:{Arn,PolicyName,Path,DefaultVersionId:'v1'},
          Tags:JSON.parse(arg('--tags')),
          PolicyVersion:{VersionId:'v1',IsDefaultVersion:true,Document:JSON.parse(arg('--policy-document'))},
        });
        return {Policy:policies.get(Arn).Policy};
      }
      const entry=policies.get(arg('--policy-arn'));
      if(!entry)throw iamError('NoSuchEntity');
      if(op==='get-policy')return {Policy:entry.Policy};
      if(op==='list-policy-tags')return {Tags:entry.Tags};
      assert.equal(op,'get-policy-version');
      assert.equal(arg('--version-id'),entry.Policy.DefaultVersionId);
      return {PolicyVersion:entry.PolicyVersion};
    }
    if(service==='cloudformation'){
      assert.equal(arg('--stack-name'),bootstrap);
      return {Stacks:[{StackName:bootstrap,StackId:'arn:aws:cloudformation:'+o.region+':'+o.account+':stack/'+bootstrap+'/fixture',StackStatus:'CREATE_COMPLETE',
        Parameters:Object.entries(parameters).map(([ParameterKey,ParameterValue])=>({ParameterKey,ParameterValue})),
        Tags:[{Key:'factory:s',Value:o.scope}],Outputs:[{OutputKey:'ReleaseTemplateBucketName',OutputValue:bucket},{OutputKey:'ImageRepositoryUri',OutputValue:o.registry}]}]};
    }
    assert.equal(service,'s3api');assert.equal(arg('--expected-bucket-owner'),o.account);assert.equal(arg('--bucket'),bucket);
    if(op==='get-bucket-tagging')return {TagSet:[{Key:'factory:s',Value:o.scope},{Key:'perottino:purpose',Value:'release-templates'}]};
    if(op==='get-bucket-location')return {LocationConstraint:o.region==='us-east-1'?null:o.region};
    if(op==='get-bucket-versioning')return {Status:'Enabled'};
    if(op==='get-public-access-block')return {PublicAccessBlockConfiguration:{BlockPublicAcls:true,IgnorePublicAcls:true,BlockPublicPolicy:publicBlock,RestrictPublicBuckets:true}};
    if(op==='put-object') {
      assert.equal(arg('--if-none-match'),'*');assert.equal(arg('--server-side-encryption'),'AES256');
      if(stored)throw Object.assign(new Error('exists'),{code:'PreconditionFailed'});
      const contents=await readFile(arg('--body'));
      assert.equal(contents.toString('utf8'),o.content);
      assert.equal(arg('--checksum-sha256'),createHash('sha256').update(contents).digest('base64'));
      stored={VersionId:'v+2/=',ChecksumSHA256:arg('--checksum-sha256'),ContentLength:contents.length,ServerSideEncryption:'AES256'};
      return stored;
    }
    assert.equal(op,'head-object');assert.equal(arg('--checksum-mode'),'ENABLED');
    return damaged?{...stored,ChecksumSHA256:'wrong'}:stored;
  }
  return {request,calls,policies,parameters,allowPublic:()=>{publicBlock=false;},wrongAccount:()=>{account='999999999999';},damageChecksum:()=>{damaged=true;}};
}
test('oversized CloudFormation template is pinned to verified bytes, target account and a reusable private S3 version',async t=>{
  const o=await assembly(t),s=provider(o);
  assert.ok(Buffer.byteLength(o.content)>51200);
  const receipt=await stageHostedTemplate(o,s.request);
  assert.ok(receipt.bytes>51200);
  assert.equal(receipt.sha256,createHash('sha256').update(o.content).digest('hex'));
  assert.equal(receipt.key,'releases/'+o.source+'/'+receipt.sha256+'/Hosted.template.json');
  assert.equal(new URL(receipt.templateUrl).searchParams.get('versionId'),'v+2/=');
  assert.equal(new URL(receipt.templateUrl).hostname,'s3.'+o.region+'.amazonaws.com');
  assert.deepEqual(await stageHostedTemplate(o,s.request),receipt);
  s.damageChecksum();await assert.rejects(stageHostedTemplate(o,s.request),/verify the expected immutable/);
});
test('mismatched scope or provider account and public-access settings stop before upload',async t=>{
  const o=await assembly(t);
  const wrong=provider(o);
  await assert.rejects(stageHostedTemplate({...o,source:'f'.repeat(40)},wrong.request),/provenance/);assert.deepEqual(wrong.calls,[]);
  wrong.wrongAccount();await assert.rejects(stageHostedTemplate(o,wrong.request),/caller account/);
  const pub=provider(o);pub.allowPublic();await assert.rejects(stageHostedTemplate(o,pub.request),/public-access/);
  assert.ok(!pub.calls.includes('put-object') && !pub.calls.includes('create-policy'));
});

test('release staging checks both an explicitly named installation and an existing factory stack',async t=>{
  const configured=await assembly(t,{resourceNamePrefix:'acme-west'});
  assert.equal((await stageHostedTemplate(configured,provider(configured).request)).stack,'acme-west-company-runtime');
  const legacy=await assembly(t,{existingDeployment:true});
  const receipt=await stageHostedTemplate(legacy,provider(legacy).request);
  assert.equal(receipt.stack,'factory-'+legacy.scope+'-r-events');
  assert.equal(receipt.bootstrapStack,'factory-'+legacy.scope+'-r-runtime');
});

test('release stages only the exact employee policies with provenance and reuses verified versions',async t=>{
  const o=await assembly(t),s=provider(o);
  const role=JSON.parse(o.content).Resources.WorkerRole.Properties;
  const receipt=await stageHostedTemplate(o,s.request);
  assert.ok(s.policies.size>0);
  const {WorkerTask,ManagerRole,ManagerFn}=JSON.parse(o.content).Resources;
  const vars=Object.fromEntries(WorkerTask.Properties.ContainerDefinitions[0].Environment.map(v=>[v.Name,v.Value]));
  const appArn=vars.PEROTTINO_PROJECT_ROLE_POLICY_ARN;
  assert.equal(vars.PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN,ManagerRole.Properties.PermissionsBoundary);
  assert.equal(ManagerFn.Properties.Environment.Variables.PEROTTINO_PROJECT_ROLE_POLICY_ARN,undefined);
  assert.equal(ManagerRole.Properties.ManagedPolicyArns,undefined);
  assert.ok(!Object.hasOwn(receipt,'apiPolicyArns'));
  assert.deepEqual([...s.policies.keys()],[...role.ManagedPolicyArns,appArn]);
  assert.ok(!role.ManagedPolicyArns.includes(appArn));
  assert.deepEqual(receipt.workerPolicyArns,role.ManagedPolicyArns);
  const workerPolicies=role.ManagedPolicyArns.map(arn=>s.policies.get(arn).PolicyVersion.Document);
  const inline=role.Policies.flatMap(p=>p.PolicyDocument.Statement);
  assert.ok(inline.length && inline.every(s=>s.Effect==='Deny'));
  const permissions=[...inline,...workerPolicies.flatMap(p=>p.Statement)];
  assert.deepEqual(permissions.filter(s=>s.Effect!=='Deny').map(({Sid,...rule})=>rule),
    [{Effect:'Allow',Action:'*',Resource:'*'}]);
  assert.ok(s.calls.indexOf('get-policy-version')<s.calls.indexOf('put-object'));
  for(const {Policy,Tags,PolicyVersion} of s.policies.values()){
    const labels=Object.fromEntries(Tags.map(t=>[t.Key,t.Value]));
    assert.equal(Policy.Path,'/factory/'+o.scope+'/');
    assert.equal(labels.Name,Policy.PolicyName);
    assert.equal(labels['perottino:purpose'],'employee-policy');
    for(const {Key,Value} of role.Tags.filter(t=>t.Key.startsWith('factory:')))assert.equal(labels[Key],Value);
    assert.equal(labels['factory:last-source-commit'],o.source);
    assert.ok(PolicyVersion.Document.Statement.length>0);
    PolicyVersion.Document=encodeURIComponent(JSON.stringify(PolicyVersion.Document));
    Tags.find(t=>t.Key==='factory:last-source-commit').Value='f'.repeat(40);
  }
  assert.deepEqual(await stageHostedTemplate(o,s.request),receipt);
  assert.equal(s.calls.filter(op=>op==='create-policy').length,s.policies.size);
});

test('release rejects a policy outside the selected installation or with modified content',async t=>{
  const o=await assembly(t),s=provider(o);
  await stageHostedTemplate(o,s.request);
  const entry=[...s.policies.values()].at(-1);
  if(s.policies.size>1)s.policies.delete(s.policies.keys().next().value);
  s.calls.length=0;
  const tag=entry.Tags.find(t=>t.Key==='factory:s');
  tag.Value='different-installation';
  await assert.rejects(stageHostedTemplate(o,s.request),/outside the deployment scope/);
  tag.Value=o.scope;
  entry.PolicyVersion.Document.Statement=[];
  await assert.rejects(stageHostedTemplate(o,s.request),/content differs/);
  entry.Policy.Arn='arn:aws:iam::111111111111:policy/outside';
  await assert.rejects(stageHostedTemplate(o,s.request),/policy identity/);
  assert.ok(!s.calls.includes('put-object') && !s.calls.includes('create-policy'));
});

test('release validates the template policy set and role provenance before IAM calls',async t=>{
  const o=await assembly(t),s=provider(o);
  for(const [mutate,message] of [
    [role=>role.ManagedPolicyArns={Ref:'InjectedPolicy'},/policy references/],
    [role=>delete role.ManagedPolicyArns,/policy references/],
    [role=>role.ManagedPolicyArns.push('arn:aws:iam::aws:policy/AdministratorAccess'),/policy references/],
    [role=>role.Path='/other/',/policy references/],
    [role=>delete role.PermissionsBoundary,/workerPermissionsBoundaryArn/],
    [role=>role.PermissionsBoundary='arn:aws:iam::'+o.account+':policy/ExampleBoundary',/workerPermissionsBoundaryArn/],
    [role=>role.PermissionsBoundary=role.PermissionsBoundary.replace(o.scope,'other'),/workerPermissionsBoundaryArn/],
    [role=>role.PermissionsBoundary+='-',/workerPermissionsBoundaryArn/],
    [role=>role.AssumeRolePolicyDocument.Statement[0].Principal='*',/employee role trust/],
    [role=>delete role.AssumeRolePolicyDocument.Statement[0].Condition,/employee role trust/],
    [role=>role.Tags.find(t=>t.Key==='factory:last-source-commit').Value='f'.repeat(40),/policy provenance/],
    [role=>role.Tags.push({Key:'factory:s',Value:o.scope}),/policy provenance/],
  ]){
    const template=JSON.parse(o.content);
    mutate(template.Resources.WorkerRole.Properties);
    await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
    await assert.rejects(stageHostedTemplate(o,s.request),message);
  }
  assert.ok(!s.calls.includes('get-policy') && !s.calls.includes('put-object'));
});

test('staging rejects any missing or altered permanent ownership deny before IAM writes',async t=>{
  const o=await assembly(t),s=provider(o);
  for(const key of ['factory:s','perottino:assessment','perottino:purpose']) {
    const template=JSON.parse(o.content);
    const statements=template.Resources.WorkerRole.Properties.Policies.flatMap(p=>p.PolicyDocument.Statement);
    const guard=statements.find(r=>r.Effect==='Deny' && r.Condition?.StringNotEquals?.['aws:RequestTag/'+key]);
    assert.ok(guard,key);
    guard.Condition.StringNotEquals['aws:RequestTag/'+key]='another-workload';
    await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
    await assert.rejects(stageHostedTemplate(o,s.request),/inline employee ownership guards/);
  }
  assert.ok(!s.calls.includes('get-policy') && !s.calls.includes('create-policy') && !s.calls.includes('put-object'));
});

test('staging rejects stale inline Allows and changes to employee service or role exceptions',async t=>{
  const o=await assembly(t),s=provider(o);
  const extra={Effect:'Allow',Action:'ec2:DescribeInstances',Resource:'*'};
  for (const mutate of [
    rules=>rules.push(extra),
    rules=>rules.splice(rules.findIndex(r=>r.Action==='iam:PassRole' && r.Condition),1),
    rules=>rules.find(r=>r.Action==='iam:PassRole' && r.NotResource).NotResource.push({'Fn::GetAtt':['OwnerRole','Arn']}),
    rules=>rules.find(r=>r.Action==='lambda:InvokeFunction').NotResource.push('*'),
    (_,policies)=>policies.push({PolicyName:'Discovery',PolicyDocument:{Version:'2012-10-17',Statement:[extra]}}),
  ]) {
    const template=JSON.parse(o.content), policies=template.Resources.WorkerRole.Properties.Policies;
    mutate(policies[0].PolicyDocument.Statement,policies);
    await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
    await assert.rejects(stageHostedTemplate(o,s.request),/inline employee ownership guards/);
  }
  assert.ok(!s.calls.includes('get-policy') && !s.calls.includes('create-policy') && !s.calls.includes('put-object'));
});

test('staging rejects a separate policy targeting the worker outside its declared attachments',async t=>{
  const o=await assembly(t),s=provider(o);
  for(const Type of ['AWS::IAM::ManagedPolicy','AWS::IAM::Policy','AWS::IAM::RolePolicy']) {
    const template=JSON.parse(o.content);
    const target=Type==='AWS::IAM::RolePolicy' ? {RoleName:{Ref:'WorkerRole'}} : {Roles:[{Ref:'WorkerRole'}]};
    template.Resources.ExtraGrant={Type,Properties:{...target,PolicyName:'AnotherGrant',
      PolicyDocument:{Version:'2012-10-17',Statement:[{Effect:'Allow',Action:'s3:*',Resource:'*'}]}}};
    await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
    await assert.rejects(stageHostedTemplate(o,s.request),/external employee policy attachment/);
  }
  const copy=JSON.parse(o.content);
  copy.Resources.ExecutionRole.Properties.ManagedPolicyArns=copy.Resources.WorkerRole.Properties.ManagedPolicyArns;
  await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(copy));
  await assert.rejects(stageHostedTemplate(o,s.request),/different principal/);
  assert.ok(!s.calls.includes('create-policy') && !s.calls.includes('put-object'));
});

test('release stops on an unapproved caller or an IAM read error and reconciles a concurrent create',async t=>{
  const o=await assembly(t),s=provider(o);
  const root=(service,op,...args)=>service==='sts'?{Account:o.account,Arn:'arn:aws:iam::'+o.account+':root'}:s.request(service,op,...args);
  await assert.rejects(stageHostedTemplate(o,root),/assumed deployment role/);
  const denied=(service,op,...args)=>{
    if(op==='get-policy')throw Object.assign(new Error('Denied'),{code:'AccessDenied'});
    return s.request(service,op,...args);
  };
  await assert.rejects(stageHostedTemplate(o,denied),/Denied/);
  assert.ok(!s.calls.includes('create-policy') && !s.calls.includes('put-object'));
  let delayed=true;
  const race=async(service,op,...args)=>{
    if(op==='get-policy-version' && delayed){
      delayed=false;
      throw Object.assign(new Error('Replicating'),{code:'NoSuchEntity'});
    }
    const result=await s.request(service,op,...args);
    if(op==='create-policy')throw Object.assign(new Error('Concurrent create'),{code:'EntityAlreadyExists'});
    return result;
  };
  const receipt=await stageHostedTemplate(o,race);
  assert.equal(delayed,false);
  assert.equal(s.calls.filter(op=>op==='create-policy').length,receipt.workerPolicyArns.length+1);
});

test('an older assembly cannot skip mandatory employee policy and boundary checks',async t=>{
  const o=await assembly(t),s=provider(o);
  const template=JSON.parse(o.content);
  delete template.Resources.WorkerRole.Properties.ManagedPolicyArns;
  delete template.Resources.ManagerRole;
  const worker=template.Resources.WorkerTask.Properties.ContainerDefinitions[0];
  worker.Environment=worker.Environment.filter(e=>!e.Name.startsWith('PEROTTINO_PROJECT_ROLE_'));
  o.content=JSON.stringify(template);
  await writeFile(join(o.assembly,'Hosted.template.json'),o.content);
  await assert.rejects(stageHostedTemplate(o,s.request),/Missing employee managed policy references/);
  assert.ok(!s.calls.includes('get-policy') && !s.calls.includes('create-policy') && !s.calls.includes('put-object'));
});

test('the worker receives the configured application certificate and staging checks its exact ARN',async t=>{
  const certificateArn='arn:aws:acm:us-east-1:111111111111:certificate/abcd1234-0000-0000-0000-123456789abc';
  const projectDns={domain:'apps.co.example.org',zoneId:'ZEXAMPLE',certificateArn};
  const o=await assembly(t,{factoryScopedNames:true,existingDeployment:true,mailDomain:'co.example.org',projectDns});
  const template=JSON.parse(o.content);
  const vars=template.Resources.WorkerTask.Properties.ContainerDefinitions[0].Environment;
  const cert=vars.find(v=>v.Name==='PEROTTINO_PROJECT_CERTIFICATE_ARN');
  assert.equal(cert.Value,certificateArn);
  await stageHostedTemplate(o,provider(o).request);
  for (const invalid of [
    {Status:'PENDING_VALIDATION'}, {DomainName:'*.co.example.org'}, {Options:{Export:'ENABLED'}},
    {SubjectAlternativeNames:['*.apps.co.example.org','*.co.example.org']}, {DomainValidationOptions:[]},
  ]) {
    const mock=provider(o,invalid);
    await assert.rejects(stageHostedTemplate(o,mock.request),/issued and DNS validated/);
    assert.ok(!mock.calls.includes('create-policy') && !mock.calls.includes('put-object'));
  }
  for (const [arn,error] of [
    [certificateArn.replace(o.account,'999999999999'),/certificate ARN/],
    [certificateArn.replace('abcd1234','abcd5678'),/policy references/],
  ]) {
    cert.Value=arn;
    await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
    const providerMock=provider(o);
    await assert.rejects(stageHostedTemplate(o,providerMock.request),error);
    assert.ok(!providerMock.calls.includes('create-policy') && !providerMock.calls.includes('put-object'));
  }
});

test('staging reconstructs a mapped HTTPS grant and rejects a different publisher ARN before writing',async t=>{
  const bootstrap=await readExample('example-provenance.json');
  const scope=bootstrap.tags['factory:project-id']+'-dev';
  const sites=[{host:'game',functionName:'factory-'+scope+'-r-work-game'}];
  const certificateArn='arn:aws:acm:us-east-1:111111111111:certificate/abcd1234-0000-0000-0000-123456789abc';
  const projectDns={domain:'apps.co.example.org',zoneId:'ZEXAMPLE',certificateArn,sites};
  const o=await assembly(t,{factoryScopedNames:true,existingDeployment:true,mailDomain:'co.example.org',projectDns});
  const template=JSON.parse(o.content);
  const vars=template.Resources.WorkerTask.Properties.ContainerDefinitions[0].Environment;
  const publisher=vars.find(v=>v.Name==='PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN');
  assert.equal(publisher.Value,'arn:aws:lambda:us-east-1:'+o.account+':function:factory-'+scope+'-r-app-https');
  assert.deepEqual(JSON.parse(vars.find(v=>v.Name==='PEROTTINO_PROJECT_HTTPS_SITES').Value),sites);
  await stageHostedTemplate(o,provider(o).request);
  publisher.Value+='-other';
  await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
  const mock=provider(o);
  await assert.rejects(stageHostedTemplate(o,mock.request),/HTTPS publisher/);
  assert.ok(!mock.calls.includes('create-policy') && !mock.calls.includes('put-object'));
});

test('release rejects obsolete employee API authority and incorrect worker bindings before publishing',async t=>{
  const o=await assembly(t);
  const env=r=>r.WorkerTask.Properties.ContainerDefinitions[0].Environment;
  const grant=(r,Action)=>r.ManagerRole.Properties.Policies[0].PolicyDocument.Statement.push({Effect:'Allow',Action,Resource:'*'});
  for(const change of [
    r=>{r.ManagerRole.Properties.ManagedPolicyArns=r.WorkerRole.Properties.ManagedPolicyArns;},
    r=>{r.ManagerFn.Properties.Environment.Variables.PEROTTINO_PROJECT_ROLE_POLICY_ARN='other';},
    r=>grant(r,'iam:CreateRole'),r=>grant(r,'ecs:CreateService'),r=>grant(r,'lambda:CreateEventSourceMapping'),
    r=>grant(r,'iam:PassRole'),r=>grant(r,'lambda:InvokeFunction'),r=>grant(r,'*'),
    r=>{env(r).find(v=>v.Name==='PEROTTINO_PROJECT_ROLE_POLICY_ARN').Value+='-other';},
    r=>{env(r).find(v=>v.Name==='PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN').Value+='-other';},
    r=>{r.WorkerTask.Properties.TaskRoleArn={'Fn::GetAtt':['ManagerRole','Arn']};},
  ]){
    const template=JSON.parse(o.content), s=provider(o);
    change(template.Resources);
    await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
    await assert.rejects(stageHostedTemplate(o,s.request),/Employee API|employee role|runtime policy/);
    assert.ok(!s.calls.includes('create-policy') && !s.calls.includes('put-object'));
  }
});

test('staging checks the bootstrap image policy naming mode before touching release resources',async t=>{
  const o=await assembly(t,{factoryScopedNames:true},'staging');
  for(const change of [{FactoryScopedNames:'true'},{ResourceNamePrefix:'another-env'},{ProjectScope:o.scope+'-other'}]){
    const mock=provider(o);
    Object.assign(mock.parameters,change);
    await assert.rejects(stageHostedTemplate(o,mock.request),/Bootstrap naming/);
    assert.deepEqual(mock.calls,['get-caller-identity','describe-stacks']);
  }
  const result=await stageHostedTemplate(o,provider(o).request);
  assert.equal(result.stack,'factory-'+o.scope+'-r-company-runtime');
});

test('staging proves native DNS vacancy before IAM writes and verifies the previous release on retry',async t=>{
  const projectDns={domain:'apps.co.example.org',zoneId:'ZEXAMPLE',nativeRecords:{createOnly:['game']}};
  const o=await assembly(t,{factoryScopedNames:true,existingDeployment:true,mailDomain:'co.example.org',projectDns});
  const s=provider(o);
  const records=[{Name:projectDns.domain+'.',Type:'NS'},{Name:projectDns.domain+'.',Type:'SOA'}];
  const existing={Name:'game.'+projectDns.domain+'.',Type:'CNAME'};
  let previous={};
  const request=async(service,op,...args)=>{
    if(service==='cloudformation' && op==='list-stacks')return {StackSummaries:[]};
    if(service==='cloudformation' && op==='get-template'){
      assert.equal(args[args.indexOf('--stack-name')+1],'factory-'+o.scope+'-r-events');
      return {TemplateBody:JSON.stringify(previous)};
    }
    if(service==='route53'){
      if(op==='get-hosted-zone')return {HostedZone:{Name:projectDns.domain+'.',Id:projectDns.zoneId,Config:{PrivateZone:false}}};
      assert.equal(op,'list-resource-record-sets');
      return {ResourceRecordSets:records};
    }
    return s.request(service,op,...args);
  };
  records.push(existing);
  await assert.rejects(stageHostedTemplate(o,request),/already in use/);
  assert.ok(!s.calls.includes('create-policy') && !s.calls.includes('put-object'));
  records.pop();
  const receipt=await stageHostedTemplate(o,request);
  previous=JSON.parse(o.content);
  records.push(existing);
  assert.deepEqual(await stageHostedTemplate(o,request),receipt);
});

test('the standard employee policy set stages without an ECS placement switch', async t => {
  const o=await assembly(t,{factoryScopedNames:true});
  const s=provider(o);
  const {Resources}=JSON.parse(o.content);
  assert.deepEqual(Resources.WorkerTask.Properties.ContainerDefinitions[0].Environment
    .filter(({Name})=>Name==='PEROTTINO_PROJECT_ECS_PLACEMENT'),[]);
  const receipt=await stageHostedTemplate(o,s.request);
  assert.deepEqual(receipt.workerPolicyArns,Resources.WorkerRole.Properties.ManagedPolicyArns);
});

test('staging binds the protected ARN inventory to worker and application policies',async t=>{
  const scope=(await readExample('example-provenance.json')).tags['factory:project-id']+'-dev';
  const protectedResourceArns=['arn:aws:apigateway:us-east-1::/apis/abc123xyz0',
    'arn:aws:lambda:us-east-1:111111111111:function:factory-'+scope+'-r-work-retained'];
  const o=await assembly(t,{factoryScopedNames:true,protectedResourceArns}),s=provider(o);
  const template=JSON.parse(o.content);
  const {WorkerRole,WorkerTask}=template.Resources;
  assert.deepEqual(WorkerRole.Metadata.ProtectedResourceArns,protectedResourceArns);
  assert.ok(!JSON.stringify(WorkerTask).includes(protectedResourceArns[0]));
  const receipt=await stageHostedTemplate(o,s.request);
  assert.ok(!JSON.stringify(receipt).includes(protectedResourceArns[0]));
  const privatePolicy=arn=>JSON.stringify(s.policies.get(arn).PolicyVersion.Document);
  assert.ok(receipt.workerPolicyArns.some(arn=>privatePolicy(arn).includes(protectedResourceArns[0])));
  const runtime=WorkerTask.Properties.ContainerDefinitions[0].Environment.find(e=>e.Name==='PEROTTINO_PROJECT_ROLE_POLICY_ARN').Value;
  assert.ok(privatePolicy(runtime).includes(protectedResourceArns[1]));
  assert.ok(!privatePolicy(runtime).includes(protectedResourceArns[0]),'Unrelated resources stay off application roles');
  delete WorkerRole.Metadata.ProtectedResourceArns;
  await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
  const modified=provider(o);
  await assert.rejects(stageHostedTemplate(o,modified.request),/policy references|runtime policy/);
  assert.ok(!modified.calls.includes('get-policy') && !modified.calls.includes('put-object'));
});

test('broad DNS staging honors private reservations and refuses stale CloudFormation role bindings',async t=>{
  const domain='apps.co.example.org', zoneId='ZEXAMPLE';
  const projectDns={domain,zoneId,protectedRecords:['reserved.'+domain]};
  const o=await assembly(t,{factoryScopedNames:true,mailDomain:'co.example.org',projectDns});
  const s=provider(o), stackSummaries=[];
  const records=[{Name:domain+'.',Type:'NS'},{Name:domain+'.',Type:'SOA'},
    {Name:'reserved.'+domain+'.',Type:'CNAME'},{Name:'previous.'+domain+'.',Type:'A'}];
  let previous;
  const request=async(service,op,...args)=>{
    if(service==='cloudformation' && op==='list-stacks')return {StackSummaries:stackSummaries};
    if(service==='cloudformation' && op==='get-template') {
      assert.ok(previous,'Do not fetch a nonexistent first deployment.');
      return {TemplateBody:previous};
    }
    if(service==='route53' && op==='get-hosted-zone')return {HostedZone:{Name:domain+'.',Id:zoneId,Config:{PrivateZone:false}}};
    if(service==='route53' && op==='list-resource-record-sets')return {ResourceRecordSets:records};
    return s.request(service,op,...args);
  };
  await assert.rejects(stageHostedTemplate(o,request),/Unreserved existing DNS record/);
  records.pop();
  stackSummaries.push({StackName:'factory-'+o.scope+'-r-work-dns-legacy',StackStatus:'UPDATE_COMPLETE'});
  await assert.rejects(stageHostedTemplate(o,request),/existing DNS stacks/);
  stackSummaries.pop();
  const template=JSON.parse(o.content);
  const inline=template.Resources.WorkerRole.Properties.Policies[0].PolicyDocument.Statement;
  inline.push({Effect:'Allow',Action:'iam:PassRole',Resource:'arn:aws:iam::*:role/factory/*/dns/*',
    Condition:{StringEquals:{'iam:PassedToService':'cloudformation.amazonaws.com'}}});
  await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
  await assert.rejects(stageHostedTemplate(o,request),/inline employee ownership guards/);
  inline.pop();
  const env=template.Resources.WorkerTask.Properties.ContainerDefinitions[0].Environment;
  for(const Name of ['PEROTTINO_PROJECT_DNS_ROLE_ARN','PEROTTINO_PROJECT_DNS_STACK_PREFIX','PEROTTINO_PROJECT_DNS_CREATE_ONLY']){
    env.push({Name,Value:'[]'});
    await writeFile(join(o.assembly,'Hosted.template.json'),JSON.stringify(template));
    await assert.rejects(stageHostedTemplate(o,request),/conflicting native/);
    env.pop();
  }
  assert.ok(!s.calls.includes('create-policy') && !s.calls.includes('put-object'));
  await writeFile(join(o.assembly,'Hosted.template.json'),o.content);
  const receipt=await stageHostedTemplate(o,request);
  stackSummaries.push({StackName:receipt.stack,StackStatus:'UPDATE_COMPLETE'});
  previous=structuredClone(template);
  previous.Resources.WorkerRole.Metadata={ProtectedResourceArns:['arn:aws:s3:::reserved-existing']};
  await assert.rejects(stageHostedTemplate(o,request),/Existing resource protections/);
  previous=template;
  records.push({Name:'new.'+domain+'.',Type:'CNAME'});
  assert.deepEqual(await stageHostedTemplate(o,request),receipt);
  env.find(e=>e.Name==='PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS').Value=JSON.stringify(['retained.'+domain]);
  await assert.rejects(stageHostedTemplate(o,request),/reservations cannot be removed/);
});
