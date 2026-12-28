import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CachePolicy, OriginRequestPolicy, ResponseHeadersPolicy } from 'aws-cdk-lib/aws-cloudfront';
import { resourceTags } from './foundation.mjs';
import { infrastructureNames } from './naming.mjs';

const label = value => typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);

function ownership({ account, region, scope, tags, domain }) {
  if (typeof account !== 'string' || !/^\d{12}$/.test(account) ||
      typeof region !== 'string' || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      typeof domain !== 'string' || !domain.startsWith('apps.') || domain.length > 251 ||
      domain.split('.').length < 3 || !domain.split('.').every(label) ||
      tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload' || Object.keys(tags).length !== 3) {
    throw new Error('Invalid application edge scope');
  }
  infrastructureNames(scope);
  return { ...tags, 'perottino:edge-domain': domain };
}

function certificateTags(tags) {
  return { 'factory:s': tags['factory:s'], 'perottino:purpose': 'application-certificate',
    'perottino:edge-domain': tags['perottino:edge-domain'] };
}

export function assertCertificateArn(account, arn) {
  const prefix = 'arn:aws:acm:us-east-1:' + account + ':certificate/';
  if (typeof arn !== 'string' || !arn.startsWith(prefix) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(arn.slice(prefix.length))) {
    throw new Error('Supply the shared us-east-1 certificate ARN for this account');
  }
}

export function edgeTarget(config) {
  const tags = ownership(config);
  const names = infrastructureNames(config.scope, config);
  if (config.domain.length + 2 > 64 ||
      typeof config.zoneId !== 'string' || !/^Z[A-Z0-9]{5,32}$/.test(config.zoneId)) {
    throw new Error('Use the delegated child zone');
  }
  return { tags, names };
}

function templateTags(config, provenance, ids, tags) {
  const history = resourceTags(provenance, ids);
  if (history[ids[0]]['factory:s'] !== config.scope) throw new Error('Edge provenance belongs to another installation');
  return (id, name) => Object.entries({ ...history[id], ...tags, Name: name }).map(([Key, Value]) => ({ Key, Value }));
}

// Keep the shared certificate and its DNS validation independent of application
// lifetimes. No certificate key material is passed to the employees.
export function projectCertificateTemplate(config, provenance) {
  const { tags, names } = edgeTarget(config);
  if (config.region !== 'us-east-1') throw new Error('Provision the CloudFront certificate in us-east-1.');
  if (config.sites !== undefined || config.certificateArn !== undefined) throw new Error('Use a dedicated certificate configuration');
  const tagged = templateTags(config, provenance, ['Certificate'], certificateTags(tags));
  const wildcard = '*.' + config.domain;
  return {
    AWSTemplateFormatVersion: '2010-09-09', Description: 'Shared wildcard certificate for the delegated application zone',
    Resources: {
      Certificate: { Type: 'AWS::CertificateManager::Certificate', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
        Properties: {
          DomainName: wildcard, ValidationMethod: 'DNS', CertificateExport: 'DISABLED',
          CertificateTransparencyLoggingPreference: 'ENABLED',
          DomainValidationOptions: [{ DomainName: wildcard, HostedZoneId: config.zoneId }],
          Tags: tagged('Certificate', names.label('application-certificate')),
        } },
    },
    Outputs: { CertificateArn: { Value: { Ref: 'Certificate' } }, Domain: { Value: config.domain } },
  };
}

// CloudFront creates an ID and requires a separate TagResource permission.
// Every pre-existing distribution must be covered by the operator inventory
// before the tagged creation path can be staged. Keep ACM read-only.
export function projectEdgeStatements(options) {
  const { account, domain } = options;
  if (domain === undefined) return [];
  const tags = ownership(options);
  const owned = values => ({ StringEquals: Object.fromEntries(Object.entries(values)
    .map(([k, v]) => ['aws:ResourceTag/' + k, v])) });
  const statements = [
    { Effect: 'Allow', Resource: 'arn:aws:cloudfront::' + account + ':distribution/*', Condition: owned(tags),
      Action: ['cloudfront:GetDistribution', 'cloudfront:GetDistributionConfig', 'cloudfront:ListTagsForResource',
        'cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation', 'cloudfront:ListInvalidations'] },
  ];
  if (options.projectDns?.protectedRecords !== undefined) {
    const Resource = statements[0].Resource;
    const request = Object.fromEntries(Object.entries(tags).map(([k,v])=>['aws:RequestTag/'+k,v]));
    // CreateDistributionWithTags is the API. IAM checks CreateDistribution on
    // '*' and TagResource against the distribution, not a fictitious action.
    statements.push(
      {Effect:'Allow',Action:'cloudfront:CreateDistribution',Resource:'*',Condition:{StringEquals:request}},
      {Effect:'Allow',Action:'cloudfront:TagResource',Resource,Condition:{
        StringEquals:request,StringEqualsIfExists:owned(tags).StringEquals,
      }},
      {Effect:'Allow',Action:['cloudfront:UpdateDistribution','cloudfront:DeleteDistribution'],Resource,Condition:owned(tags)},
      {Effect:'Deny',Action:['cloudfront:AssociateAlias','cloudfront:UpdateDomainAssociation'],Resource:'*'},
      {Effect:'Deny',Action:'cloudfront:UntagResource',Resource,Condition:{
        'ForAnyValue:StringEqualsIgnoreCase':{'aws:TagKeys':Object.keys(tags)},
      }},
    );
  }
  const certificateArn = options.projectDns?.certificateArn;
  if (certificateArn !== undefined) {
    assertCertificateArn(account, certificateArn);
    statements.push({ Effect: 'Allow', Resource: certificateArn, Condition: owned(certificateTags(tags)),
      Action: ['acm:DescribeCertificate', 'acm:ListTagsForCertificate'] });
  }
  statements.push({ Effect: 'Allow', Action: 'acm:ListCertificates', Resource: '*',
    Condition: { StringEquals: { 'aws:RequestedRegion': options.region } } });
  return statements;
}

