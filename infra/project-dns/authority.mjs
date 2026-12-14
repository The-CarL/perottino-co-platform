// Separate DNS bootstrap role. Only a DNS operator can install this stack.
// No modification of a shared permissions boundary or the parent hosted zone.
import { infrastructureNames } from '../naming.mjs';

export function dnsAuthority({ account, region, scope, domain }, zone = { Ref: 'Zone' }) {
  const names = infrastructureNames(scope, { factoryScopedNames: true });
  const path = '/factory/' + scope + '/dns/';
  const roleName = names.name('dns');
  const roleArn = 'arn:aws:iam::' + account + ':role' + path + roleName;
  const policyName = names.name('application-dns-only');
  const policyArn = 'arn:aws:iam::' + account + ':policy' + path + policyName;
  const stackArn = 'arn:aws:cloudformation:' + region + ':' + account + ':stack/' + names.name('work') + '-dns-*/*';
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) || roleName.length > 64 ||
    !/^apps\.[a-z0-9.-]+$/.test(domain) || (typeof zone === 'string' && !/^Z[A-Z0-9]{1,31}$/.test(zone))) {
    throw new Error('Invalid application DNS operator target.');
  }
  const arn = 'arn:aws:route53:::hostedzone/';
  const resource = typeof zone === 'string' ? arn + zone : { 'Fn::Join': ['', [arn, zone]] };
  const namesKey = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
  const typesKey = 'route53:ChangeResourceRecordSetsRecordTypes';
  const trust = { Version: '2012-10-17', Statement: [{
    Effect: 'Allow', Principal: { Service: 'cloudformation.amazonaws.com' }, Action: 'sts:AssumeRole',
    // Ordinary stack operations do not guarantee the same source context as
    // StackSets. The caller policy must independently bind RoleARN and stack ARN.
    Condition: { StringEqualsIfExists: { 'aws:SourceAccount': account }, ArnLikeIfExists: { 'aws:SourceArn': stackArn } },
  }] };
  const policy = { Version: '2012-10-17', Statement: [
    { Effect: 'Allow', Action: ['route53:GetHostedZone', 'route53:ListResourceRecordSets'], Resource: resource },
    { Effect: 'Allow', Action: 'route53:GetChange', Resource: 'arn:aws:route53:::change/*' },
    { Effect: 'Allow', Action: 'route53:ChangeResourceRecordSets', Resource: resource, Condition: {
      'ForAllValues:StringLike': { [namesKey]: '*.' + domain },
      // Exclude the wildcard escape, other escaped names and certificate validation labels.
      'ForAllValues:StringNotLike': { [namesKey]: ['*\\*', '_*'] },
      'ForAllValues:StringEquals': { [typesKey]: ['A', 'AAAA', 'CNAME', 'TXT', 'CAA'] },
      Null: { [namesKey]: 'false', [typesKey]: 'false' },
    } },
  ] };
  return { path, roleName, policyName, roleArn, policyArn, stackArn, policy, trust };
}

export function authorityResources(target, tags) {
  const { path, roleName, policyName, policy, trust } = dnsAuthority(target);
  const ceiling = { Ref: 'ApplicationDnsPermissions' };
  return {
    ApplicationDnsPermissions: { Type: 'AWS::IAM::ManagedPolicy', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
      Properties: { Path: path, ManagedPolicyName: policyName, Description: 'One child zone for employee application names',
        PolicyDocument: policy } },
    ApplicationDnsRole: { Type: 'AWS::IAM::Role', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
      Properties: { Path: path, RoleName: roleName, Tags: tags, AssumeRolePolicyDocument: trust,
        PermissionsBoundary: ceiling, ManagedPolicyArns: [ceiling] } },
  };
}

