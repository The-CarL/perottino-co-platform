// Private release inputs contain exact identifiers, never customer data or secrets.
// No worker can add itself to the protected inventory or remove an entry.
export const protectedTag = 'perottino:protected';
const deny = (Action, Resource, Condition) => ({ Effect:'Deny', Action, Resource, ...(Condition && {Condition}) });

export function protectedResources({account,region,protectedResourceArns=[]}) {
  if (!Array.isArray(protectedResourceArns) || new Set(protectedResourceArns).size!==protectedResourceArns.length)
    throw new Error('Use a distinct list of protectedResourceArns.');
  const targets=new Set();
  for (const arn of protectedResourceArns) {
    if (typeof arn!=='string' || !/^arn:aws:[a-z0-9-]+:[a-z0-9-]*:[0-9]*:[A-Za-z0-9_./+=,@:-]+$/.test(arn) ||
        arn.length>2048 || arn.endsWith(':') || arn.endsWith('/'))
      throw new Error('Expected an exact protected resource ARN without wildcards.');
    const [, ,svc,loc,owner,...rest]=arn.split(':');
    const resource=rest.join(':');
    const global=['iam','cloudfront','route53','s3'].includes(svc) || (svc==='cloudwatch' && resource.startsWith('dashboard/'));
    const anonymous=['s3','route53','apigateway'].includes(svc);
    if (loc!==(global?'':region) || owner!==(anonymous?'':account) ||
        (svc==='s3' && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(resource)) ||
        (svc==='route53' && !/^hostedzone\/Z[A-Z0-9]+$/.test(resource)) ||
        (svc==='apigateway' && !/^\/(restapis|apis)\/[a-z0-9]+$/.test(resource)))
      throw new Error('Protected resource ARN has an invalid owner, region or resource.');
    targets.add(arn);
    if (['s3','dynamodb','apigateway'].includes(svc) || (svc==='cloudformation' && /^stack\/[^/]+$/.test(resource)))
      targets.add(arn+'/*');
    if (['lambda','logs'].includes(svc)) targets.add(arn+':*');
    if (svc==='ecs' && resource.startsWith('cluster/')) {
      if (!/^cluster\/[a-zA-Z0-9_-]{1,255}$/.test(resource))
        throw new Error('Invalid protected ECS cluster ARN.');
      for (const kind of ['service','task','service-deployment','service-revision','task-set','container-instance'])
        targets.add(arn.replace(':cluster/',':'+kind+'/')+'/*');
    }
  }
  return [...targets].sort();
}

// An explicit deny wins even when another attached document allows the
// operation. Split large inventories along the resource axis only.
export function existingGuards(options, grants) {
  let targets=protectedResources(options);
  if (grants) {
    // Application policies have narrow data grants. Include only overlapping
    // resource families to keep unrelated account inventory off runtime roles.
    const patterns=grants.filter(s=>s.Effect==='Allow').flatMap(s=>s.Resource).filter(v=>v!=='*');
    const stem=value=>value.split(/[?*]/,1)[0];
    targets=targets.filter(arn=>patterns.some(pattern=>arn.startsWith(stem(pattern))||pattern.startsWith(stem(arn))));
  }
  const rules=[deny('*','*',{StringEqualsIgnoreCase:{['aws:ResourceTag/'+protectedTag]:'true'}})];
  // These two stored tags identify the owning installation. Do not let a
  // reserved-name fallback override conflicting ownership on existing data.
  if (!grants) for (const tag of ['factory:s','perottino:assessment']) {
    const key='aws:ResourceTag/'+tag;
    rules.push(deny('*','*',{Null:{[key]:'false'},StringNotEquals:{[key]:options.scope}}));
  }
  // RunTask authorizes against the revision ARN even when it places work
  // on an existing cluster. Also protect the referenced target explicitly.
  if (!grants) {
    const clusters=targets.filter(t=>t.startsWith('arn:aws:ecs:') && t.includes(':cluster/'));
    for (let i=0; i<clusters.length;) {
      const batch=[];
      do { batch.push(clusters[i++]); }
      while (i<clusters.length && JSON.stringify(batch).length+clusters[i].length<5700);
      rules.push(deny('ecs:*','*',{ArnEquals:{'ecs:cluster':batch}}));
    }
  }
  // Give each chunk its own Sid so the general grant packer cannot merge
  // matching conditions back into a single oversized Resource list.
  const emit = resources => rules.push({ Sid:'ProtectedResources'+rules.length, ...deny('*',resources) });
  let resources=[];
  for (const arn of targets) {
    if (JSON.stringify([...resources,arn]).length>5900) {
      emit(resources);
      resources=[];
    }
    resources.push(arn);
  }
  if (resources.length) emit(resources);
  return rules;
}

export function platformGuards({account,region,scope},names) {
  const arn=(svc,path)=>'arn:aws:'+svc+':'+region+':'+account+':'+path;
  const clusters=[...new Set([names.name('employees'),'factory-'+scope+'-r-employees'])];
  const workers=[...new Set([names.name('employee-worker'),'factory-'+scope+'-r-worker'])];
  return [
    deny(['iam:CreateUser','iam:*AccessKey*','iam:*LoginProfile*','iam:*PolicyVersion',
      'iam:CreatePolicy','iam:DeletePolicy','iam:PutRolePolicy','iam:DeleteRolePolicy',
      'iam:UpdateAssumeRolePolicy','iam:*RolePermissionsBoundary','iam:*ServiceLinkedRole',
      'sts:AssumeRole*','organizations:*','account:*','sso:*','identitystore:*','route53domains:*'], '*'),
    deny('ecs:*', [
      ...clusters.flatMap(cluster=>['cluster/'+cluster,'service/'+cluster+'/*','task/'+cluster+'/*',
        'service-deployment/'+cluster+'/*','service-revision/'+cluster+'/*'].map(path=>arn('ecs',path))),
      ...workers.map(worker=>arn('ecs','task-definition/'+worker+':*')),
    ]),
    // RunTask authorizes against the application revision, not the target cluster.
    deny(['ecs:RunTask','ecs:StartTask','ecs:CreateService','ecs:UpdateService'],'*',
      {ArnEquals:{'ecs:cluster':clusters.map(c=>arn('ecs','cluster/'+c))}}),
    deny('*',[arn('secretsmanager','secret:/factory/'+scope+'/payment-methods/*'),
      arn('logs','log-group:/factory/'+scope+'/events*'),arn('logs','log-group:/'+names.label('company-activity')+'*')]),
    // A new Allow cannot remove ownership or change protected tags in place.
    deny('*','*',{'ForAnyValue:StringEqualsIgnoreCase':{'aws:TagKeys':protectedTag}}),
  ];
}
