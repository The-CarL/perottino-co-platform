import { dnsAuthority } from './project-dns/authority.mjs';
// Identity protection that does not fit in the dedicated worker boundary.
// Never generate grants from this module. Unknown services inherit the grant.
import { roleNamespace, rolePolicies } from './project-roles.mjs';
import { projectDatabasePrefix } from './project-data.mjs';
import { projectBalancerPrefix } from './project-balancing.mjs';

const deny=(Action,Resource='*',Condition)=>({Effect:'Deny',Action,Resource,...(Condition && {Condition})});
const outside=(Action,NotResource,Condition)=>({Effect:'Deny',Action,NotResource,...(Condition && {Condition})});
const ops=(svc,names)=>names.split(' ').map(n=>svc+':'+n);
const wrong=(key,value)=>({StringNotEquals:{[key]:value}});
const present=(key)=>({Null:{[key]:'false'}});
const mismatch=(key,value)=>({...present(key),...wrong(key,value)});
const allKeys=(tags,kind,Action,Resource='*')=>Object.entries(tags).map(([k,v])=>
  deny(Action,Resource,wrong('aws:'+kind+'Tag/'+k,v)));

// Protect other accounts and Regions without breaking Bedrock profile routing.
export function locationGuards({region,account}) {
  const local=(s,name)=>'arn:aws:'+s+':'+region+':'+account+':'+name;
  const foundation='arn:aws:bedrock:*::foundation-model/*';
  const profile=['inference-profile/*','application-inference-profile/*'].map(path=>local('bedrock',path));
  return [
    // These conditions are independent. Never combine mismatches with AND.
    // Bedrock also authorizes the profile's AWS-owned destination models.
    outside('*',foundation,mismatch('aws:RequestedRegion',region)),
    outside('*',foundation,mismatch('aws:ResourceAccount',account)),
    deny('*',foundation,{...mismatch('aws:RequestedRegion',region),ArnNotLike:{'bedrock:InferenceProfileArn':profile}}),
  ];
}

