// Worker-only permissions for an independent public web host. The VPC's
// automatic main route table and default security group are intentionally
// outside the grant. Use a new tagged route table and group instead.
export function projectNetworkStatements({ account, region, tags }) {
  const scope = tags?.['factory:s'];
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
      tags['perottino:assessment'] !== scope || tags['perottino:purpose'] !== 'project-workload' ||
      Object.keys(tags).length !== 3) throw new Error('Invalid project network scope');

  const regional = 'arn:aws:ec2:' + region + ':';
  const resources = types => types.map(type => regional + account + ':' + type + '/*');
  const oneOrMore = list => Array.isArray(list) && list.length === 1 ? list[0] : list;
  const allow = (actions, resource, condition) => ({
    Effect: 'Allow', Action: oneOrMore(actions.map(a => 'ec2:' + a)), Resource: oneOrMore(resource), Condition: condition,
  });
  const tagKeys = kind => Object.fromEntries(Object.entries(tags).map(([k,v]) => ['aws:' + kind + 'Tag/' + k, v]));
  const requested = tagKeys('Request');
  const owned = { StringEquals: tagKeys('Resource') };
  const top = ['CreateVpc', 'CreateInternetGateway', 'AuthorizeSecurityGroupIngress', 'AuthorizeSecurityGroupEgress'];
  const children = ['CreateSubnet', 'CreateRouteTable', 'CreateSecurityGroup'];
  const network = ['vpc', 'internet-gateway', 'subnet', 'route-table', 'security-group'];
  const launch = ['RunInstances'];

  return [
    // Separate the requested object from existing dependencies. A tag on a
    // subnet request cannot authorize the enclosing VPC or an existing group.
    allow(top, resources(['vpc', 'internet-gateway', 'security-group-rule']), { StringEquals: requested }),
    allow(children, resources(['subnet', 'route-table', 'security-group']), { StringEquals: requested }),
    allow(['CreateTags'], resources([...network, 'security-group-rule', 'instance', 'volume', 'network-interface']),
      { StringEquals: { 'ec2:CreateAction': [...top, ...children, ...launch] } }),
    allow([...children, 'AttachInternetGateway', 'DetachInternetGateway', 'AssociateRouteTable', 'DisassociateRouteTable',
      'ModifyVpcAttribute', 'ModifySubnetAttribute', 'ReplaceRoute', 'ModifySecurityGroupRules',
      'UpdateSecurityGroupRuleDescriptions*',
      'CreateRoute', 'DeleteRoute', 'AuthorizeSecurityGroupIngress', 'RevokeSecurityGroupIngress',
      'AuthorizeSecurityGroupEgress', 'RevokeSecurityGroupEgress', 'DeleteSecurityGroup', 'DeleteRouteTable',
      'DeleteInternetGateway', 'DeleteSubnet', 'DeleteVpc', 'DeleteVolume', 'DeleteNetworkInterface',
      'StartInstances', 'StopInstances', 'TerminateInstances'],
      resources([...network, 'security-group-rule', 'instance', 'volume', 'network-interface']), owned),

    // Each resource involved in a launch has a separate authorization check.
    // Amazon Linux's commercial partition publisher owns the public AMI.
    allow(launch, regional + ':image/*', {
      StringEquals: { 'ec2:Owner': '137112412989' }, Bool: { 'ec2:Public': 'true' },
    }),
    allow(launch, resources(['subnet', 'security-group']), owned),
    allow(launch, resources(['instance']), {
      StringEquals: { ...requested, 'ec2:InstanceType': [
        ...['t3','t4g'].flatMap(family => ['nano','micro','small','medium','large'].map(size => family + '.' + size)),
        'c7i.large', 'c7g.large', 'm7i.large', 'm7g.large'],
        'ec2:MetadataHttpTokens': 'required', 'ec2:Tenancy': 'default' },
      StringEqualsIfExists: { 'ec2:InstanceMarketType': 'on-demand' },
      Null: { 'ec2:InstanceProfile': 'true', 'ec2:ProductCode': 'true' },
    }),
    allow(launch, resources(['volume']), {
      StringEquals: { ...requested, 'ec2:VolumeType': 'gp3' }, Bool: { 'ec2:Encrypted': 'true' },
      NumericLessThanEquals: { 'ec2:VolumeSize': 128 },
      NumericLessThanEqualsIfExists: { 'ec2:VolumeIops': 3000, 'ec2:VolumeThroughput': 125 },
      Null: { 'ec2:VolumeInitializationRate': 'true' },
    }),
    // Existing interfaces may belong to a different project. Require a new
    // interface with its own tag specification on the RunInstances request.
    allow(launch, resources(['network-interface']), {
      StringEquals: requested, Null: { 'ec2:NetworkInterfaceID': 'true' },
    }),
  ];
}

// Discovery APIs have no resource type. Keep them separate from the network
// mutation document, which has to fit even with long installation names.
export function projectNetworkDiscovery({ region }) {
  if (!/^[a-z]{2}-[a-z]+-\d+$/.test(region)) throw new Error('Invalid project network region');
  return {
    Effect: 'Allow', Resource: '*', Condition: { StringEquals: { 'ec2:Region': region } },
    // A global Describe* would also disclose user data, launch templates and
    // VPN credentials. Authorize network and host metadata families instead.
    Action: ['AccountAttributes', 'Address*', 'AvailabilityZones', 'DhcpOptions', 'FlowLogs', '*Gateways', 'Images',
      'Instances', 'InstanceStatus', 'InstanceType*', 'Network*', '*PrefixLists', 'Regions', 'Route*',
      'SecurityGroup*', 'Subnets', 'Tags', 'Volume*', 'Vpc*'].map(name => 'ec2:Describe' + name),
  };
}
