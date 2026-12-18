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
    // IAM separately evaluates dependencies such as the VPC of a new
    // subnet and both ends of a gateway attachment. Existing resources must
    // carry all three tags. This includes ELB's VPC and security group reads.
    allow(['*'], resources([...network, 'security-group-rule', 'instance', 'volume']),
      { ...owned, StringEqualsIfExists: requested }),
    // Interface operations can transfer addresses or delegate network access
    // without an ownership check on the other end. Keep them separate.
    allow(['DeleteNetworkInterface'], resources(['network-interface']), owned),
    { Effect: 'Deny', Resource: '*', Action: [
      'DeleteTags', '*IamInstanceProfile*', 'ModifyInstanceAttribute', 'ModifyInstanceMetadataOptions',
      'ModifyNetworkInterfaceAttribute', 'AssociateAddress', 'AttachNetworkInterface', 'AttachVolume',
      'DetachVolume', 'DetachNetworkInterface', 'CreateFleet', 'AttachClassicLinkVpc',
    ].map(action => 'ec2:' + action) },
    // Keep regional Describe calls available. These denials apply only to
    // mutations of EC2 resources, including cross-network relationships.
    { Effect: 'Deny', Resource: regional + account + ':*', Action: [
      '*ClassicLink*', '*VpcPeeringConnection*', 'ReplaceRouteTableAssociation',
      '*TransitGateway*', '*VpcEndpoint*', 'AssociateDhcpOptions',
      '*NetworkInterfacePermission', 'CreateNetworkInsightsPath',
      'AssociateSecurityGroupVpc', 'DisassociateSecurityGroupVpc',
    ].map(action => 'ec2:' + action) },

    // Launch with a public, non-marketplace image. AWS authorizes each new
    // resource separately. The owner chooses OS, CPU, memory and storage.
    allow(launch, regional + ':image/*', {
      Bool: { 'ec2:Public': 'true' }, Null: { 'ec2:ProductCode': 'true' },
    }),
    allow(launch, resources(['instance']), {
      StringEquals: { ...requested, 'ec2:MetadataHttpTokens': 'required', 'ec2:Tenancy': 'default' },
      StringEqualsIfExists: { 'ec2:InstanceMarketType': 'on-demand' },
      Null: { 'ec2:InstanceProfile': 'true', 'ec2:ProductCode': 'true' },
    }),
    allow(launch, resources(['volume']), {
      StringEquals: requested, Bool: { 'ec2:Encrypted': 'true' },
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