// The operator-fixed edge and the employee-switchable edge share a single
// origin, HTTPS-only policy and caching behavior.
export function edgeConfiguration({ name, alias, certificateArn, origin, stage, enabled }) {
  return {
    Comment: name, Aliases: [alias], Enabled: enabled, IPV6Enabled: true, PriceClass: 'PriceClass_100',
    ViewerCertificate: { AcmCertificateArn: certificateArn,
      MinimumProtocolVersion: 'TLSv1.2_2021', SslSupportMethod: 'sni-only' },
    Origins: [{ Id: 'app', DomainName: origin, ...(stage && { OriginPath: '/' + stage }),
      CustomOriginConfig: { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] } }],
    DefaultCacheBehavior: {
      TargetOriginId: 'app', ViewerProtocolPolicy: 'https-only', Compress: true,
      AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
      CachePolicyId: CachePolicy.CACHING_DISABLED.cachePolicyId,
      OriginRequestPolicyId: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER.originRequestPolicyId,
      ResponseHeadersPolicyId: ResponseHeadersPolicy.SECURITY_HEADERS.responseHeadersPolicyId,
    },
  };
}

// Optional operator stack. Confirm the delegated child zone and each public
// origin against the project inventory before staging. The employee creates
// the host CNAME from the distribution output once the origin passes checks.
export function projectEdgeTemplate(config, provenance) {
  const { domain, sites, certificateArn } = config;
  const { tags, names } = edgeTarget(config);
  assertCertificateArn(config.account, certificateArn);
  if (!Array.isArray(sites) || !sites.length || sites.length > 199) {
    throw new Error('Supply at least one approved public origin');
  }
  const labels = new Set();
  const origins = sites.map(({ host, origin, stage }) => {
    const api = typeof origin === 'string' && /^[a-z0-9]+\.execute-api\.([a-z0-9-]+)\.amazonaws\.com$/.exec(origin)?.[1] === config.region;
    const fn = typeof origin === 'string' && /^[a-z0-9]+\.lambda-url\.([a-z0-9-]+)\.on\.aws$/.exec(origin)?.[1] === config.region;
    if (!label(host) || labels.has(host) || !(api || fn) ||
        (stage !== undefined && (!api || typeof stage !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(stage)))) {
      throw new Error('Use unique host labels and a public Lambda URL or API Gateway hostname');
    }
    labels.add(host);
    const id = 'Distribution' + createHash('sha256').update(host).digest('hex').slice(0, 16);
    return { id, host, origin, stage };
  });
  const tagged = templateTags(config, provenance, origins.map(site => site.id), tags);
  const Resources = {}, Outputs = {};
  for (const { id, host, origin, stage } of origins) {
    const alias = host + '.' + domain;
    const name = names.label('application-edge') + '-' + host;
    Resources[id] = { Type: 'AWS::CloudFront::Distribution', Properties: {
      Tags: tagged(id, name),
      DistributionConfig: edgeConfiguration({ name, alias, certificateArn, origin, stage, enabled: true }),
    } };
    Outputs[id + 'Target'] = { Description: 'CNAME target for ' + alias, Value: { 'Fn::GetAtt': [id, 'DomainName'] } };
  }
  return { AWSTemplateFormatVersion: '2010-09-09', Description: 'HTTPS for approved application origins', Resources, Outputs };
}

if (import.meta.main) {
  if (process.argv.length !== 4) throw new Error('Usage: node infra/project-edge.mjs EDGE_CONFIG.json PROVENANCE.json');
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  const config = read(process.argv[2]);
  const template = config.sites === undefined ? projectCertificateTemplate : projectEdgeTemplate;
  console.log(JSON.stringify(template(config, read(process.argv[3]))));
}
