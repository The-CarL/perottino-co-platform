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

// CloudFront and ACM require a tag permission on an AWS-generated ID during
// creation. Neither has a create-only condition for that permission. Letting
// a worker tag unowned IDs would allow adoption of unrelated resources.
// UpdateDistribution can also change the entire alias set and certificate.
export function projectEdgeStatements(options) {
  const { account, domain } = options;
  if (domain === undefined) return [];
  const match = Object.fromEntries(Object.entries(ownership(options)).map(([k, v]) => ['aws:ResourceTag/' + k, v]));
  const Condition = { StringEquals: match };
  return [
    { Effect: 'Allow', Resource: 'arn:aws:cloudfront::' + account + ':distribution/*', Condition,
      Action: ['cloudfront:GetDistribution', 'cloudfront:GetDistributionConfig', 'cloudfront:ListTagsForResource',
        'cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation', 'cloudfront:ListInvalidations'] },
    { Effect: 'Allow', Resource: 'arn:aws:acm:us-east-1:' + account + ':certificate/*', Condition,
      Action: ['acm:DescribeCertificate', 'acm:ListTagsForCertificate'] },
  ];
}

// Optional operator stack. Confirm the delegated child zone and each public
// origin against the project inventory before staging. The employee creates
// the host CNAME from the distribution output once the origin passes checks.
export function projectEdgeTemplate(config, provenance) {
  const { scope, region, domain, zoneId, sites } = config;
  const tags = ownership(config);
  const names = infrastructureNames(scope, config);
  if (region !== 'us-east-1' || domain.length + 2 > 64 || typeof zoneId !== 'string' ||
      !/^Z[A-Z0-9]{1,31}$/.test(zoneId) || !Array.isArray(sites) || !sites.length || sites.length > 199) {
    throw new Error('Use us-east-1, the delegated child zone and at least one approved public origin');
  }
  const labels = new Set();
  const origins = sites.map(({ host, origin, stage }) => {
    const api = typeof origin === 'string' && /^[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com$/.test(origin);
    const fn = typeof origin === 'string' && /^[a-z0-9]+\.lambda-url\.us-east-1\.on\.aws$/.test(origin);
    if (!label(host) || labels.has(host) || !(api || fn) ||
        (stage !== undefined && (!api || typeof stage !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(stage)))) {
      throw new Error('Use unique host labels and a public Lambda URL or API Gateway hostname');
    }
    labels.add(host);
    const id = 'Distribution' + createHash('sha256').update(host).digest('hex').slice(0, 16);
    return { id, host, origin, stage };
  });
  const history = resourceTags(provenance, ['Certificate', ...origins.map(site => site.id)]);
  if (history.Certificate['factory:s'] !== scope) throw new Error('Edge provenance belongs to another installation');
  const tagged = (id, name) => Object.entries({ ...history[id], ...tags, Name: name })
    .map(([Key, Value]) => ({ Key, Value }));
  const wildcard = '*.' + domain;
  const Resources = {
    Certificate: { Type: 'AWS::CertificateManager::Certificate', Properties: {
      DomainName: wildcard, ValidationMethod: 'DNS', CertificateTransparencyLoggingPreference: 'ENABLED',
      DomainValidationOptions: [{ DomainName: wildcard, HostedZoneId: zoneId }],
      Tags: tagged('Certificate', names.label('application-certificate')),
    } },
  };
  const Outputs = { CertificateArn: { Value: { Ref: 'Certificate' } } };
  for (const { id, host, origin, stage } of origins) {
    const alias = host + '.' + domain;
    const name = names.label('application-edge') + '-' + host;
    Resources[id] = { Type: 'AWS::CloudFront::Distribution', Properties: {
      Tags: tagged(id, name),
      DistributionConfig: {
        Comment: name, Aliases: [alias], Enabled: true, IPV6Enabled: true, PriceClass: 'PriceClass_100',
        ViewerCertificate: { AcmCertificateArn: { Ref: 'Certificate' },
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
      },
    } };
    Outputs[id + 'Target'] = { Description: 'CNAME target for ' + alias, Value: { 'Fn::GetAtt': [id, 'DomainName'] } };
  }
  return { AWSTemplateFormatVersion: '2010-09-09', Description: 'HTTPS for approved application origins', Resources, Outputs };
}

if (import.meta.main) {
  if (process.argv.length !== 4) throw new Error('Usage: node infra/project-edge.mjs EDGE_CONFIG.json PROVENANCE.json');
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  console.log(JSON.stringify(projectEdgeTemplate(read(process.argv[2]), read(process.argv[3]))));
}
