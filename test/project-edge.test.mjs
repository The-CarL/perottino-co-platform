import assert from 'node:assert/strict';
import test from 'node:test';
import provenance from '../infra/example-provenance.json' with { type: 'json' };
import { projectEdgeStatements, projectEdgeTemplate } from '../infra/project-edge.mjs';

const scope = provenance.tags['factory:project-id'] + '-' + provenance.tags['factory:environment'];
const account = '111111111111', domain = 'apps.example.org';
const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const sites = [
  { host: 'game', origin: 'abcdefg.lambda-url.us-east-1.on.aws' },
  { host: 'api', origin: 'abcdefg.execute-api.us-east-1.amazonaws.com', stage: 'live' },
];
const config = { account, region: 'us-east-1', scope, domain, tags, zoneId: 'Z1111111111', sites };
const grants = projectEdgeStatements(config);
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
  assert.equal(grants.length, 2);
  const expected = Object.fromEntries(Object.entries(tagged).map(([k, v]) => ['aws:ResourceTag/' + k, v]));
  for (const s of grants) {
    assert.equal(s.Effect, 'Allow');
    assert.deepEqual(s.Condition, { StringEquals: expected });
  }
  const [distributions, certificates] = grants;
  assert.equal(distributions.Resource, 'arn:aws:cloudfront::' + account + ':distribution/*');
  assert.ok(distributions.Action.includes('cloudfront:CreateInvalidation'));
  for (const a of distributions.Action) assert.match(a, /^cloudfront:(GetDistribution(Config)?|ListTagsForResource|CreateInvalidation|GetInvalidation|ListInvalidations)$/);
  assert.equal(certificates.Resource, 'arn:aws:acm:us-east-1:' + account + ':certificate/*');
  assert.deepEqual(certificates.Action, ['acm:DescribeCertificate', 'acm:ListTagsForCertificate']);
});

test('operator template validates the wildcard in the delegated zone and exposes only the requested HTTPS apps', () => {
  const { Resources, Outputs } = projectEdgeTemplate(config, provenance);
  const wildcard = '*.' + domain;
  assert.equal(Resources.Certificate.Type, 'AWS::CertificateManager::Certificate');
  const certificate = Resources.Certificate.Properties;
  assert.equal(certificate.DomainName, wildcard);
  assert.equal(certificate.ValidationMethod, 'DNS');
  assert.deepEqual(certificate.DomainValidationOptions, [{ DomainName: wildcard, HostedZoneId: config.zoneId }]);
  assert.equal(Object.keys(Resources).length, 3);
  for (const [id, resource] of Object.entries(Resources)) {
    const stored = Object.fromEntries(resource.Properties.Tags.map(t => [t.Key, t.Value]));
    for (const [key, value] of Object.entries(tagged)) assert.equal(stored[key], value);
    assert.equal(stored['factory:source-commit'], provenance.tags['factory:source-commit']);
    if (id === 'Certificate') continue;
    assert.equal(resource.Type, 'AWS::CloudFront::Distribution');
    const d = resource.Properties.DistributionConfig;
    const site = sites.find(s => s.origin === d.Origins[0].DomainName);
    assert.deepEqual(d.Aliases, [site.host + '.' + domain]);
    assert.equal(d.Origins.length, 1);
    assert.equal(d.Origins[0].OriginPath, site.stage && '/' + site.stage);
    assert.deepEqual(d.Origins[0].CustomOriginConfig, { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] });
    assert.deepEqual(d.ViewerCertificate.AcmCertificateArn, { Ref: 'Certificate' });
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
