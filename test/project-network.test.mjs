import assert from 'node:assert/strict';
import test from 'node:test';
import { allows as evaluate } from './project-lifecycle-iam.mjs';
import { projectNetworkStatements, projectNetworkDiscovery } from '../infra/project-network.mjs';

const account = '111111111111', region = 'us-east-1';
const project = '11111111-1111-4111-8111-111111111111-';
const tags = scope => ({ 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' });
const target = { account, region, tags: tags(project + 'dev') };
const statements = projectNetworkStatements(target);
const newResource = {}, owned = {};
for (const [k,v] of Object.entries(target.tags)) {
  newResource['aws:RequestTag/' + k] = v;
  owned['aws:ResourceTag/' + k] = v;
}

// Check every applicable grant on one EC2 resource. RunInstances and network
// requests must admit all new resources AND all of their existing dependencies.
function allowed(action, type, context) {
  const arn = 'arn:aws:ec2:' + region + ':' + (type === 'image' ? '' : account) + ':' + type + '/example';
  return evaluate(statements, 'ec2:' + action, arn, context);
}

test('network discovery covers the regional metadata families without opening user data or VPN credentials', () => {
  const policy = [projectNetworkDiscovery(target)];
  for (const op of ['DescribeRegions', 'DescribeAccountAttributes', 'DescribeVpcAttribute', 'DescribeSecurityGroupRules',
    'DescribeNetworkInterfaces', 'DescribeNatGateways', 'DescribeRouteTables', 'DescribeInstanceTypes',
    'DescribeInstanceTypeOfferings', 'DescribeAddresses', 'DescribeAvailabilityZones', 'DescribeTags']) {
    assert.ok(evaluate(policy, 'ec2:' + op, '*', { 'ec2:Region': region }), op);
    assert.ok(!evaluate(policy, 'ec2:' + op, '*', { 'ec2:Region': 'eu-west-1' }), op);
    assert.ok(!evaluate(policy, 'ec2:' + op, '*', {}), op);
  }
  for (const op of ['DescribeInstanceAttribute', 'DescribeLaunchTemplateVersions', 'DescribeVpnConnections',
    'DescribeSpotInstanceRequests', 'GetPasswordData']) {
    assert.ok(!evaluate(policy, 'ec2:' + op, '*', { 'ec2:Region': region }), op);
  }
});

test('the isolated EC2 policy fits one managed document and uses regional metadata reads only', () => {
  const full = projectNetworkStatements({ account, region: 'ap-southeast-7', tags: tags(project + 'a'.repeat(32)) });
  assert.ok(JSON.stringify({ Version: '2012-10-17', Statement: full }).length <= 6144);
  for (const bad of [{ account: '*' }, { region: '*' }, { tags: {} }, { tags: tags('*') },
    { tags: { ...target.tags, 'perottino:purpose': 'company' } }, { tags: { ...target.tags, 'factory:s': project + 'qa' } }]) {
    assert.throws(() => projectNetworkStatements({ ...target, ...bad }));
  }
  assert.throws(() => projectNetworkDiscovery({ region:'*' }));
  for (const s of [...statements, projectNetworkDiscovery(target)]) {
    assert.equal(s.Effect, 'Allow');
    for (const action of [s.Action].flat()) assert.match(action, /^ec2:[A-Za-z*]+$/);
    for (const resource of [s.Resource].flat()) {
      if (resource === '*') {
        assert.ok(s.Action.every(a => a.startsWith('ec2:Describe')));
        assert.deepEqual(s.Condition, { StringEquals: { 'ec2:Region': region } });
      } else if (resource.endsWith(':image/*')) assert.equal(resource, 'arn:aws:ec2:us-east-1::image/*');
      else assert.match(resource, /^arn:aws:ec2:us-east-1:111111111111:[a-z-]+\/\*$/);
    }
  }
});

test('each new VPC resource needs the full ownership tuple and cannot be adopted later', () => {
  const created = [
    ['CreateVpc', 'vpc'], ['CreateInternetGateway', 'internet-gateway'], ['CreateSubnet', 'subnet'],
    ['CreateRouteTable', 'route-table'], ['CreateSecurityGroup', 'security-group'],
    ['AuthorizeSecurityGroupIngress', 'security-group-rule'], ['AuthorizeSecurityGroupEgress', 'security-group-rule'],
  ];
  for (const [action, type] of created) {
    assert.ok(allowed(action, type, newResource), action);
    for (const key of Object.keys(newResource)) assert.ok(!allowed(action, type, { ...newResource, [key]: undefined }));
  }
  for (const [action, type] of [...created, ...['volume', 'instance', 'network-interface'].map(t => ['RunInstances', t])]) {
    assert.ok(allowed('CreateTags', type, { 'ec2:CreateAction': action }));
    assert.ok(!allowed('CreateTags', type, newResource));
    assert.ok(!allowed('CreateTags', type, { ...newResource, 'ec2:CreateAction': 'CreateNetworkInterface' }));
    assert.ok(!allowed('DeleteTags', type, owned));
  }
});

test('network dependencies, traffic rules, teardown and instance controls require existing ownership', () => {
  for (const [type, operations] of Object.entries({
    vpc: ['ModifyVpcAttribute', 'CreateSubnet', 'CreateRouteTable', 'CreateSecurityGroup', 'AttachInternetGateway', 'DetachInternetGateway', 'DeleteVpc'],
    'internet-gateway': ['AttachInternetGateway', 'DetachInternetGateway', 'DeleteInternetGateway'],
    subnet: ['ModifySubnetAttribute', 'RunInstances', 'AssociateRouteTable', 'DisassociateRouteTable', 'DeleteSubnet'],
    'route-table': ['ReplaceRoute', 'CreateRoute', 'DeleteRoute', 'AssociateRouteTable', 'DisassociateRouteTable', 'DeleteRouteTable'],
    'security-group-rule': ['ModifySecurityGroupRules'],
    'security-group': ['ModifySecurityGroupRules', 'UpdateSecurityGroupRuleDescriptionsIngress',
      'UpdateSecurityGroupRuleDescriptionsEgress', 'RunInstances', 'AuthorizeSecurityGroupIngress', 'RevokeSecurityGroupIngress',
      'AuthorizeSecurityGroupEgress', 'RevokeSecurityGroupEgress', 'DeleteSecurityGroup'],
    instance: ['StartInstances', 'StopInstances', 'TerminateInstances'],
    'network-interface': ['DeleteNetworkInterface'], volume: ['DeleteVolume'],
  })) {
    for (const action of operations) {
      assert.ok(allowed(action, type, owned), action);
      assert.ok(!allowed(action, type, newResource), action);
      for (const key of Object.keys(owned)) {
        assert.ok(!allowed(action, type, { ...newResource, ...owned, [key]: 'other-project' }), action);
      }
    }
  }
  for (const action of ['CreateVpcPeeringConnection', 'ReplaceRouteTableAssociation',
    'CreateNetworkInterface', 'ModifyInstanceAttribute', 'AllocateAddress', 'CreateNatGateway', 'CreateKeyPair']) {
    assert.ok(!statements.some(s => [s.Action].flat().includes('ec2:' + action)));
  }
});

test('RunInstances requires a public Amazon Linux AMI, fresh tagged ENI, small host, IMDSv2 and encrypted gp3', () => {
  const resources = {
    image: { 'ec2:Owner': '137112412989', 'ec2:Public': 'true' },
    instance: { ...newResource, 'ec2:InstanceType': 't3.micro', 'ec2:MetadataHttpTokens': 'required', 'ec2:Tenancy': 'default' },
    volume: { ...newResource, 'ec2:Encrypted': 'true', 'ec2:VolumeType': 'gp3', 'ec2:VolumeSize': 8 },
    'network-interface': newResource,
  };
  for (const [type, ctx] of Object.entries(resources)) {
    assert.ok(allowed('RunInstances', type, ctx));
    for (const key of Object.keys(ctx)) assert.ok(!allowed('RunInstances', type, { ...ctx, [key]: undefined }), key);
  }
  for (const size of ['t3.large','t4g.medium','c7g.large','m7i.large']) {
    assert.ok(allowed('RunInstances', 'instance', {...resources.instance,'ec2:InstanceType':size}));
  }
  assert.ok(allowed('RunInstances', 'volume', {...resources.volume,'ec2:VolumeSize':128}));
  const rejected = {
    image: { Owner: account, Public: 'false' }, 'network-interface': { NetworkInterfaceID: 'eni-existing' },
    instance: { InstanceType: 'p5.48xlarge', MetadataHttpTokens: 'optional', Tenancy: 'host', InstanceProfile: 'other-role',
      InstanceMarketType: 'spot', ProductCode: 'paid-ami' },
    volume: { Encrypted: 'false', VolumeType: 'io2', VolumeSize: 129, VolumeIops: 3100, VolumeThroughput: 200, VolumeInitializationRate: 200 },
  };
  for (const [type, fields] of Object.entries(rejected)) {
    for (const [name,value] of Object.entries(fields)) {
      assert.ok(!allowed('RunInstances', type, { ...resources[type], ['ec2:' + name]: value }), name);
    }
  }
  for (const type of ['key-pair', 'launch-template', 'capacity-reservation', 'placement-group', 'snapshot']) {
    assert.ok(!allowed('RunInstances', type, { ...newResource, ...owned }), type);
  }
});