// These are controls on existing targets, identity administration and references
// to resources other than the one AWS authorizes for a request.
export function workerGuards(context,policyArn) {
  const {region,account,scope,prefix,tags,bucketPrefix,projectDns,permissionsBoundaryArn}=context;
  const root='/factory/'+scope+'/projects/';
  const local=(s,name)=>'arn:aws:'+s+':'+region+':'+account+':'+name;
  const app=(s,name='')=>local(s,name+prefix+'*');
  const role='arn:aws:iam::'+account+':role/';
  const {base,suffixLength}=roleNamespace(context);
  const dynamic=base+'?'.repeat(1+suffixLength);
  const lifecycle=['iam:CreateRole','iam:TagRole','iam:AttachRolePolicy','iam:DetachRolePolicy','iam:DeleteRole'];
  const managed=lifecycle.slice(2);
  const pool=local('cognito-idp','userpool/'+region+'_*');
  const mapping=local('lambda','event-source-mapping:*');
  const cluster=app('ecs','cluster/');
  const service=ops('ecs','CreateService UpdateService RunTask StartTask CreateTaskSet ListServices ListTasks');
  const bucket='arn:aws:s3:::'+bucketPrefix+'*';
  const elb=projectBalancerPrefix(context);
  const db=projectDatabasePrefix(scope);
  const fn=app('lambda','function:');
  const change='route53:ChangeResourceRecordSets';
  const zone='arn:aws:route53:::hostedzone/'+projectDns?.zoneId;
  const native=projectDns?.protectedRecords!==undefined || projectDns?.nativeRecords;
  const legacy=projectDns && !native && dnsAuthority({...context,domain:projectDns.domain},projectDns.zoneId);
  const statements=[
    // Only Secrets Manager and Parameter Store may use keys for our project data.
    deny('kms:*','*',wrong('kms:ViaService',['secretsmanager','ssm'].map(s=>s+'.'+region+'.amazonaws.com'))),
    deny('kms:*','*',{StringNotLike:{'kms:EncryptionContext:SecretARN':local('secretsmanager','secret:'+root+'*'),
      'kms:EncryptionContext:PARAMETER_ARN':local('ssm','parameter'+root+'*')}}),
    {Effect:'Deny',NotAction:['kms:Decrypt','kms:Encrypt','kms:GenerateDataKey*'],Resource:local('kms','key/*')},
    {Effect:'Deny', NotAction:['iam:PassRole','lambda:InvokeFunction','acm:DescribeCertificate','acm:ListTagsForCertificate',
      'bedrock-agentcore:*Browser*'],Resource:'*',Condition:mismatch('aws:ResourceTag/perottino:purpose','project-workload')},
    deny(['tag:TagResources','tag:UntagResources','resource-groups:Tag','resource-groups:Untag']),
    deny(['iam:*AccessKey*','iam:*User*','iam:*Group*','iam:*InstanceProfile*','iam:*Provider*',
      'iam:*MFA*','iam:*SigningCertificate*','iam:*ServerCertificate*','iam:*SSHPublicKey*',
      'iam:*Credential*','iam:DeleteRolePolicy','iam:UpdateRole*','iam:UntagRole','iam:*Account*',
      'iam:Set*','iam:*TagPolicy','iam:*ServiceSpecificCredential*','iam:*Delegation*',
      'cloudtrail:*','organizations:*','account:*','sso:*','sso-directory:*','identitystore:*',
      'sts:*','ce:*','aws-portal:*','billing:*','budgets:*','payments:*','support:*','tax:*','ram:*',
      'ses:*','route53domains:*','route53resolver:*','s3-outposts:*',
      'access-analyzer:*','guardduty:*','config:*','securityhub:*','backup:*','aws-marketplace:*']),
    // No unreviewed IAM administration even if the service adds new APIs.
    {Effect:'Deny',NotAction:[...lifecycle,'iam:GetRole','iam:PassRole','iam:ListAttachedRolePolicies','iam:ListRolePolicies'],
      Resource:'arn:aws:iam::'+account+':*'},
    outside([...lifecycle,'iam:ListAttachedRolePolicies','iam:ListRolePolicies'],dynamic),
    outside('iam:GetRole',[dynamic,role+'aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS',
      role+'aws-service-role/elasticloadbalancing.amazonaws.com/AWSServiceRoleForElasticLoadBalancing']),
    outside('iam:PassRole',[role+'factory/'+scope+'/*',...(projectDns && !native ?
      [legacy.roleArn]:[])]),
    ...allKeys(tags,'Request',lifecycle.slice(0,2)), ...allKeys(tags,'Resource',managed),
    // Wildcard access may never administer general secrets, parameters or DNS.
    outside(['secretsmanager:ListSecretVersionIds','secretsmanager:*Secret*Value*','secretsmanager:*Secret','secretsmanager:TagResource',
      'secretsmanager:UntagResource','secretsmanager:*ResourcePolicy','secretsmanager:*Replication*',
      'secretsmanager:*Replica*','secretsmanager:UpdateSecretVersionStage','secretsmanager:BatchGetSecretValue'],
      local('secretsmanager','secret:'+root+'*')),
    outside('ssm:*',local('ssm','parameter'+root+'*')),
    ...(projectDns ? [outside(['route53:ListResourceRecordSets','route53:GetHostedZone',change],zone)] :
      [deny('route53:*')]),
    ...(!native?[deny(change)]:[]),
    deny(['route53:ChangeTagsForResource','route53:*HealthCheck','route53:*DNSSEC',
      'route53:*KeySigningKey','route53:*VPC*','route53:*TrafficPolicy*']),
    deny(ops('route53','CreateHostedZone DeleteHostedZone UpdateHostedZoneComment')),
    deny(ops('acm','Delete* Export* Update* Put* Add* Remove* Renew*'),projectDns?.certificateArn??'*'),
    deny(['acm:DeleteCertificate','acm:ExportCertificate','acm:ImportCertificate'],'*',
      {Null:{'aws:ResourceTag/factory:s':'true'}}),
    // Do not expose unrelated buckets, tables, queues, credentials or code
    // even on an operation for which the service provides no resource tags.
    outside(ops('s3','Create* Put* Delete* Get* ListBucket* ListMultipart* Abort* Restore* Replicate* Update* Tag* Untag* Bypass*'),
      bucket),
    deny('s3:*','*',mismatch('s3:ResourceAccount',account)),
    deny(ops('s3','Put*Acl Put*PublicAccessBlock Put*AccessPoint* PutReplicationConfiguration')),
    outside(ops('dynamodb','Create* Update* Delete* Describe* Get* Put* Batch* Query Scan Restore* Enable* Disable* Tag* Untag* Export* Import* PartiQL* ConditionCheckItem'),
      app('dynamodb','table/')),
    outside(ops('ecr','Create* Delete* Put* Start* Set* Batch* GetDownload* Initiate* Upload* Complete* Tag* Untag* DescribeImages ListImages'),
      app('ecr','repository/')),
    outside(ops('sqs','Create* Delete* Send* Set* Receive* Change* Purge* Get* Add* Remove* Tag* Untag* ListQueueTags Start* Cancel*'),app('sqs')),
    outside(ops('sns','CreateTopic DeleteTopic SetTopic* Publish* Add* Remove* Subscribe Unsubscribe Tag* Untag* GetTopic*'),app('sns')),
    outside(ops('s3vectors','Create* Delete* Put* Get* Query* Update* Tag* Untag*'),app('s3vectors','bucket/')),
    outside(ops('kinesis','Create* Delete* Put* Get* Update* Start* Stop* Split* Merge* Add* Remove* Increase* Decrease* Register* Deregister* Tag* Untag*'),app('kinesis','stream/')),
    outside(ops('logs','Create* Put* Delete* Tag* Untag* Get* Start* Filter* DescribeLogStreams Associate* Disassociate*'),
      ['','/aws/lambda/','/ecs/','/aws/codebuild/','/aws/ecs/'].map(path=>app('logs','log-group:'+path))),
    outside(ops('cloudformation','Tag* Untag* Create* Update* Delete* Cancel* Rollback* Continue* Execute* Import* Set* ListStackResources GetTemplate* DescribeStack* GetStack* Signal*'),
      [app('cloudformation','stack/'),app('cloudformation','changeSet/')]),
    ...(legacy?[
      outside('cloudformation:*',legacy.stackArn,present('cloudformation:RoleArn')),
      deny(['cloudformation:CreateStack','cloudformation:UpdateStack'],legacy.stackArn,
        {'ForAnyValue:StringNotEquals':{'cloudformation:ResourceTypes':'AWS::Route53::RecordSet'}}),
      deny(['cloudformation:CreateStack','cloudformation:UpdateStack'],legacy.stackArn,
        {Null:{'cloudformation:ResourceTypes':'true'}}),
    ]:[deny('cloudformation:*','*',present('cloudformation:RoleArn'))]),
    outside(ops('lambda','ListTags *Alias *Permission Publish* *Concurrency *Config* AddLayer* DeleteLayer* TagResource UntagResource')
      .concat(ops('lambda','CreateFunction* UpdateFunction* DeleteFunction* GetFunction* InvokeFunctionUrl')),
      [fn,mapping,app('lambda','layer:')]),
    deny(ops('lambda','CreateEventSourceMapping UpdateEventSourceMapping DeleteEventSourceMapping'),'*',
      {ArnNotLike:{'lambda:FunctionArn':fn}}),
    ...allKeys(tags,'Resource','lambda:*',mapping),
    ...allKeys(tags,'Resource','cognito-idp:*',pool),
    ...allKeys(tags,'Resource', ['ecr:DeleteRepository','dynamodb:DeleteTable','sqs:DeleteQueue','kinesis:DeleteStream',
      's3vectors:DeleteVectorBucket','ecr:PutImage','dynamodb:UpdateTable','sqs:PurgeQueue','kinesis:SplitShard','s3vectors:GetVectorBucket','ecs:UpdateService','ecs:DeleteService','ecs:DeleteCluster','lambda:UpdateFunctionCode']),
    ...allKeys(tags,'Request',['lambda:CreateFunction','lambda:CreateEventSourceMapping','dynamodb:CreateTable','ecr:CreateRepository',
      'sqs:CreateQueue','kinesis:CreateStream','s3vectors:CreateVectorBucket','cognito-idp:CreateUserPool','ecs:CreateCluster',
      'ecs:RunTask','ecs:CreateService','ecs:RegisterTaskDefinition','cloudformation:CreateStack']),
    outside(ops('ecs','ListTagsForResource *Cluster *Service *TaskSet RegisterTaskDefinition DeregisterTaskDefinition RunTask StartTask StopTask ExecuteCommand TagResource UntagResource DescribeClusters DescribeServices DescribeTasks DeleteTaskDefinitions'),
      ['cluster/','service/','task/','task-definition/','task-set/','container-instance/','service-deployment/','service-revision/'].map(path=>app('ecs',path))),
    deny(service,'*',{ArnNotLike:{'ecs:cluster':cluster}}),
    deny('ecs:*','*',{...present('ecs:task-definition'),ArnNotLike:{'ecs:task-definition':app('ecs','task-definition/')}}),
    deny('ecs:TagResource','*',{Null:{'ecs:CreateAction':'true','aws:ResourceTag/factory:s':'true'}}),
    deny('ecs:RegisterTaskDefinition','*',{StringEquals:{'ecs:privileged':'true'}}),
    outside(ops('codebuild','Create* Delete* Update* BatchGet* Start* Stop* Retry* ListBuildsForProject'),[app('codebuild','project/'),app('codebuild','build/')]),
    deny('codebuild:*','*',{Bool:{'codebuild:environment.privilegedMode':'true'}}),
    outside(ops('states','Publish* Create* Update* Delete* Start* Stop* Tag* Untag* Describe* Get*'),
      ['stateMachine:','execution:','activity:'].map(path=>app('states',path))),
    outside(ops('events','Describe* Create* Delete* Put* Update* Tag* Untag* Remove* Enable* Disable* ListTargetsByRule'),
      ['rule/','event-bus/','archive/','replay/'].map(path=>app('events',path))),
    outside(ops('cloudwatch','*Alarm* *Dashboard* TagResource UntagResource'),
      [app('cloudwatch','alarm:'),'arn:aws:cloudwatch::'+account+':dashboard/'+prefix+'*']),
    ...allKeys(tags,'Resource','apigateway:*',['arn:aws:apigateway:'+region+'::/apis/*','arn:aws:apigateway:'+region+'::/restapis/*']),
    ...allKeys(tags,'Request','apigateway:POST',['arn:aws:apigateway:'+region+'::/apis','arn:aws:apigateway:'+region+'::/restapis']),
    outside(['athena:TagResource','athena:UntagResource'],app('athena','workgroup/'),wrong('aws:ResourceTag/factory:s',scope)),
    deny(['athena:UpdateWorkGroup','athena:DeleteWorkGroup'],'*',wrong('aws:ResourceTag/factory:s',scope)),
    deny('events:PutTargets','*',{'ForAnyValue:ArnNotLike':{'events:TargetArn':[fn,app('sqs'),app('sns'),app('states','stateMachine:')]}}),
    deny('ec2:*','*',mismatch('ec2:Region',region)),
    deny(ops('ec2','Delete* Modify* Terminate* StartInstances StopInstances RebootInstances Revoke* Replace* Attach* Detach* Associate* Disassociate* CreateRoute'),
      '*',wrong('aws:ResourceTag/perottino:purpose','project-workload')),
    // New child request tags cannot authorize changes to the existing parent.
    deny(ops('ec2','CreateSecurityGroup CreateRouteTable CreateSubnet'),local('ec2','vpc/*'),wrong('aws:ResourceTag/factory:s',scope)),
    deny(ops('ec2','AuthorizeSecurityGroupIngress AuthorizeSecurityGroupEgress RunInstances'),
      [local('ec2','security-group/*'),local('ec2','subnet/*')],wrong('aws:ResourceTag/factory:s',scope)),
    deny('ec2:CreateTags','*',{Null:{'ec2:CreateAction':'true','aws:ResourceTag/factory:s':'true'}}),
    deny(['ec2:DeleteTags','ec2:CreateTags'],'*',{'ForAnyValue:StringEqualsIgnoreCase':{'aws:TagKeys':['perottino:protected']}}),
    outside(ops('elasticloadbalancing','Create* Delete* Modify* Add* Remove* Set* Register* Deregister*'),local('elasticloadbalancing','*/'+elb+'*')),
    outside(ops('rds','DescribeDBInstances DescribeDBClusters DescribeDBLogFiles Enable* Disable* Create* Modify* Delete* Add* Remove* Stop* Start* Restore*'),local('rds','*:'+db+'*')),
    deny(change,'*',{'ForAnyValue:StringEquals':{'route53:ChangeResourceRecordSetsRecordTypes':['NS','SOA','DS']}}),
    deny('ssm:GetParametersByPath'),
    deny(['ssm:StartSession','ssm:SendCommand','ssm:StartAutomationExecution']),
    deny('ssm:*','*',{Null:{'aws:ResourceTag/factory:s':'true','aws:RequestTag/factory:s':'true'}}),
    deny('ssm:PutParameter','*',{StringEquals:{'ssm:Overwrite':'true'},Null:{'aws:ResourceTag/factory:s':'true'}}),
    ...allKeys(tags,'Resource', ['ssm:GetParameter*','ssm:DeleteParameter*','ssm:RemoveTagsFromResource',
      'elasticfilesystem-endpoint:ClientMount','rds-db:connect','appsync:DeleteGraphqlApi']),
    deny('appsync:CreateGraphqlApi','*',{Null:{'aws:ResourceTag/factory:s':'true'}}),
    deny('apigateway:*','arn:aws:apigateway:'+region+'::/domainnames*'),
    ...allKeys(tags,'Resource',ops('elasticloadbalancing','CreateListener CreateRule Modify* Delete* RegisterTargets DeregisterTargets')),
    deny('ec2:RunInstances','arn:aws:ec2:'+region+'::image/*',{Bool:{'ec2:Public':'false'}}),
    deny('ec2:RunInstances',['instance/*','volume/*','network-interface/*'].map(p=>local('ec2',p)),wrong('aws:RequestTag/factory:s',scope)),
    deny(['ec2:CreateVpc','ec2:CreateInternetGateway','ec2:CreateSecurityGroup','ec2:CreateRouteTable','ec2:CreateSubnet','ec2:AuthorizeSecurityGroupIngress','ec2:AuthorizeSecurityGroupEgress'],'*',
      {Null:{'aws:ResourceTag/perottino:purpose':'true','aws:RequestTag/perottino:purpose':'true'}}),
    ...Object.entries({'s3:LocationConstraint':region,'s3:x-amz-acl':'private','s3:x-amz-object-ownership':'BucketOwnerEnforced'})
      .map(([k,v])=>deny('s3:CreateBucket','*',mismatch(k,v))),
    ...['full-control','read','read-acp','write','write-acp'].map(k=>deny('s3:CreateBucket','*',present('s3:x-amz-grant-'+k))),
    deny(['s3:PutBucketPolicy','s3:DeleteBucketPolicy','s3:PutBucketWebsite','s3:DeleteBucketWebsite'],'*',wrong('s3:ResourceAccount',account)),
    deny('bedrock-agentcore:*Browser*','arn:aws:bedrock-agentcore:'+region+':aws:browser/aws.browser.v1'),
    ...allKeys(tags,'Resource',ops('elasticfilesystem','Update* Delete* Modify* Put* Client* CreateAccessPoint CreateMountTarget')),
    deny('elasticfilesystem:TagResource','*',{Null:{'elasticfilesystem:CreateAction':'true','aws:ResourceTag/factory:s':'true'}}),
    // Request tags cannot stand in for stored ownership on existing data.
    // Use the native service checks for untaggable children and reads.
    deny(['kinesis:PutRecords','kinesis:GetRecords','kinesis:MergeShards','s3vectors:QueryVectors','s3vectors:PutVectors',
      's3vectors:DeleteIndex','s3vectors:PutVectorBucketDefaultIndexMode','dynamodb:PartiQLSelect','dynamodb:GetRecords',
      'dynamodb:CreateBackup','dynamodb:SearchVectors','cloudwatch:DisableAlarmActions','cloudwatch:DescribeAlarms',
      'cloudwatch:DeleteDashboards','sqs:StartMessageMoveTask','sns:Unsubscribe','logs:StartQuery','logs:GetQueryResults'],
      '*',wrong('aws:ResourceTag/factory:s',scope)),
    // Guard platform and account operations that cannot be scoped by a project ARN.
    deny(['ecs:PutAccountSetting*','ecs:DeleteAccountSetting','ecs:PutClusterCapacityProviders',
      'ecr:*Registry*','ecr:*Replication*','cloudformation:*StackSet*','logs:*AccountPolicy','logs:*ResourcePolicy',
      'bedrock:*ModelInvocationLogging*','bedrock:*ModelAccess*','bedrock:*Marketplace*']),
  ];
  const edge={...tags,'perottino:edge-domain':projectDns?.domain};
  if(projectDns?.protectedRecords)statements.push(
    ...allKeys(edge,'Resource',['cloudfront:UpdateDistribution','cloudfront:DeleteDistribution','cloudfront:CreateInvalidation']),
    ...allKeys(edge,'Request',['cloudfront:CreateDistribution','cloudfront:TagResource']),
    deny('cloudfront:*','*',mismatch('aws:ResourceTag/perottino:edge-domain',edge['perottino:edge-domain'])));
  else statements.push(deny(ops('cloudfront','CreateDistribution* Delete* Update* Tag* Untag*')));
  if (projectDns) statements.push(...allKeys(edge,'Resource',ops('cloudfront','GetDistribution* CreateInvalidation GetInvalidation')));
  if (permissionsBoundaryArn) {
    rolePolicies({account,scope,boundaryArn:permissionsBoundaryArn,policyArn});
    statements.push(deny(['iam:CreateRole',...managed],'*',{ArnNotEquals:{'iam:PermissionsBoundary':permissionsBoundaryArn}}),
      deny(['iam:AttachRolePolicy','iam:DetachRolePolicy'],'*',{ArnNotEquals:{'iam:PolicyARN':policyArn}}));
  } else statements.push(deny(lifecycle));
  return statements;
}
