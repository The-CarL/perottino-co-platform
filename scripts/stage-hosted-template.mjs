import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';

import { infrastructureNames } from '../infra/naming.mjs';

const run = promisify(execFile);
function requireValue(condition,message) { if (!condition) throw new Error(message); }
async function cli(service, operation, ...args) {
  try {
    const {stdout} = await run('aws',[service,operation,...args,'--output','json','--no-cli-pager'],{
      timeout:90_000,maxBuffer:2*1024*1024,env:{...process.env,AWS_PAGER:''},
    });
    return stdout.trim() ? JSON.parse(stdout) : {};
  } catch (error) {
    const code = /\(([A-Za-z0-9_.-]+)\)/.exec(error.stderr??'')?.[1] ?? 'CLIError';
    throw Object.assign(new Error(service+'.'+operation+' failed ('+code+').'),{code});
  }
}
export async function stageHostedTemplate({assembly,account,region,scope,source,bootstrapStack,
  resourceNamePrefix,factoryScopedNames,existingDeployment = false},aws=cli) {
  requireValue(/^[0-9]{12}$/.test(account??'') && /^[a-z]{2}-[a-z]+-[1-9][0-9]*$/.test(region??'') &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope??'') &&
    /^[0-9a-f]{40}$/.test(source??''),'Select the release account, commercial region, project scope and full source SHA.');
  requireValue(typeof existingDeployment==='boolean','existingDeployment must be a boolean.');
  const names = infrastructureNames(scope, {resourceNamePrefix, factoryScopedNames});
  const hostedStack = existingDeployment ? 'factory-'+scope+'-r-events' : names.name('company-runtime');
  bootstrapStack ??= existingDeployment ? 'factory-'+scope+'-r-runtime' : names.name('release-bootstrap');
  requireValue(/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(bootstrapStack),'Invalid bootstrap stack name.');
  const manifest=JSON.parse(await readFile(join(assembly,'manifest.json'),'utf8'));
  const target=manifest.artifacts?.Hosted;
  requireValue(target?.environment==='aws://'+account+'/'+region && target.properties?.stackName===hostedStack &&
    target.properties.templateFile==='Hosted.template.json','Assembly does not match the selected account, region and hosted stack.');
  const bytes=await readFile(join(assembly,target.properties.templateFile));
  requireValue(bytes.length>0 && bytes.length<=1024*1024,'Template exceeds the 1 MiB CloudFormation S3 limit.');
  const resources=JSON.parse(bytes).Resources;
  const app=resources?.WebFn?.Properties;
  const worker=resources?.WorkerTask?.Properties?.ContainerDefinitions?.[0];
  requireValue(app?.Environment?.Variables?.PEROTTINO_SCOPE===scope && app.Environment.Variables.PEROTTINO_RELEASE===source &&
    worker?.Environment?.some(e=>e.Name==='PEROTTINO_RELEASE' && e.Value===source),'Template provenance does not match the selected project and source commit.');
  const request=(service,op,...args)=>aws(service,op,'--region',region,...args);
  const identity=await request('sts','get-caller-identity');
  requireValue(identity.Account===account,'AWS caller account does not match the assembly.');
  const {Stacks}=await request('cloudformation','describe-stacks','--stack-name',bootstrapStack);
  const stack=Stacks?.[0],tags=Object.fromEntries((stack?.Tags??[]).map(t=>[t.Key,t.Value]));
  requireValue(stack?.StackName===bootstrapStack && stack.StackId?.startsWith('arn:aws:cloudformation:'+region+':'+account+':stack/'+bootstrapStack+'/') &&
    tags['factory:s']===scope && ['CREATE_COMPLETE','UPDATE_COMPLETE','UPDATE_ROLLBACK_COMPLETE'].includes(stack.StackStatus),'Bootstrap stack is not ready for this scope.');
  // A project tag alone cannot tell us which exact Lambda ARNs the ECR
  // repository accepts. Check the bootstrap inputs before staging policies.
  const inputs=Object.fromEntries((stack.Parameters??[]).map(p=>[p.ParameterKey,p.ParameterValue]));
  requireValue(inputs.FactoryScopedNames===names.templateMode && inputs.ProjectScope===scope &&
    inputs.ResourceNamePrefix===names.readable,
    'Bootstrap naming does not match the hosted release. Check ProjectScope, ResourceNamePrefix and FactoryScopedNames.');
  const outputs=Object.fromEntries((stack.Outputs??[]).map(o=>[o.OutputKey,o.OutputValue]));
  const bucket=outputs.ReleaseTemplateBucketName, registry=outputs.ImageRepositoryUri;
  requireValue(typeof bucket==='string' && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket),'Update runtime-bootstrap.yaml to provision the private release bucket.');
  const digest='@sha256:',images=[app.Code?.ImageUri,worker.Image];
  requireValue(typeof registry==='string' && registry.startsWith(account+'.dkr.ecr.'+region+'.amazonaws.com/') &&
    images.every(x=>typeof x==='string' && x.startsWith(registry+digest) && /^[a-f0-9]{64}$/.test(x.slice(registry.length+digest.length))),
    'Template images are not pinned to the selected release registry.');
  const bucketArgs=['--bucket',bucket,'--expected-bucket-owner',account];
  const s3=(op,...args)=>request('s3api',op,...bucketArgs,...args);
  const [bt,loc,v,p]=await Promise.all([s3('get-bucket-tagging'),s3('get-bucket-location'),s3('get-bucket-versioning'),s3('get-public-access-block')]);
  const btMap=Object.fromEntries((bt.TagSet??[]).map(t=>[t.Key,t.Value]));
  const location=loc.LocationConstraint==='EU'?'eu-west-1':loc.LocationConstraint??'us-east-1';
  requireValue(btMap['factory:s']===scope && btMap['perottino:purpose']==='release-templates' && location===region &&
    v.Status==='Enabled' && ['BlockPublicAcls','IgnorePublicAcls','BlockPublicPolicy','RestrictPublicBuckets']
      .every(k=>p.PublicAccessBlockConfiguration?.[k]===true),'Release bucket ownership, region, versioning or public-access controls do not match.');
  const role=resources.WorkerRole;
  const {ManagedPolicyArns: policyArns = []}=role?.Properties ?? {};
  requireValue(Array.isArray(policyArns),'Invalid employee managed policy references.');
  const api=resources.ManagerRole?.Properties;
  const apiVars=resources.ManagerFn?.Properties.Environment?.Variables ?? {};
  requireValue(policyArns.length,'Missing employee managed policy references.');
  // Staffing is still a platform operation. Its ECS and PassRole grants must
  // match the factory's lifecycle grants exactly, with no app role or mapping grants.
  const lifecycle=resources.FactoryRole?.Properties.Policies?.flatMap(p=>p.PolicyDocument.Statement) ?? [];
  const apiGrants=api?.Policies?.flatMap(p=>p.PolicyDocument.Statement) ?? [];
  requireValue(api?.ManagedPolicyArns===undefined &&
    !Object.keys(apiVars).some(key=>key.startsWith('PEROTTINO_PROJECT_')) &&
    apiGrants.every(rule=>rule.Effect!=='Allow' || (!rule.NotAction && [rule.Action].flat().every(action=>
      !/^(?:\*|iam:|ecs:|lambda:)/i.test(action) ||
      isDeepStrictEqual(rule,{Effect:'Allow',Action:'lambda:InvokeFunction',Resource:{'Fn::GetAtt':['GitFn','Arn']}}) ||
      lifecycle.some(grant=>isDeepStrictEqual(rule,grant))))),
    'Employee API must not carry application provisioning grants or settings.');
  {
    const {stageProjectPolicies}=await import('./stage-project-policies.mjs');
    const vars=Object.fromEntries(worker.Environment.map(({Name,Value})=>[Name,Value]));
    const {PEROTTINO_PROJECT_DOMAIN:domain, PEROTTINO_PROJECT_ZONE_ID:zoneId,
      PEROTTINO_PROJECT_CERTIFICATE_ARN:certificateArn}=vars;
    const projectDns=domain===undefined && zoneId===undefined && certificateArn===undefined
      ? undefined : {domain,zoneId,certificateArn};
    const {PEROTTINO_PROJECT_DNS_RECORD_PREFIX:recordPrefix, PEROTTINO_PROJECT_DNS_CREATE_ONLY:createOnly,
      PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS:protectedRecords}=vars;
    if (recordPrefix !== undefined || createOnly !== undefined || protectedRecords !== undefined) {
      requireValue(projectDns && typeof recordPrefix === 'string' &&
        (typeof createOnly === 'string') !== (typeof protectedRecords === 'string') &&
        vars.PEROTTINO_PROJECT_DNS_ROLE_ARN===undefined && vars.PEROTTINO_PROJECT_DNS_STACK_PREFIX===undefined,
        'Missing or conflicting native application DNS bindings.');
      if (protectedRecords!==undefined) projectDns.protectedRecords=JSON.parse(protectedRecords);
      else projectDns.nativeRecords={createOnly:JSON.parse(createOnly)};
      const {nativeDnsAccess,verifyNativeDns}=await import('../infra/project-dns/native.mjs');
      const options={account,region,scope,projectDns};
      const {env}=nativeDnsAccess(options);
      requireValue(recordPrefix===env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX && createOnly===env.PEROTTINO_PROJECT_DNS_CREATE_ONLY &&
        protectedRecords===env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS,
        'Native DNS bindings do not match the installation.');
      await verifyNativeDns(options,request,async stacks=>{
        // New installations have no earlier template. Only skip the lookup
        // when the complete live stack inventory proves this is the first one.
        if (stacks && !stacks.some(s=>s.StackName===hostedStack && s.StackStatus!=='DELETE_COMPLETE')) return;
        const {TemplateBody}=await request('cloudformation','get-template','--stack-name',hostedStack,'--template-stage','Original');
        const previous=typeof TemplateBody==='string'?JSON.parse(TemplateBody):TemplateBody;
        requireValue(previous && typeof previous==='object','Missing previous DNS release template.');
        const wasProtected=previous.Resources?.WorkerRole?.Metadata?.ProtectedResourceArns ?? [];
        const retained=role.Metadata?.ProtectedResourceArns ?? [];
        requireValue(Array.isArray(wasProtected) && Array.isArray(retained) &&
          wasProtected.every(arn=>retained.includes(arn)), 'Existing resource protections cannot be silently removed.');
        return previous;
      });
    }
    const {PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN:publisher, PEROTTINO_PROJECT_HTTPS_SITES:sites}=vars;
    if (sites !== undefined || publisher !== undefined) {
      requireValue(projectDns && typeof sites === 'string','Missing application HTTPS bindings.');
      const {siteBindings}=await import('../infra/project-dns/sites.mjs');
      projectDns.sites=JSON.parse(sites);
      const binding=siteBindings({account,region,scope,...projectDns});
      requireValue(publisher===binding.arn && sites===JSON.stringify(binding.mappings),
        'Application HTTPS publisher or site bindings do not match the installation.');
    }
    if (certificateArn !== undefined) {
      const {assertCertificateArn}=await import('../infra/project-edge.mjs');
      assertCertificateArn(account,certificateArn);
      const {Certificate:cert}=await aws('acm','describe-certificate','--region','us-east-1','--certificate-arn',certificateArn);
      const wildcard='*.'+domain;
      requireValue(cert?.CertificateArn===certificateArn && cert.Status==='ISSUED' && cert.Type==='AMAZON_ISSUED' &&
        cert.DomainName===wildcard && cert.SubjectAlternativeNames?.length===1 && cert.SubjectAlternativeNames[0]===wildcard &&
        cert.Options?.Export!=='ENABLED' && cert.DomainValidationOptions?.some(v=>
          v.DomainName===wildcard && v.ValidationMethod==='DNS' && v.ValidationStatus==='SUCCESS'),
        'Application certificate must be issued and DNS validated for the application wildcard only.');
    }
    const {PEROTTINO_PROJECT_ROLE_POLICY_ARN:applicationRolePolicyArn,
      PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN:permissionsBoundaryArn}=vars;
    requireValue(Object.keys(vars).length===worker.Environment.length &&
      isDeepStrictEqual(resources.WorkerTask.Properties.TaskRoleArn,{'Fn::GetAtt':['WorkerRole','Arn']}) &&
      typeof permissionsBoundaryArn==='string' && permissionsBoundaryArn===api?.PermissionsBoundary &&
      permissionsBoundaryArn===resources.ProjectRuntimeRole?.Properties.PermissionsBoundary,
      'Unexpected employee role or workload permissions boundary.');
    // Keep the private inventory in template metadata. The immutable worker
    // and application policy hashes must both bind to the same exclusions.
    const {ProtectedResourceArns:protectedResourceArns=[]}=role.Metadata ?? {};
    requireValue(Array.isArray(protectedResourceArns),'Invalid protected resource inventory.');
    const options={account,region,scope,source,resourceNamePrefix,factoryScopedNames,projectDns,
      permissionsBoundaryArn,applicationRolePolicyArn,protectedResourceArns};
    // Recreate the role references from trusted logical IDs. An extra Allow,
    // a missing Deny, or a different PassRole target must stop publication.
    const {assertWorkerBoundary,workerInlineGuards}=await import('../infra/hosted.mjs');
    assertWorkerBoundary(options,role.Properties.PermissionsBoundary);
    requireValue(isDeepStrictEqual(role.Properties.AssumeRolePolicyDocument,{Version:'2012-10-17',Statement:[{
      Effect:'Allow',Action:'sts:AssumeRole',Principal:{Service:'ecs-tasks.amazonaws.com'},
      Condition:{StringEquals:{'aws:SourceAccount':account},ArnLike:{'aws:SourceArn':'arn:aws:ecs:'+region+':'+account+':*'}},
    }]}),'Unexpected employee role trust.');
    const guards=workerInlineGuards(options);
    requireValue(guards.every(s=>s.Effect==='Deny') && isDeepStrictEqual(role.Properties.Policies,
      [{PolicyName:'Workload',PolicyDocument:{Version:'2012-10-17',Statement:guards}}]),
      'Missing or altered inline employee ownership guards or platform protections.');
    // Reject an extra attachment to the worker and the wildcard policy on
    // another principal. Accept only unambiguous references in this stack.
    for (const item of Object.values(resources)) {
      if (item!==role && ['AWS::IAM::Role','AWS::IAM::User','AWS::IAM::Group'].includes(item.Type)) {
        const attached=item.Properties.ManagedPolicyArns ?? [];
        requireValue(Array.isArray(attached) && attached.every(arn=>typeof arn==='string' && !policyArns.includes(arn)),
          'Employee managed policy attached to a different principal.');
      }
      if (!['AWS::IAM::Policy','AWS::IAM::ManagedPolicy','AWS::IAM::RolePolicy'].includes(item.Type)) continue;
      const roles=item.Type==='AWS::IAM::RolePolicy' ? [item.Properties.RoleName] : item.Properties.Roles ?? [];
      requireValue(Array.isArray(roles) && roles.every(value=>value?.Ref && value.Ref!=='WorkerRole' &&
        resources[value.Ref]?.Type==='AWS::IAM::Role'),'Unverified external employee policy attachment.');
    }
    await stageProjectPolicies(options,role,identity,request);
  }
  const checksum=createHash('sha256').update(bytes).digest(), sha256=checksum.toString('hex');
  const key='releases/'+source+'/'+sha256+'/Hosted.template.json';
  const folder=await mkdtemp(join(tmpdir(),'perottino-release-'));
  let published;
  try {
    const file=join(folder,'template.json');
    await writeFile(file,bytes,{mode:0o600,flag:'wx'});
    try {
      published=await s3('put-object','--key',key,'--body',file,'--if-none-match','*','--server-side-encryption','AES256',
        '--content-type','application/json','--checksum-sha256',checksum.toString('base64'),
        '--tagging',new URLSearchParams({'factory:s':scope,'factory:last-source-commit':source}).toString());
    } catch (error) {
      if (error.code!=='PreconditionFailed') throw error;
    }
  } finally { await rm(folder,{recursive:true,force:true}); }
  if (published) requireValue(typeof published.VersionId==='string' && published.VersionId!=='null','S3 did not return a pinned version.');
  const head=await s3('head-object','--key',key,'--checksum-mode','ENABLED',...(published?['--version-id',published.VersionId]:[]));
  requireValue(typeof head.VersionId==='string' && head.VersionId.length>0 && head.VersionId!=='null' &&
    (!published || head.VersionId===published.VersionId) && head.ChecksumSHA256===checksum.toString('base64') &&
    head.ServerSideEncryption==='AES256' && head.ContentLength===bytes.length,'S3 did not verify the expected immutable release bytes.');
  const url=new URL('https://s3.'+region+'.amazonaws.com/'+bucket+'/'+key);
  url.searchParams.set('versionId',head.VersionId);
  requireValue(url.href.length<=1024,'Version URL exceeds the CloudFormation limit.');
  return {account,region,scope,source,stack:hostedStack,bootstrapStack,bucket,key,versionId:head.VersionId,sha256,bytes:bytes.length,
    workerImage:worker.Image,lambdaImage:app.Code.ImageUri,templateUrl:url.href,
    workerPolicyArns:policyArns};
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const {values}=parseArgs({options:{
      ...Object.fromEntries(['assembly','account','region','scope','source','bootstrap-stack','receipt','resource-name-prefix'].map(x=>[x,{type:'string'}])),
      'factory-scoped-names':{type:'boolean'}, 'existing-deployment':{type:'boolean'},
    }});
    requireValue(values.assembly && values.receipt,'Supply --assembly and a private --receipt file.');
    const receipt=await stageHostedTemplate({...values,bootstrapStack:values['bootstrap-stack'],
      resourceNamePrefix:values['resource-name-prefix'],factoryScopedNames:values['factory-scoped-names'],existingDeployment:values['existing-deployment']});
    // A receipt already held at the requested path may be reused only for exactly the same object version.
    const text=JSON.stringify(receipt,null,2)+'\n';
    try { await writeFile(values.receipt,text,{mode:0o600,flag:'wx'}); }
    catch(error) { if(error.code!=='EEXIST' || await readFile(values.receipt,'utf8')!==text) throw error; }
    console.log(receipt.templateUrl);
  } catch(error) { console.error(error.message);process.exitCode=1; }
}
