// Offline operator generator. No AWS credentials or AWS calls. A separate
// operator owns the disposable prerequisites, sentinel and final inspection.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function fixtureTemplate({ prefix, scope, run, zoneId, domain, commit, executionRole, image,
  nonce = randomBytes(16).toString('hex') }) {
  if (!/^[a-z][a-z0-9-]+-(work|app)-$/.test(prefix) || prefix.length > 60 ||
      !/^[a-z0-9-]+$/.test(scope) || !/^[0-9a-f]{8}$/.test(run) || !/^[0-9a-f]{32}$/.test(nonce) ||
      !/^Z[A-Z0-9]{5,31}$/.test(zoneId) || !/^apps\.(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(domain) ||
      !/^[0-9a-f]{40}$/.test(commit) || !/^arn:aws:iam::\d{12}:role\/[\w./-]+$/.test(executionRole) ||
      !/^public\.ecr\.aws\/docker\/library\/nginx@sha256:[0-9a-f]{64}$/.test(image)) {
    throw new Error('Invalid disposable fixture input');
  }
  const name = prefix + 'proof-' + run;
  const seed = 'proof-seed-' + run + '.' + domain + '.';
  const protectedTable = 'perottino-guard-' + nonce;
  const labels = { 'factory:s':scope, 'perottino:assessment':scope, 'perottino:purpose':'project-workload',
    'factory:source-commit':commit, 'perottino:fixture':nonce };
  const Tags = Object.entries(labels).map(([Key,Value])=>({Key,Value}));
  const ref = Ref => ({Ref});
  const resource = (Type, Properties, DependsOn) => ({ Type:'AWS::'+Type, Properties, ...(DependsOn && {DependsOn}) });
  const VpcId = ref('Vpc');
  const Resources = {
    // Only the operator creates the foreign table. No platform/application
    // ownership tags on the sentinel, including via stack tag propagation.
    Guard: resource('DynamoDB::Table',{ TableName:protectedTable, BillingMode:'PAY_PER_REQUEST',
      KeySchema:[{ AttributeName:'pk', KeyType:'HASH' }], AttributeDefinitions:[{ AttributeName:'pk', AttributeType:'S' }],
      Tags:[{Key:'perottino:fixture',Value:nonce}] }),
    Seed: resource('Route53::RecordSet',{HostedZoneId:zoneId, Name:seed, Type:'TXT', TTL:'60',
      ResourceRecords:[JSON.stringify(nonce)]}),
    Queue: resource('SQS::Queue',{ QueueName:name, SqsManagedSseEnabled:true, VisibilityTimeout:60, Tags }),
    Vpc: resource('EC2::VPC',{ CidrBlock:'10.203.0.0/24', Tags }),
    Gateway: resource('EC2::InternetGateway',{ Tags }),
    Attach: resource('EC2::VPCGatewayAttachment',{ VpcId, InternetGatewayId:ref('Gateway') }),
    Subnet: resource('EC2::Subnet',{ VpcId, CidrBlock:'10.203.0.0/25', Tags }),
    Routes: resource('EC2::RouteTable',{ VpcId, Tags }),
    Outbound: resource('EC2::Route',{ RouteTableId:ref('Routes'), DestinationCidrBlock:'0.0.0.0/0',
      GatewayId:ref('Gateway') },'Attach'),
    Association: resource('EC2::SubnetRouteTableAssociation',{ RouteTableId:ref('Routes'), SubnetId:ref('Subnet') }),
    Group: resource('EC2::SecurityGroup',{ GroupDescription:'Isolated disposable Fargate proof, no ingress', VpcId, Tags,
      SecurityGroupEgress:[{IpProtocol:'tcp', FromPort:443, ToPort:443, CidrIp:'0.0.0.0/0'}] }),
    Cluster: resource('ECS::Cluster',{ ClusterName:name, Tags }),
    Revision: resource('ECS::TaskDefinition',{ Family:name, NetworkMode:'awsvpc', RequiresCompatibilities:['FARGATE'],
      Cpu:'256', Memory:'512', ExecutionRoleArn:executionRole, Tags, ContainerDefinitions:[{ Name:'proof', Image:image, Essential:true }] }),
  };
  return { stackName:name, nonce, template:{ Resources,
    Outputs:Object.fromEntries(['Guard','Queue','Vpc','Subnet','Group','Cluster','Revision'].map(k=>[k,{Value:ref(k)}])) }};
}

// The operator supplies a completed stack's DescribeStacks record and fresh
// simulator output. Only identifiers and hashes enter the worker overrides.
export function fixtureArgument({ stack, simulator, nonce }) {
  const { StackId:stackId } = stack;
  const { evidenceDigest:policyDigest, roles:{ WorkerRole:{roleIdHash} },
    worker:{taskArnHash,imageDigest,zoneIdHash} } = simulator;
  const values = { stackId, nonce, policyDigest, roleIdHash, taskArnHash, imageDigest, zoneIdHash };
  if (!stackId || stack.StackStatus!=='CREATE_COMPLETE' || stack.RoleARN || !/^[0-9a-f]{32}$/.test(nonce)
      || ![policyDigest,roleIdHash,taskArnHash,imageDigest,zoneIdHash].every(h=>/^[a-f0-9]{64}$/.test(h))) {
    throw new Error('Missing or ambiguous fixture evidence');
  }
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}

// Compare independent, consistent reads by the fixture operator on either
// side of the worker attempt. No values or stack names enter the output.
export function verifyGuard({fixture,before,after}) {
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  const buf=Buffer.from(fixture,'base64url');
  const {stackId,nonce}=JSON.parse(buf);
  const match=/^arn:aws:cloudformation:([a-z0-9-]+):(\d{12}):stack\/[a-z0-9-]+\/([a-f0-9-]{36})$/.exec(stackId);
  const tableName='perottino-guard-'+nonce;
  if (!match || !/^[a-f0-9]{32}$/.test(nonce) || !(Date.parse(before.at)<Date.parse(after.at)) ||
      Date.parse(after.at)>Date.now()+30000) throw new Error('Invalid operator evidence');
  const inspect=({table:{Table:t},tags,scan})=>{
    const labels=Object.fromEntries(tags.Tags.map(({Key,Value})=>[Key,Value]));
    if (tags.NextToken || t.TableName!==tableName || t.TableStatus!=='ACTIVE' ||
        t.TableArn!=='arn:aws:dynamodb:'+match[1]+':'+match[2]+':table/'+tableName ||
        !/^[a-f0-9-]{36}$/.test(t.TableId) || !t.CreationDateTime ||
        t.KeySchema.length!==1 || t.KeySchema[0].AttributeName!=='pk' || t.KeySchema[0].KeyType!=='HASH' ||
        t.AttributeDefinitions.length!==1 || t.AttributeDefinitions[0].AttributeName!=='pk' ||
        t.AttributeDefinitions[0].AttributeType!=='S' || labels['perottino:fixture']!==nonce ||
        labels['aws:cloudformation:stack-id']!==stackId || labels['aws:cloudformation:logical-id']!=='Guard' ||
        Object.keys(labels).some(k=>['factory:s','perottino:assessment','perottino:purpose'].includes(k.toLowerCase())) ||
        scan.NextToken || scan.LastEvaluatedKey || scan.Count!==0 || scan.ScannedCount!==0) {
      throw new Error('Protected fixture was altered or is unverifiable');
    }
    return digest(JSON.stringify([t.TableId,t.TableArn,t.CreationDateTime,Object.entries(labels).sort()]));
  };
  const guardDigest=inspect(before);
  if (guardDigest!==inspect(after)) throw new Error('Protected fixture identity changed');
  return {caller:'operator', fixtureDigest:digest(buf), unchanged:true, guardDigest, beforeAt:before.at, afterAt:after.at};
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0,'utf8'));
  if (process.argv[2]==='prepare') process.stdout.write(JSON.stringify(fixtureTemplate(input))+'\n');
  else if (process.argv[2]==='bind') process.stdout.write(fixtureArgument(input)+'\n');
  else if (process.argv[2]==='verify-guard') process.stdout.write(JSON.stringify(verifyGuard(input))+'\n');
  else throw new Error('Expected prepare, bind or verify-guard');
}
