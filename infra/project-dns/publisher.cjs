'use strict';
// Inlined into the operator stack. The function accepts no URLs, CloudFront
// configuration, DNS records, policies, or arbitrary AWS operations.
class BindingError extends Error {}
function check(ok, message) { if (!ok) throw new BindingError(message); }

async function verifiedOrigin(site, env, aws) {
  check(/^[a-z]{2}-[a-z]+-\d+$/.test(env.REGION) && (!env.AWS_REGION || env.REGION === env.AWS_REGION),
    'Publisher must run in the configured origin region.');
  const arn = 'arn:aws:lambda:' + env.REGION + ':' + env.ACCOUNT + ':function:' + site.functionName;
  const { Tags } = await aws.tags({ Resource: arn });
  check(Tags?.['factory:s'] === env.SCOPE && Tags['perottino:assessment'] === env.SCOPE &&
    Tags['perottino:purpose'] === 'project-workload', 'Origin lacks installation ownership tags.');
  const url = await aws.url({ FunctionName: arn });
  check(url.FunctionArn === arn && url.AuthType === 'NONE' &&
    /^https:\/\/[a-z0-9]+\.lambda-url\.([a-z0-9-]+)\.on\.aws\/$/.exec(url.FunctionUrl)?.[1] === env.REGION,
    'Mapped function needs an unqualified public HTTPS function URL.');
  return new URL(url.FunctionUrl).hostname;
}

exports.publish = async function publish(event, env, aws) {
  const { action, host, functionName, domain } = event ?? {};
  check(event && Object.keys(event).sort().join() === 'action,domain,functionName,host' &&
    ['publish', 'status', 'disable'].includes(action), 'Unsupported HTTPS operation.');
  const site = JSON.parse(env.SITES).find(s => s.host === host && s.functionName === functionName);
  check(site && domain === env.DOMAIN, 'Site does not match the operator configuration.');
  const alias = host + '.' + domain, Id = site.id;
  const { Distribution: dist, ETag } = await aws.get({ Id });
  const conf = dist.DistributionConfig, origin = conf.Origins.Items[0];
  const viewer = conf.ViewerCertificate, behavior = conf.DefaultCacheBehavior;
  check(dist.Id === Id && dist.ARN === 'arn:aws:cloudfront::' + env.ACCOUNT + ':distribution/' + Id &&
    /^[a-z0-9]+\.cloudfront\.net$/.test(dist.DomainName) && ETag &&
    conf.Aliases.Quantity === 1 && conf.Aliases.Items[0] === alias &&
    viewer.ACMCertificateArn === env.CERTIFICATE && viewer.MinimumProtocolVersion === 'TLSv1.2_2021' &&
    conf.Origins.Quantity === 1 && origin.Id === 'app' && !origin.OriginPath &&
    origin.CustomOriginConfig?.OriginProtocolPolicy === 'https-only' &&
    behavior.TargetOriginId === 'app' && behavior.ViewerProtocolPolicy === 'https-only' &&
    !conf.CacheBehaviors?.Quantity && !conf.OriginGroups?.Quantity,
    'Distribution no longer matches the operator configuration.');
  const result = { alias, functionName, target: dist.DomainName, enabled: conf.Enabled, status: dist.Status };
  if (action === 'status') return result;
  const enabled = action === 'publish';
  const hostname = enabled ? await verifiedOrigin(site, env, aws) : env.PLACEHOLDER;
  if (conf.Enabled === enabled && origin.DomainName === hostname) return result;
  const update = await aws.update({ Id, IfMatch: ETag, DistributionConfig: {
    ...conf, Enabled: enabled, Origins: { ...conf.Origins, Items: [{ ...origin, DomainName: hostname }] },
  } });
  return { ...result, enabled, status: update.Distribution.Status };
};

exports.handler = async event => {
  const { CloudFrontClient, GetDistributionCommand, UpdateDistributionCommand } = require('@aws-sdk/client-cloudfront');
  const { LambdaClient, ListTagsCommand, GetFunctionUrlConfigCommand } = require('@aws-sdk/client-lambda');
  const cloudfront = new CloudFrontClient({}), lambda = new LambdaClient({});
  try {
    const result = await exports.publish(event, process.env, {
      get: input => cloudfront.send(new GetDistributionCommand(input)),
      update: input => cloudfront.send(new UpdateDistributionCommand(input)),
      tags: input => lambda.send(new ListTagsCommand(input)),
      url: input => lambda.send(new GetFunctionUrlConfigCommand(input)),
    });
    console.log(JSON.stringify({ operation: event.action, alias: result.alias, status: result.status, enabled: result.enabled }));
    return result;
  } catch (error) {
    const reason = error instanceof BindingError ? error.message :
      (error.name === 'ResourceNotFoundException' ? 'Create the mapped Lambda function and its public URL first.' :
        'AWS rejected the HTTPS operation. Check the publisher logs and retry with current status.');
    console.error(JSON.stringify({ reason, error: error.name, requestId: error.$metadata?.requestId }));
    return { error: reason };
  }
};
