import assert from 'node:assert/strict';
import test from 'node:test';
import { allows } from './project-lifecycle-iam.mjs';
import provenance from '../infra/example-provenance.json' with { type: 'json' };
import { projectCertificateTemplate, projectEdgeStatements, projectEdgeTemplate } from '../infra/project-edge.mjs';

const scope = provenance.tags['factory:project-id'] + '-' + provenance.tags['factory:environment'];
const account = '111111111111', domain = 'apps.example.org';
const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const sites = [
  { host: 'game', origin: 'abcdefg.lambda-url.us-east-1.on.aws' },
  { host: 'api', origin: 'abcdefg.execute-api.us-east-1.amazonaws.com', stage: 'live' },
];
const certificateConfig = { account, region: 'us-east-1', scope, domain, tags, zoneId: 'Z1111111111' };
const certificateArn = 'arn:aws:acm:us-east-1:' + account + ':certificate/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const config = { ...certificateConfig, sites, certificateArn };
const grants = projectEdgeStatements({ ...config, projectDns: { domain, zoneId: config.zoneId, certificateArn } });
const permanent = { 'factory:s': scope, 'perottino:purpose': 'application-certificate', 'perottino:edge-domain': domain };
const tagged = { ...tags, 'perottino:edge-domain': domain };

test('employee edge access requires an enrolled application domain and valid ownership', () => {
  assert.deepEqual(projectEdgeStatements({ ...config, domain: undefined }), []);
  for (const invalid of [{ account: '*' }, { region: '*' }, { scope: '*' }, { tags: {} },
    { tags: { ...tags, 'perottino:purpose': 'platform' } }, { domain: 'example.org' },
    { domain: 'apps.*.org' }, { domain: 'apps..example.org' }, { domain: 'apps.example.org/' }]) {
    assert.throws(() => projectEdgeStatements({ ...config, ...invalid }));
  }
});

test('workers can inspect approved endpoints and invalidate caches without claiming certificates or aliases', () => {
  assert.equal(grants.length, 3);
  for (const [s, required] of [[grants[0], tagged], [grants[1], permanent]]) {
    const expected = Object.fromEntries(Object.entries(required).map(([k, v]) => ['aws:ResourceTag/' + k, v]));
    assert.equal(s.Effect, 'Allow');
    assert.deepEqual(s.Condition, { StringEquals: expected });
  }
  const [distributions, certificates, discovery] = grants;
  assert.equal(distributions.Resource, 'arn:aws:cloudfront::' + account + ':distribution/*');
  assert.ok(distributions.Action.includes('cloudfront:CreateInvalidation'));
  for (const a of distributions.Action) assert.match(a, /^cloudfront:(GetDistribution(Config)?|ListTagsForResource|CreateInvalidation|GetInvalidation|ListInvalidations)$/);
  assert.deepEqual(projectEdgeStatements(certificateConfig), [distributions, discovery]);
  assert.deepEqual(discovery, { Effect:'Allow', Action:'acm:ListCertificates', Resource:'*',
    Condition:{ StringEquals:{ 'aws:RequestedRegion':config.region } } });
  assert.equal(certificates.Resource, certificateArn);
  assert.deepEqual(certificates.Action, ['acm:DescribeCertificate', 'acm:ListTagsForCertificate']);
});

