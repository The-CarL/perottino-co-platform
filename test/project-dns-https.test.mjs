import test from 'node:test';
import assert from 'node:assert/strict';
import example from '../infra/example-provenance.json' with { type: 'json' };
import { projectDnsAccess } from '../infra/project-dns.mjs';
import { publisherTemplate } from '../infra/project-dns/publisher.mjs';
import { publish } from '../infra/project-dns/publisher.cjs';
import { publishSite, siteTarget } from '../scripts/publish-site.mjs';

const provenance = structuredClone(example);
provenance.tags['factory:environment'] = 'dev';
const scope = provenance.tags['factory:project-id'] + '-dev', account = '111111111111';
const tags = { 'factory:s': scope, 'perottino:assessment': scope, 'perottino:purpose': 'project-workload' };
const region = 'us-east-1', domain = 'apps.co.example.org', prefix = 'factory-' + scope + '-r-work-';
const certificateArn = 'arn:aws:acm:us-east-1:' + account + ':certificate/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const functionName = prefix + 'game', host = 'game', alias = host + '.' + domain;
const sites = [{ host, functionName }, { host: 'board', functionName: prefix + 'board' }];
const projectDns = { domain, certificateArn, zoneId: 'ZEXAMPLE', sites };
const installation = { account, region, scope, prefix, tags };
const config = { ...installation, ...projectDns };
const { Resources, Outputs } = publisherTemplate(config, provenance);
const access = projectDnsAccess({ ...installation, projectDns });
const worker = { ...access.env, AWS_REGION: region, PEROTTINO_PROJECT_AWS_PREFIX: prefix,
  PEROTTINO_PROJECT_AWS_SCOPE: scope, PEROTTINO_PROJECT_AWS_TAGS: JSON.stringify(tags) };
const lambda = 'arn:aws:lambda:us-east-1:' + account + ':function:';
const distribution = 'arn:aws:cloudfront::' + account + ':distribution/';
const id = 'E123', target = 'd123.cloudfront.net', origin = 'sample.lambda-url.us-east-1.on.aws';
const payload = { action: 'publish', domain, host, functionName };
const original = Resources.Publisher.Properties.Environment.Variables;
const env = { ...original, SITES: original.SITES['Fn::Sub'].replace(/\$\{Distribution[a-f0-9]+\}/, id) };

test('only the operator creates disabled HTTPS edges and a bounded publisher for paired Lambda URLs', () => {
  const edges = Object.keys(Resources).filter(key => key.startsWith('Distribution'));
  assert.equal(edges.length, 2);
  assert.deepEqual(JSON.parse(Outputs.Sites.Value), sites);
  assert.equal(Resources.Publisher.Properties.FunctionName, 'factory-' + scope + '-r-app-https');
  for (const [i, key] of edges.entries()) {
    const { DistributionConfig: d, Tags } = Resources[key].Properties;
    assert.equal(d.Enabled, false);
    assert.deepEqual(d.Aliases, [sites[i].host + '.' + domain]);
    assert.equal(d.ViewerCertificate.AcmCertificateArn, certificateArn);
    assert.equal(d.Origins[0].DomainName, env.PLACEHOLDER);
    assert.equal(d.Origins[0].CustomOriginConfig.OriginProtocolPolicy, 'https-only');
    assert.equal(d.DefaultCacheBehavior.ViewerProtocolPolicy, 'https-only');
    assert.ok(Tags.every(tag => tag.Key !== 'perottino:assessment'));
    assert.equal(JSON.parse(original.SITES['Fn::Sub'])[i].id, '${' + key + '}');
  }
  const role = Resources.PublisherRole.Properties;
  assert.deepEqual(role.PermissionsBoundary, { Ref: 'PublisherPermissions' });
  assert.deepEqual(role.ManagedPolicyArns, [role.PermissionsBoundary]);
  const statements = Resources.PublisherPermissions.Properties.PolicyDocument.Statement;
  assert.equal(statements.length, 3);
  assert.deepEqual(statements[0].Action, ['cloudfront:GetDistribution', 'cloudfront:UpdateDistribution']);
  assert.deepEqual(statements[0].Resource, edges.map(Ref => ({ 'Fn::Join': ['', [distribution, { Ref }]] })));
  assert.deepEqual(statements[1].Action, ['lambda:GetFunctionUrlConfig', 'lambda:ListTags']);
  assert.deepEqual(statements[1].Resource, sites.map(s => lambda + s.functionName));
  assert.deepEqual(statements[2].Resource, { 'Fn::GetAtt': ['PublisherLogs', 'Arn'] });
  const { sites: ignored, ...withoutPublisher } = projectDns;
  const previous = projectDnsAccess({ ...installation, projectDns: withoutPublisher });
  assert.deepEqual(access.statements, [{ Effect: 'Allow', Action: 'lambda:InvokeFunction',
    Resource: lambda + Resources.Publisher.Properties.FunctionName }, ...previous.statements]);
  assert.equal(previous.env.PEROTTINO_PROJECT_HTTPS_SITES, undefined);
});

