import { projectBalancerPrefix } from '../src/project-balancer-prefix.mjs';

export { projectBalancerPrefix };

export function projectBalancingStatements({ account, region, scope, prefix, tags }) {
  const name = projectBalancerPrefix({ account, region, scope, prefix });
  if (tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload' || Object.keys(tags).length !== 3) {
    throw new Error('Invalid project load balancer ownership');
  }

  // Listener and rule ARNs embed the parent load balancer's name.
  const arn = path => 'arn:aws:elasticloadbalancing:' + region + ':' + account + ':' + path + '/' + name + '*/*';
  const kinds = ['app', 'net', 'gwy'];
  const balancers = kinds.map(type => arn('loadbalancer/' + type));
  const groups = arn('targetgroup');
  const all = [...balancers, ...kinds.map(type => arn('listener*/' + type)), groups];
  const keyed = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
  const request = keyed('Request'), owned = keyed('Resource');
  const grant = (Effect, operations, Resource, Condition) => ({
    Effect, Action: operations.map(op => 'elasticloadbalancing:' + op), Resource, ...(Condition && { Condition }),
  });
  const create = ['CreateLoadBalancer', 'CreateTargetGroup', 'CreateListener', 'CreateRule'];
  const ordinary = { 'elasticloadbalancing:CreateAction': 'true' };
  return [
    grant('Allow', ['Describe*'], '*', { StringEquals: { 'aws:RequestedRegion': region } }),
    grant('Allow', ['CreateLoadBalancer', 'CreateTargetGroup'], [...balancers, groups],
      { StringEquals: request, StringEqualsIfExists: owned }),
    grant('Allow', ['AddTags'], all, { StringEquals: { 'elasticloadbalancing:CreateAction': create } }),

    // CreateListener and CreateRule authorize against their existing parent.
    // Every create must supply all three ownership tags, even on a tagged parent.
    grant('Allow', ['*'], all, { StringEquals: owned, StringEqualsIfExists: request }),
    ...Object.entries(request).map(([key, value]) =>
      grant('Deny', create, '*', { StringNotEquals: { [key]: value } })),
    grant('Deny', ['AddTags', 'RemoveTags'], '*', { Null: { ...ordinary, 'aws:TagKeys': 'true' } }),
    grant('Deny', ['AddTags', 'RemoveTags'], '*', { Null: ordinary,
      'ForAnyValue:StringEqualsIgnoreCase': { 'aws:TagKeys': Object.keys(tags) } }),
    // ELB cannot test ownership of every attachment. Protect shared Web ACLs
    // and IP pools. Check subnet, target and certificate references separately.
    grant('Deny', ['SetWebAcl', 'ModifyIpPools'], '*'),
  ];
}
