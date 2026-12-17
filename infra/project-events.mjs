function eventScope({ account, region, scope, prefix, tags }) {
  if (!/^\d{12}$/.test(account) || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
      !/^[a-z][a-z0-9-]+-(?:work|app)-$/.test(prefix) || prefix.length >= 64 ||
      tags?.['factory:s'] !== scope || tags['perottino:assessment'] !== scope ||
      tags['perottino:purpose'] !== 'project-workload') throw new Error('Invalid project event scope');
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
  return [
    { Effect: 'Allow', Action: ['events:CreateEventBus', 'events:PutRule', 'events:TagResource'], Resource: [bus, rule],
      Condition: { StringEquals: request, StringEqualsIfExists: owned } },
    // PutRule also updates existing rules, for which AWS ignores request tags.
    { Effect: 'Allow', Action: 'events:PutRule', Resource: rule,
      Condition: { StringEquals: owned, StringEqualsIfExists: request } },
    { Effect: 'Allow', Action: ['events:DescribeEventBus', 'events:UpdateEventBus', 'events:DeleteEventBus', 'events:PutEvents',
      'events:DescribeRule', 'events:EnableRule', 'events:DisableRule', 'events:DeleteRule',
      'events:ListTagsForResource', 'events:ListTargetsByRule', 'events:RemoveTargets'], Resource: [bus, rule],
      Condition: { StringEquals: owned } },
    // The destination still needs its own resource policy for events.amazonaws.com.
    // Require a populated list and validate every destination in a batch.
    { Effect: 'Allow', Action: 'events:PutTargets', Resource: rule,
      Condition: { StringEquals: owned, 'ForAllValues:ArnLike': { 'events:TargetArn': targets },
        Null: { 'events:TargetArn': 'false' } } },
  ];
}

// Lambda supports FunctionArn on mapping creation but no EventSourceArn
// condition. Only the employee API may connect the two verified endpoints.
// Keep UUID-based tagging off the worker. The API only sends Tags on create.
export function projectMappingBrokerStatements(options) {
  const { request, owned, targets: [queue, , fn] } = eventScope(options);
  const mapping = 'arn:aws:lambda:' + options.region + ':' + options.account + ':event-source-mapping:*';
  const toFunction = { 'lambda:FunctionArn': fn };
  const create = { ...request, 'aws:RequestTag/perottino:integration': 'sqs-lambda' };
  const existing = { ...owned, 'aws:ResourceTag/perottino:integration': 'sqs-lambda' };
  const regional = { 'aws:RequestedRegion': options.region };
  return [
    { Effect: 'Allow', Action: ['sqs:ListQueueTags', 'lambda:ListTags', 'lambda:GetFunctionConfiguration'],
      Resource: [queue, fn], Condition: { StringEquals: owned } },
    // The API always specifies a single exact queue and function when reconciling.
    { Effect: 'Allow', Action: 'lambda:ListEventSourceMappings', Resource: '*',
      Condition: { StringEquals: regional } },
    { Effect: 'Allow', Action: 'lambda:CreateEventSourceMapping', Resource: '*',
      Condition: { StringEquals: { ...regional, ...create }, ArnLike: toFunction } },
    { Effect: 'Allow', Action: 'lambda:TagResource', Resource: mapping,
      Condition: { StringEquals: create, StringEqualsIfExists: existing } },
    { Effect: 'Allow', Action: 'lambda:ListTags', Resource: mapping, Condition: { StringEquals: existing } },
    { Effect: 'Allow', Action: ['lambda:UpdateEventSourceMapping', 'lambda:DeleteEventSourceMapping'],
      Resource: mapping, Condition: { StringEquals: existing, ArnLike: toFunction } },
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
