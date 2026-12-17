import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resourceTags } from '../foundation.mjs';
import { edgeConfiguration, edgeTarget } from '../project-edge.mjs';
import { siteBindings } from './sites.mjs';

// Installed by the DNS operator. This stack owns its distributions permanently.
// Only the origin DNS name and Enabled flag change during ordinary publication.
export function publisherTemplate(config, provenance) {
  const { names } = edgeTarget(config);
  const { account, scope, domain, certificateArn } = config;
  const { mappings, name, lambdaPrefix } = siteBindings(config);
  const sites = mappings.map(({ host, functionName }) => ({
    host, functionName, id: 'Distribution' + createHash('sha256').update(host).digest('hex').slice(0, 16),
  }));
  const history = resourceTags(provenance, ['Publisher', 'PublisherRole', 'PublisherLogs', ...sites.map(s => s.id)]);
  if (history.Publisher['factory:s'] !== scope) throw new Error('HTTPS provenance belongs to another installation');
  const tags = (id, Name) => Object.entries({ ...history[id], Name, 'perottino:purpose': 'application-https',
    'perottino:edge-domain': domain }).map(([Key, Value]) => ({ Key, Value }));
  const path = '/factory/' + scope + '/dns/';
  const resources = {};
  const placeholder = 'unpublished.invalid';
  for (const { host, id } of sites) {
    const label = names.label('application-https') + '-' + host;
    resources[id] = { Type: 'AWS::CloudFront::Distribution', Properties: {
      Tags: tags(id, label),
      DistributionConfig: edgeConfiguration({ name: label, alias: host + '.' + domain,
        certificateArn, origin: placeholder, enabled: false }),
    } };
  }
  resources.PublisherLogs = { Type: 'AWS::Logs::LogGroup', Properties: {
    LogGroupName: '/aws/lambda/' + name, RetentionInDays: 14, Tags: tags('PublisherLogs', names.label('app-https-logs')),
  } };
  resources.PublisherPermissions = { Type: 'AWS::IAM::ManagedPolicy', Properties: {
    Path: path, ManagedPolicyName: name, PolicyDocument: { Version: '2012-10-17', Statement: [
      { Effect: 'Allow', Action: ['cloudfront:GetDistribution', 'cloudfront:UpdateDistribution'],
        Resource: sites.map(({ id }) => ({ 'Fn::Join': ['', ['arn:aws:cloudfront::' + account + ':distribution/', { Ref: id }]] })) },
      { Effect: 'Allow', Action: ['lambda:GetFunctionUrlConfig', 'lambda:ListTags'],
        Resource: mappings.map(s => lambdaPrefix + s.functionName) },
      { Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: { 'Fn::GetAtt': ['PublisherLogs', 'Arn'] } },
    ] },
  } };
  const ceiling = { Ref: 'PublisherPermissions' };
  resources.PublisherRole = { Type: 'AWS::IAM::Role', Properties: {
    Path: path, RoleName: name, Tags: tags('PublisherRole', names.label('app-https-role')),
    PermissionsBoundary: ceiling, ManagedPolicyArns: [ceiling],
    AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [
      { Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: 'lambda.amazonaws.com' } },
    ] },
  } };
  resources.Publisher = { Type: 'AWS::Lambda::Function', Properties: {
    FunctionName: name, Runtime: 'nodejs22.x', Handler: 'index.handler', Timeout: 25, MemorySize: 256,
    Role: { 'Fn::GetAtt': ['PublisherRole', 'Arn'] }, Tags: tags('Publisher', names.label('app-https')),
    Code: { ZipFile: readFileSync(new URL('./publisher.cjs', import.meta.url), 'utf8') },
    Environment: { Variables: {
      ACCOUNT: account, REGION: config.region, DOMAIN: domain, SCOPE: scope, CERTIFICATE: certificateArn, PLACEHOLDER: placeholder,
      SITES: { 'Fn::Sub': JSON.stringify(sites.map(({ host, functionName, id }) => ({
        host, functionName, id: '${' + id + '}',
      }))) },
    } },
  } };
  return {
    AWSTemplateFormatVersion: '2010-09-09', Description: 'HTTPS publication for mapped application Lambda URLs',
    Resources: resources, Outputs: {
      PublisherArn: { Value: { 'Fn::GetAtt': ['Publisher', 'Arn'] } },
      ZoneId: { Value: config.zoneId }, Domain: { Value: domain }, Sites: { Value: JSON.stringify(mappings) },
    },
  };
}

if (import.meta.main) {
  if (process.argv.length !== 4) throw new Error('Usage: node infra/project-dns/publisher.mjs BINDINGS.json PROVENANCE.json');
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  console.log(JSON.stringify(publisherTemplate(read(process.argv[2]), read(process.argv[3]))));
}