test('reject mixed installations, duplicate or unscoped names, nested aliases and custom URLs', () => {
  for (const invalid of [{ sites: [] }, { sites: [null] }, { sites: [sites[0], sites[0]] },
    { sites: [{ ...sites[1], functionName }, sites[0]] }, { sites: [{ host, functionName: 'foreign' }] },
    { sites: [{ host: 'two.levels', functionName }] }, { sites: [{ host, functionName, origin }] },
    { certificateArn: undefined }, { sites: [{ host, functionName: prefix + 'x'.repeat(65) }] }]) {
    assert.throws(() => publisherTemplate({ ...config, ...invalid }, provenance));
    assert.throws(() => projectDnsAccess({ ...installation, projectDns: { ...projectDns, ...invalid } }));
  }
  assert.throws(() => publisherTemplate(config, example), /another installation/);
  assert.throws(() => siteTarget(['publish', 'board.apps.co.example.org'], worker));
  assert.throws(() => siteTarget(['publish', host], { ...worker, PEROTTINO_PROJECT_DNS_ROLE_ARN: '*' }));
});

function fixture() {
  const response = { ETag: 'current', Distribution: { Id: id, DomainName: target, ARN: distribution + id,
    Status: 'Deployed', DistributionConfig: {
      Enabled: false, Aliases: { Quantity: 1, Items: [alias] },
      ViewerCertificate: { ACMCertificateArn: certificateArn, MinimumProtocolVersion: 'TLSv1.2_2021' },
      DefaultCacheBehavior: { ViewerProtocolPolicy: 'https-only', TargetOriginId: 'app' },
      Origins: { Quantity: 1, Items: [{ Id: 'app', DomainName: env.PLACEHOLDER,
        CustomOriginConfig: { OriginProtocolPolicy: 'https-only' } }] },
    } } };
  const writes = [];
  const aws = {
    get: async input => { assert.deepEqual(input, { Id: id }); return structuredClone(response); },
    tags: async input => { assert.deepEqual(input, { Resource: lambda + functionName }); return { Tags: tags }; },
    url: async input => {
      assert.deepEqual(input, { FunctionName: lambda + functionName });
      return { FunctionArn: lambda + functionName, AuthType: 'NONE', FunctionUrl: 'https://' + origin + '/' };
    },
    update: async input => {
      writes.push(input);
      response.Distribution.DistributionConfig = input.DistributionConfig;
      response.Distribution.Status = 'InProgress';
      return response;
    },
  };
  return { aws, response, writes };
}

test('publisher changes only the verified origin and enablement using a conditional write, then disables offline', async () => {
  const { aws, response, writes } = fixture();
  const before = structuredClone(response.Distribution.DistributionConfig);
  const desired = structuredClone(before);
  desired.Enabled = true;
  desired.Origins.Items[0].DomainName = origin;
  const result = await publish(payload, env, aws);
  assert.deepEqual(result, { alias, functionName, enabled: true, target, status: 'InProgress' });
  assert.deepEqual(await publish(payload, env, aws), result);
  assert.deepEqual(writes, [{ Id: id, IfMatch: 'current', DistributionConfig: desired }]);
  delete aws.url;
  delete aws.tags;
  assert.deepEqual(await publish({ ...payload, action: 'status' }, env, aws), result);
  const disabled = await publish({ ...payload, action: 'disable' }, env, aws);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(writes[1].DistributionConfig, before);
});

test('publisher refuses unexpected parameters, ownership drift, foreign URLs and changed edge routing', async () => {
  for (const extra of [{ action: 'delete' }, { origin }, { host: 'board' }, { functionName: sites[1].functionName },
    { domain: 'other.example.org' }, { Id: id }, { arn: 'example' }]) {
    await assert.rejects(publish({ ...payload, ...extra }, env, {}), /operator configuration|Unsupported/);
  }
  for (const invalid of [
    ({ aws }) => { aws.tags = async () => ({ Tags: { ...tags, 'factory:s': 'other' } }); },
    ({ aws }) => { aws.url = async () => ({ FunctionArn: lambda + functionName, AuthType: 'NONE', FunctionUrl: 'https://other.example.org/' }); },
    ({ aws }) => { aws.url = async () => ({ FunctionArn: lambda + functionName, AuthType: 'AWS_IAM', FunctionUrl: 'https://' + origin + '/' }); },
    ({ response }) => { response.Distribution.DistributionConfig.Aliases.Items[0] = 'other.example.org'; },
    ({ response }) => { response.Distribution.DistributionConfig.ViewerCertificate.ACMCertificateArn = 'other'; },
    ({ response }) => { response.Distribution.DistributionConfig.Origins.Quantity = 2; },
  ]) {
    const f = fixture();
    invalid(f);
    await assert.rejects(publish(payload, env, f.aws));
    assert.deepEqual(f.writes, []);
  }
});

