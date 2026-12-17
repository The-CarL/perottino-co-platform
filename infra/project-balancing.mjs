import { projectBalancerPrefix } from '../src/project-balancer-prefix.mjs';

export { projectBalancerPrefix };

export function projectBalancingStatements({ account, region, scope, prefix, tags }) {
  const name = projectBalancerPrefix({ account, region, scope, prefix });
  if (tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload' || Object.keys(tags).length !== 3) {
    throw new Error('Invalid project load balancer ownership');
  }

  const arn = path => 'arn:aws:elasticloadbalancing:' + region + ':' + account + ':' + path + '/' + name + '*/*';
  const balancers = [arn('loadbalancer/app'), arn('loadbalancer/net')];
  const listeners = [arn('listener/app'), arn('listener/net')];
  const groups = arn('targetgroup');
  // Both listener and listener-rule ARNs embed the parent load balancer's
  // name. Keep the two permitted types and the full name prefix explicit.
  const all = [...balancers, arn('listener*/app'), arn('listener*/net'), groups];
  const keyed = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
  const request = keyed('Request'), owned = keyed('Resource');
  const allow = (operations, Resource, Condition) => ({
    Effect: 'Allow', Action: operations.map(op => 'elasticloadbalancing:' + op), Resource, Condition,
  });
  const create = ['CreateLoadBalancer', 'CreateTargetGroup'];
  const children = ['CreateListener', 'CreateRule'];
  return [
    // ELBv2 metadata and target health have no resource-level read permission.
    allow(['DescribeAccountLimits', 'DescribeCapacityReservation', 'DescribeListenerAttributes',
      'DescribeListenerCertificates', 'DescribeListeners', 'DescribeLoadBalancerAttributes', 'DescribeLoadBalancers',
      'DescribeRules', 'DescribeSSLPolicies', 'DescribeTags', 'DescribeTargetGroupAttributes', 'DescribeTargetGroups',
      'DescribeTargetHealth'], '*', { StringEquals: { 'aws:RequestedRegion': region } }),

    allow(create, [...balancers, groups], { StringEquals: request }),
    // CreateListener is authorized on its load balancer, CreateRule on its
    // listener. Require the parent's existing tags AND the child's new tags.
    allow(children, [...balancers, ...listeners], { StringEquals: { ...owned, ...request } }),
    // The creation actions above already require the request tags. The
    // service supplies CreateAction only for the additional tagging check.
    allow(['AddTags'], all, { StringEquals: { 'elasticloadbalancing:CreateAction': [...create, ...children] } }),
    allow(['AddTags', 'RemoveTags'], all, {
      StringEquals: owned, Null: { 'aws:TagKeys': 'false' },
      'ForAllValues:StringNotEqualsIgnoreCase': { 'aws:TagKeys': Object.keys(tags) },
    }),

    // IAM checks the ELB resource being changed. ELB does not evaluate owner
    // tags on subnet, security group, certificate or target references.
    allow(['ModifyLoadBalancerAttributes', 'SetIpAddressType', 'SetSecurityGroups', 'SetSubnets', 'DeleteLoadBalancer',
      'ModifyListener', 'ModifyListenerAttributes', 'AddListenerCertificates', 'RemoveListenerCertificates', 'DeleteListener',
      'ModifyRule', 'SetRulePriorities', 'DeleteRule', 'ModifyTargetGroup', 'ModifyTargetGroupAttributes',
      'RegisterTargets', 'DeregisterTargets', 'DeleteTargetGroup'], all, { StringEquals: owned }),
  ];
}