test('workers cannot claim generated distribution or certificate IDs, replace aliases or export keys', () => {
  const keys = (kind, values) => Object.fromEntries(Object.entries(values).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
  const request = keys('Request', tagged);
  const context = { ...request, ...keys('Resource', tagged) };
  const dist = 'arn:aws:cloudfront::' + account + ':distribution/E123456';
  const cert = keys('Resource', permanent);
  assert.ok(allows(grants, 'cloudfront:CreateInvalidation', dist, context));
  assert.ok(!allows(grants, 'cloudfront:CreateInvalidation', dist, request));
  assert.ok(!allows(grants, 'cloudfront:CreateInvalidation', dist, { ...context, 'aws:ResourceTag/perottino:edge-domain':'other.test' }));
  assert.ok(allows(grants, 'acm:DescribeCertificate', certificateArn, cert));
  assert.ok(!allows(grants, 'acm:DescribeCertificate', certificateArn.replace('aaaa', 'bbbb'), cert));
  for (const [resource, operations] of [
    [dist, ['cloudfront:CreateDistributionWithTags','cloudfront:TagResource','cloudfront:UpdateDistribution',
      'cloudfront:AssociateAlias','cloudfront:DeleteDistribution']],
    [certificateArn, ['acm:RequestCertificate','acm:AddTagsToCertificate','acm:ExportCertificate','acm:DeleteCertificate']],
  ]) {
    for (const op of operations) for (const grant of [request, context, cert]) {
      assert.ok(!allows(grants, op, resource, grant));
      assert.ok(!allows(grants, op, '*', grant));
    }
  }
});

test('standalone wildcard is permanent, non-exportable and validated only in the delegated zone', () => {
  const { Resources, Outputs } = projectCertificateTemplate(certificateConfig, provenance);
  assert.deepEqual(Object.keys(Resources), ['Certificate']);
  assert.deepEqual(Outputs, { CertificateArn: { Value: { Ref: 'Certificate' } }, Domain: { Value: domain } });
  assert.equal(Resources.Certificate.DeletionPolicy, 'Retain');
  assert.equal(Resources.Certificate.UpdateReplacePolicy, 'Retain');
  const wildcard = '*.' + domain;
  assert.equal(Resources.Certificate.Type, 'AWS::CertificateManager::Certificate');
  const certificate = Resources.Certificate.Properties;
  assert.equal(certificate.DomainName, wildcard);
  assert.equal(certificate.ValidationMethod, 'DNS');
  assert.deepEqual(certificate.DomainValidationOptions, [{ DomainName: wildcard, HostedZoneId: config.zoneId }]);
  assert.equal(certificate.CertificateExport, 'DISABLED');
  assert.equal(certificate.SubjectAlternativeNames, undefined);
  const stored = Object.fromEntries(certificate.Tags.map(tag => [tag.Key, tag.Value]));
  for (const [key, value] of Object.entries({ ...provenance.tags, ...permanent })) assert.equal(stored[key], value);
  assert.equal(stored.Name, 'perottino-co-example-application-certificate');
  assert.equal(stored['perottino:assessment'], undefined);
  for (const invalid of [{ zoneId: '*' }, { region: 'eu-west-1' }, { sites }, { certificateArn },
    { domain: 'example.org' }, { domain: 'apps.*.org' }, { domain: 'apps.' + 'x'.repeat(60) + '.org' }]) {
    assert.throws(() => projectCertificateTemplate({ ...certificateConfig, ...invalid }, provenance));
  }
  assert.throws(() => projectCertificateTemplate(certificateConfig,
    { tags: { ...provenance.tags, 'factory:environment': 'other' } }), /another installation/);
});

test('distribution stacks reuse the issued certificate and expose only the requested HTTPS apps', () => {
  const { Resources, Outputs } = projectEdgeTemplate(config, provenance);
  assert.equal(Object.keys(Resources).length, sites.length);
  for (const [id, resource] of Object.entries(Resources)) {
    const stored = Object.fromEntries(resource.Properties.Tags.map(t => [t.Key, t.Value]));
    for (const [key, value] of Object.entries(tagged)) assert.equal(stored[key], value);
    assert.equal(stored['factory:source-commit'], provenance.tags['factory:source-commit']);
    assert.equal(resource.Type, 'AWS::CloudFront::Distribution');
    const d = resource.Properties.DistributionConfig;
    const site = sites.find(s => s.origin === d.Origins[0].DomainName);
    assert.deepEqual(d.Aliases, [site.host + '.' + domain]);
    assert.equal(d.Origins.length, 1);
    assert.equal(d.Origins[0].OriginPath, site.stage && '/' + site.stage);
    assert.deepEqual(d.Origins[0].CustomOriginConfig, { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] });
    assert.equal(d.ViewerCertificate.AcmCertificateArn, certificateArn);
    assert.equal(d.ViewerCertificate.MinimumProtocolVersion, 'TLSv1.2_2021');
    assert.equal(d.DefaultCacheBehavior.ViewerProtocolPolicy, 'https-only');
    assert.equal(d.DefaultCacheBehavior.CachePolicyId, '4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
    assert.equal(d.DefaultCacheBehavior.OriginRequestPolicyId, 'b689b0a8-53d0-40ab-baf2-68738e2966ac');
    assert.deepEqual(Outputs[id + 'Target'].Value, { 'Fn::GetAtt': [id, 'DomainName'] });
  }
  // Reordering inputs must not replace a distribution or change its target.
  assert.deepEqual(projectEdgeTemplate({ ...config, sites: sites.toReversed() }, provenance).Resources, Resources);
});

test('edge bootstrap rejects invalid zone, namespace, certificate region and non-application origins', () => {
  const site = sites[0];
  for (const invalid of [{ host: '*' }, { host: 'other.zone' }, { host: '' }, { host: '-game' },
    { origin: 'example.org' }, { origin: site.origin + '.example.org' }, { origin: 'https://' + site.origin },
    { origin: 'other.example.org@' + site.origin }, { origin: 'foo.lambda-url.eu-west-1.on.aws' },
    { stage: 'any' }, { ...sites[1], stage: '../other' }]) {
    assert.throws(() => projectEdgeTemplate({ ...config, sites: [{ ...site, ...invalid }] }, provenance));
  }
  for (const invalid of [{ zoneId: '*' }, { domain: 'example.org' }, { region: 'eu-west-1' },
    { sites: [] }, { sites: [site, site] }]) {
    assert.throws(() => projectEdgeTemplate({ ...config, ...invalid }, provenance));
  }
  assert.throws(() => projectEdgeTemplate(config,
    { tags: { ...provenance.tags, 'factory:environment': 'other' } }), /another installation/);
});

test('neither endpoint deployments nor employee grants can adopt foreign or wildcard ARNs', () => {
  assert.throws(() => projectEdgeTemplate({ ...config, certificateArn: undefined }, provenance));
  for (const arn of [null, '*', certificateArn.slice(0, -1), certificateArn.replace(account, '222222222222'),
    certificateArn.replace('us-east-1', 'eu-west-1'), certificateArn.replace(/\/.+$/, '/*')]) {
    assert.throws(() => projectEdgeTemplate({ ...config, certificateArn: arn }, provenance), /certificate ARN/);
    assert.throws(() => projectEdgeStatements({ ...config, projectDns: { certificateArn: arn } }), /certificate ARN/);
  }
});

test('a regional workload accepts same-region API and function origins and preserves the CloudFront certificate region', () => {
  const region = 'eu-west-1';
  const local = sites.map(site => ({...site,origin:site.origin.replace('us-east-1',region)}));
  const {Resources} = projectEdgeTemplate({...config,region,sites:local},provenance);
  assert.deepEqual(Object.values(Resources).map(r=>r.Properties.DistributionConfig.Origins[0].DomainName),
    local.map(site=>site.origin));
  assert.throws(()=>projectCertificateTemplate({...certificateConfig,region},provenance),/us-east-1/);
});