test('employee publishes via a new CNAME stack, resumes safely, checks propagation and disables without DNS writes', async () => {
  const site = siteTarget(['publish', host], worker);
  const f = fixture();
  const created = [];
  let dns, stack;
  const dependencies = {
    invoke: event => publish(event, env, f.aws),
    resolve: async name => { assert.equal(name, alias + '.'); return [dns]; },
    aws: async (service, operation, input) => {
      if (service === 'lambda') {
        assert.equal(operation, 'list-tags');
        assert.equal(input.Resource, lambda + functionName);
        return { Tags: { ...provenance.tags, ...tags } };
      }
      assert.equal(service, 'cloudformation');
      if (operation === 'describe-stacks') return stack ? { Stacks: [stack] } : null;
      if (operation === 'get-template') {
        assert.equal(input.StackName, stack.StackId);
        return { TemplateBody: stack.TemplateBody };
      }
      assert.equal(operation, 'create-stack');
      created.push(input);
      stack = { ...input, StackStatus: 'CREATE_IN_PROGRESS', StackId:
        'arn:aws:cloudformation:us-east-1:' + account + ':stack/' + site.stack + '/test' };
    },
  };
  assert.match((await publishSite(site, dependencies)).next, /rerun publish/);
  assert.deepEqual(f.writes, []);
  assert.equal(created[0].RoleARN, access.env.PEROTTINO_PROJECT_DNS_ROLE_ARN);
  assert.deepEqual(created[0].ResourceTypes, ['AWS::Route53::RecordSet']);
  assert.deepEqual(JSON.parse(created[0].TemplateBody), { Resources: { Application: {
    Type: 'AWS::Route53::RecordSet', Properties: { HostedZoneId: projectDns.zoneId, Name: alias + '.',
      TTL: '60', Type: 'CNAME', ResourceRecords: [target + '.'] },
  } } });
  assert.match((await publishSite(site, dependencies)).next, /rerun publish/);
  stack.StackStatus = 'CREATE_COMPLETE';
  const original = structuredClone(stack);
  for (const invalid of [{ RoleARN: 'other' }, { Tags: [] }, { TemplateBody: '{}' }, { StackStatus: 'ROLLBACK_COMPLETE' }]) {
    stack = { ...original, ...invalid };
    await assert.rejects(publishSite(site, dependencies), /DNS/);
  }
  stack = original;
  dns = 'another.cloudfront.net';
  await assert.rejects(publishSite(site, dependencies), /public CNAME/);
  assert.deepEqual(f.writes, []);
  dns = target;
  assert.equal((await publishSite(site, dependencies)).status, 'InProgress');
  f.response.Distribution.Status = 'Deployed';
  assert.match((await publishSite({ ...site, action: 'status' }, dependencies)).next, /Verify TLS/);
  assert.equal((await publishSite(site, dependencies)).enabled, true);
  assert.equal(created.length, 1);
  assert.equal(f.writes.length, 1);
  delete dependencies.aws;
  delete dependencies.resolve;
  assert.equal((await publishSite({ ...site, action: 'disable' }, dependencies)).enabled, false);
});

