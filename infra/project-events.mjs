function eventScope({ account, region, scope, prefix, tags }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
      typeof prefix !== 'string' || prefix.length >= 64 ||
      (prefix !== 'factory-' + scope + '-r-work-' && !/^[a-z][a-z0-9-]{0,31}-app-$/.test(prefix)) ||
      tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload' || Object.keys(tags).length !== 3)
    throw new Error('Invalid project event scope');
  const arn = (service, kind = '') => 'arn:aws:' + service + ':' + region + ':' + account + ':' + kind + prefix + '*';
  const keys = kind => Object.fromEntries(Object.entries(tags).map(([k, v]) => ['aws:' + kind + 'Tag/' + k, v]));
  return {
    bus: arn('events', 'event-bus/'),
    // Requiring the slash between two names excludes every default bus rule.
    rule: arn('events', 'rule/') + '/' + prefix + '*',
    targets: [arn('sqs'), arn('sns'), arn('lambda', 'function:')],
    request: keys('Request'), owned: keys('Resource'),
  };
}

export function projectEventStatements(options) {
  const { bus, rule, request, owned, targets } = eventScope(options);
  const mapping = 'arn:aws:lambda:' + options.region + ':' + options.account + ':event-source-mapping:*';
  const create = { ...request, 'aws:RequestTag/perottino:integration': 'sqs-lambda' };
  const integration = { ...owned, 'aws:ResourceTag/perottino:integration': 'sqs-lambda' };
  return [
    { Effect: 'Allow', Action: ['events:ListEventBuses','events:ListRules','lambda:ListEventSourceMappings'],
      Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': options.region } } },
    // Lambda checks the destination function on create. The employee must
    // verify the source queue. A fresh mapping receives an AWS-generated UUID.
    { Effect:'Allow', Action:'lambda:CreateEventSourceMapping', Resource:'*',
      Condition:{ StringEquals:{ ...create, 'aws:RequestedRegion':options.region },
        ArnLike:{ 'lambda:FunctionArn':targets[2] } } },
    // Lambda generates the UUID. A request tag alone cannot prove that this
    // is a new mapping. Require existing ownership even for the tagging check.
    { Effect:'Allow', Action:'lambda:TagResource', Resource:mapping,
      Condition:{ StringEquals:{ ...create, ...integration } } },
    { Effect: 'Allow', Action: 'lambda:ListTags', Resource: mapping, Condition: { StringEquals: integration } },
    { Effect: 'Allow', Action: ['lambda:GetEventSourceMapping','lambda:UpdateEventSourceMapping','lambda:DeleteEventSourceMapping'],
      Resource: mapping, Condition: { StringEquals: integration, ArnLike: { 'lambda:FunctionArn': targets[2] } } },
    { Effect: 'Allow', Action: ['events:CreateEventBus', 'events:PutRule', 'events:TagResource'], Resource: [bus, rule],
      Condition: { StringEquals: request, StringEqualsIfExists: owned } },
    // PutRule updates can omit tags. Never let a worker replace ownership,
    // change bus permissions or attach a target outside the project.
    { Effect: 'Allow', Action: 'events:*', Resource: [bus, rule],
      Condition: { StringEquals: owned, StringEqualsIfExists: request,
        'ForAllValues:ArnLike': { 'events:TargetArn': targets } } },
    { Effect: 'Deny', Action: ['events:PutPermission', 'events:RemovePermission', 'events:UntagResource'], Resource: '*' },
    // ForAllValues matches an absent key. Only PutTargets requires a list.
    { Effect: 'Deny', Action: 'events:PutTargets', Resource: '*',
      Condition: { Null: { 'events:TargetArn': 'true' } } },
  ];
}

export function projectEventRuntimeStatements(options) {
  const { bus, owned } = eventScope(options);
  return [
    { Effect: 'Allow', Action: 'events:PutEvents', Resource: bus, Condition: { StringEquals: owned } },
    // X-Ray ingestion has no per-resource ARNs. Keep the two write-only
    // calls regional, without trace reads, sampling or account configuration.
    { Effect: 'Allow', Action: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'], Resource: '*',
      Condition: { StringEquals: { 'aws:RequestedRegion': options.region } } },
  ];
}
