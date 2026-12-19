import {assertCertificateArn} from './project-edge.mjs';
import {siteBindings} from './project-dns/sites.mjs';
import {dnsAuthority} from './project-dns/authority.mjs';
import {nativeDnsAccess} from './project-dns/native.mjs';
export {verifyNativeDns} from './project-dns/native.mjs';
/** The operator owns delegation. Installation-reserved names can use Route 53 directly. */
export function projectDnsAccess({account, region, prefix, scope, tags, projectDns}) {
  if (projectDns === undefined) return {env:{}, statements:[]};
  const {domain, zoneId, certificateArn, sites} = projectDns ?? {};
  if (!/^apps\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
      domain.length > 251 || !/^Z[A-Z0-9]{5,32}$/.test(zoneId) ||
      typeof zoneId !== 'string' || typeof domain !== 'string' ||
      Object.keys(projectDns).some(k=>!['domain','zoneId','certificateArn','sites','nativeRecords','protectedRecords'].includes(k))) {
    throw new Error('Supply the verified apps subdomain, its delegated hosted zone ID and an optional certificate ARN.');
  }
  if (certificateArn !== undefined) assertCertificateArn(account, certificateArn);
  const {roleArn:role,stackArn:stack} = dnsAuthority({account,region,scope,domain}, zoneId);
  if(prefix!=='factory-'+scope+'-r-work-') throw new Error('DNS requires a factory workload namespace.');
  const publisher = sites === undefined ? undefined : siteBindings({account,region,scope,certificateArn,sites});
  const native = nativeDnsAccess({account,region,scope,projectDns});
  if (projectDns.nativeRecords && publisher?.mappings.some(({host}) =>
      !host.startsWith(native.env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX) && !projectDns.nativeRecords.createOnly?.includes(host))) {
    throw new Error('Each mapped HTTPS host outside the native record prefix requires a createOnly DNS label.');
  }
  const base = prefix+'dns-';
  const required = Object.fromEntries(Object.entries(tags).map(([k,v])=>['aws:RequestTag/'+k,v]));
  const roleCondition={'cloudformation:RoleArn':role};
  const env={...native.env,PEROTTINO_PROJECT_DOMAIN:domain,PEROTTINO_PROJECT_ZONE_ID:zoneId,
    ...(certificateArn === undefined ? {} : {PEROTTINO_PROJECT_CERTIFICATE_ARN:certificateArn}),
    ...(publisher && {PEROTTINO_PROJECT_HTTPS_PUBLISHER_ARN:publisher.arn,
      PEROTTINO_PROJECT_HTTPS_SITES:JSON.stringify(publisher.mappings)})};
  const statements=[
    ...(publisher ? [{Effect:'Allow',Action:'lambda:InvokeFunction',Resource:publisher.arn}] : []),
    {Effect:'Allow',Action:['route53:GetHostedZone','route53:ListResourceRecordSets'],
      Resource:'arn:aws:route53:::hostedzone/'+zoneId},
  ];
  if (projectDns.nativeRecords || projectDns.protectedRecords !== undefined) {
    // Never retain the wider pass-role grant on installations with direct
    // DNS. CloudFormation remembers a service role even when RoleARN is omitted.
    return {domain,env,statements:[...statements,...native.statements,
      {Effect:'Deny',Action:['cloudformation:CreateStack','cloudformation:UpdateStack','cloudformation:DeleteStack',
        'cloudformation:ContinueUpdateRollback','cloudformation:CreateChangeSet','cloudformation:ExecuteChangeSet'],Resource:stack},
    ]};
  }
  return {domain,env:{...env,PEROTTINO_PROJECT_DNS_ROLE_ARN:role,PEROTTINO_PROJECT_DNS_STACK_PREFIX:base},statements:[
    ...statements,
    // CloudFormation remembers its service role. Prevent an update without
    // RoleARN from falling back to the default project-stack grant.
    {Effect:'Deny',Action:['cloudformation:CreateStack','cloudformation:UpdateStack','cloudformation:DeleteStack',
      'cloudformation:ContinueUpdateRollback'],Resource:stack,Condition:{StringNotEquals:roleCondition}},
    {Effect:'Deny',Action:['cloudformation:CreateChangeSet','cloudformation:ExecuteChangeSet'],Resource:stack},
    {Effect:'Allow',Action:'iam:PassRole',Resource:role,Condition:{StringEquals:{'iam:PassedToService':'cloudformation.amazonaws.com'}}},
    {Effect:'Allow',Action:['cloudformation:CreateStack','cloudformation:UpdateStack'],Resource:stack,
      Condition:{StringEquals:{...required,...roleCondition},
        'ForAllValues:StringEquals':{'cloudformation:ResourceTypes':'AWS::Route53::RecordSet'},
        Null:{'cloudformation:ResourceTypes':'false'}}},
    {Effect:'Allow',Action:['cloudformation:DeleteStack','cloudformation:ContinueUpdateRollback'],Resource:stack,
      Condition:{StringEquals:roleCondition}},
  ]};
}
