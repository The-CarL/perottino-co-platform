import resourceNames from './employee-resource-names.json' with { type:'json' };

// An employee tag must never let a second Allow bypass these services' project
// names. Their native service:* rules still cover the reserved resources.
const reserved = {
  ecr:'repository/',dynamodb:'table/',sqs:'',kinesis:'stream/',s3vectors:'bucket/',
};

export function namespaceGuards({account,region,prefix}) {
  return Object.entries(reserved).map(([service,path])=>({
    Effect:'Deny',Action:service+':*',
    NotResource:'arn:aws:'+service+':'+region+':'+account+':'+path+prefix+'*',
    // Discovery and GetAuthorizationToken authorize against * without a resource tag.
    Condition:{Null:{'aws:ResourceTag/factory:s':'false'}},
  }));
}

// General employee authority is based on stored ownership. Request tags alone
// can also mean "tag this existing object", and never prove ownership.
const specialized = [
  // Account, delegated identities, policy writing, credential and billing controls.
  'iam','sts','organizations','account','sso','sso-directory','identitystore','rolesanywhere',
  'kms','secretsmanager','ssm','ssm-guiconnect','ssm-contacts','ec2-instance-connect',
  'cloudtrail','config','guardduty','securityhub','access-analyzer','ram','resource-groups','tag',
  'servicecatalog','observabilityadmin','network-firewall','cloudhsm','ses','backup','billing','budgets','payments','tax','aws-portal','support',
  // DNS, certificates, network references and global namespaces.
  'route53','route53domains','route53resolver','cloudfront','acm','acm-pca','s3','s3express',
  'ec2','autoscaling','elasticloadbalancing','wafv2','cloudformation',
  // Placement, delegation, integration or data controls with stricter conditions.
  'ecs','cognito-idp','codebuild','lambda','events','logs','rds','elasticfilesystem','sns','states','cloudwatch',
  ...Object.keys(reserved),'appsync','apigateway','rds-db','elasticfilesystem-endpoint',
];

// AWS forbids a wildcard in the ARN service segment. Derive name scopes
// from the pinned service reference rather than adding individual API calls.
// Never infer a grant for an unknown ID, a parent resource, or a bare '*'.
export function namedWorkloads({account,region,prefix,tags}) {
  const paths = [];
  for (const [service,formats] of Object.entries(resourceNames)) {
    if (specialized.includes(service)) continue;
    if (!/^[a-z0-9-]+$/.test(service)) throw new Error('Invalid service namespace');
    for (const format of formats) {
      if (['sagemaker:training-plan/','athena:capacity-reservation/'].includes(service+':'+format)) continue;
      if (!/^(?:[a-zA-Z0-9_-]+[:/])?$/.test(format)) throw new Error('Invalid workload name format');
      paths.push('arn:aws:'+service+':'+region+':'+account+':'+format+prefix+'*');
    }
  }
  const tagKeys = kind => Object.fromEntries(Object.entries(tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));
  const rules=[];
  for(let i=0;i<paths.length;) {
    const Resource=[];
    while(i<paths.length && JSON.stringify([...Resource,paths[i]]).length<=5100) Resource.push(paths[i++]);
    if (!Resource.length) throw new Error('Invalid workload name length');
    rules.push({Sid:'EmployeeNamedWorkloads'+rules.length,Effect:'Allow',Action:'*',Resource,
      Condition:{StringEquals:{'aws:RequestedRegion':region,...tagKeys('Request')},
        StringEqualsIfExists:tagKeys('Resource')}});
  }
  return rules;
}

export function employeeOwnership({account,region,tags,scope}) {
  const map = kind => Object.fromEntries(Object.entries(tags).map(([k,v])=>['aws:'+kind+'Tag/'+k,v]));
  const owned = map('Resource'), request = map('Request');
  const path = 'arn:aws:ssm:'+region+':'+account+':parameter/factory/'+scope+'/projects/*';
  return [
    // NotAction is a complement. A new service with resource-tag support is
    // covered without adding its action names to the platform. Missing any key
    // fails closed, including services without an account or resource context.
    { Sid:'EmployeeOwnedResources', Effect:'Allow', NotAction:specialized.map(s=>s+':*'), Resource:'*',
      Condition:{StringEquals:{...owned,'aws:ResourceAccount':account,'aws:RequestedRegion':region}} },
    // Keep ownership immutable even on services we haven't named. Tag removal
    // supplies TagKeys without the corresponding RequestTag value.
    ...Object.keys(tags).map(k=>({Effect:'Deny',Action:'*',Resource:'*',Condition:{
      'ForAnyValue:StringEqualsIgnoreCase':{'aws:TagKeys':k},
      Null:{['aws:RequestTag/'+k]:'true'},
    }})),
    // Parameter Store tags can only be supplied to PutParameter on creation.
    // An overwrite must match existing tags. Avoid recursive path reads which
    // could expose a protected child via the parent.
    { Effect:'Allow',Action:'ssm:PutParameter',Resource:path,Condition:{
      StringEquals:request,StringEqualsIfExists:{'ssm:Overwrite':'false',...owned},
    } },
    { Effect:'Allow',Action:'ssm:AddTagsToResource',Resource:path,Condition:{
      StringEquals:request,StringEqualsIfExists:owned,
    } },
    { Effect:'Allow',Action:['ssm:PutParameter','ssm:GetParameter','ssm:GetParameters','ssm:GetParameterHistory',
      'ssm:DeleteParameter','ssm:DeleteParameters','ssm:ListTagsForResource','ssm:LabelParameterVersion',
      'ssm:UnlabelParameterVersion','ssm:AddTagsToResource','ssm:RemoveTagsFromResource'],
      Resource:path,Condition:{StringEquals:owned} },
  ];
}