test('publisher and origin follow the same workload region while CloudFront keeps its us-east-1 certificate', async () => {
  const region = 'eu-west-1';
  const regionConfig = {...config,region};
  const resources = publisherTemplate(regionConfig,provenance).Resources;
  const locals = projectDnsAccess({...installation,region,projectDns});
  const site = siteTarget(['publish',host],{...worker,...locals.env,AWS_REGION:region});
  assert.equal(site.publisher,'arn:aws:lambda:'+region+':'+account+':function:'+resources.Publisher.Properties.FunctionName);
  assert.throws(()=>siteTarget(['publish',host],{...worker,...locals.env}));
  const variables = {...resources.Publisher.Properties.Environment.Variables,SITES:env.SITES,AWS_REGION:region};
  const resource = 'arn:aws:lambda:'+region+':'+account+':function:'+functionName;
  assert.equal(resources.PublisherPermissions.Properties.PolicyDocument.Statement[1].Resource[0],resource);
  const {aws,writes} = fixture();
  aws.tags = async ({Resource})=>{assert.equal(Resource,resource);return {Tags:tags};};
  aws.url = async ()=>({FunctionArn:resource,AuthType:'NONE',FunctionUrl:'https://'+origin+'/'});
  await assert.rejects(publish(payload,variables,aws),/function URL/);
  await assert.rejects(publish(payload,{...variables,AWS_REGION:'us-east-1'},aws),/region/);
  assert.deepEqual(writes,[]);
  const hostname = 'sample.lambda-url.'+region+'.on.aws';
  aws.url = async ()=>({FunctionArn:resource,AuthType:'NONE',FunctionUrl:'https://'+hostname+'/'});
  await publish(payload,variables,aws);
  assert.equal(writes[0].DistributionConfig.Origins.Items[0].DomainName,hostname);
  assert.equal(writes[0].DistributionConfig.ViewerCertificate.ACMCertificateArn,certificateArn);
});

test('native mapped publisher creates a CNAME once, refuses conflicts and never uses the legacy DNS role', async () => {
  assert.throws(()=>projectDnsAccess({...installation,projectDns:{...projectDns,nativeRecords:{createOnly:[host]}}}),/createOnly/);
  const native = projectDnsAccess({...installation,projectDns:{...projectDns,nativeRecords:{createOnly:[host,'board']}}});
  const vars = {...worker,...native.env,PEROTTINO_PROJECT_DNS_ROLE_ARN:undefined,PEROTTINO_PROJECT_DNS_STACK_PREFIX:undefined};
  const site = siteTarget(['publish',host],vars);
  assert.equal(site.stack,undefined);
  assert.throws(()=>siteTarget(['publish',host],{...worker,...native.env}));
  assert.throws(()=>siteTarget(['publish',host],{...vars,PEROTTINO_PROJECT_DNS_CREATE_ONLY:'[]'}));
  const fixtureData = fixture();
  const changes = [];
  const records = [{Name:domain+'.',Type:'NS'}];
  const deps = {
    invoke: event=>publish(event,env,fixtureData.aws),
    resolve: async ()=>[target],
    aws: async (service,op,input)=>{
      if (service==='lambda' && op==='list-tags') return {Tags:{...provenance.tags,...tags}};
      assert.equal(service,'route53');
      assert.equal(input.HostedZoneId,projectDns.zoneId);
      if (op==='list-resource-record-sets') return {ResourceRecordSets:records};
      assert.equal(op,'change-resource-record-sets');
      changes.push(...input.ChangeBatch.Changes);
    },
  };
  assert.match((await publishSite(site,deps)).next,/propagation/);
  assert.deepEqual(changes,[{Action:'CREATE',ResourceRecordSet:{
    Name:alias+'.',Type:'CNAME',TTL:60,ResourceRecords:[{Value:target+'.'}],
  }}]);
  const expected=changes[0].ResourceRecordSet;
  records.push({...expected,ResourceRecords:[{Value:'another.cloudfront.net.'}]});
  await assert.rejects(publishSite(site,deps),/already in use/);
  records[1]=expected;
  assert.equal((await publishSite(site,deps)).enabled,true);
  assert.equal(changes.length,1);
});

test('delegated DNS permits mapped child names but rejects protected, malformed and mixed configurations', () => {
  const direct = projectDnsAccess({...installation,projectDns:{...projectDns,protectedRecords:['admin.'+domain]}});
  const vars = {...worker,...direct.env,PEROTTINO_PROJECT_DNS_ROLE_ARN:undefined,PEROTTINO_PROJECT_DNS_STACK_PREFIX:undefined};
  const select = overrides => siteTarget(['publish',host],{...vars,...overrides});
  const site = select();
  assert.equal(site.alias,alias);
  assert.equal(site.stack,undefined);
  assert.equal(site.role,undefined);
  assert.equal(select({PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS:'[]'}).alias,alias);
  for (const reserved of [[alias],[alias.toUpperCase()+'.'],['other.example.org'],[null],{},'invalid']) {
    assert.throws(()=>select({PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS:JSON.stringify(reserved)}));
  }
  assert.throws(()=>select({PEROTTINO_PROJECT_DNS_CREATE_ONLY:JSON.stringify([host])}));
  assert.throws(()=>select({PEROTTINO_PROJECT_DNS_RECORD_PREFIX:undefined}));
  assert.throws(()=>select(worker));
});
