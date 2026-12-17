// Small, fail-closed evaluator for the subset emitted by this repository.
// This checks identity statements only. The service and the target account
// still decide the actual request context, dependencies and boundary.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import reference from './project-lifecycle-reference.json' with { type:'json' };

const list = value => Array.isArray(value) ? value : [value];
const patterns = new Map();
function matches(pattern, value) {
  if (!patterns.has(pattern)) {
    const source = pattern.split(/([*?])/).map(p => p === '*' ? '.*' : p === '?' ? '.' : RegExp.escape(p)).join('');
    patterns.set(pattern, new RegExp('^' + source + '$'));
  }
  return patterns.get(pattern).test(value);
}

function condition(operator, actual, required) {
  const [set, op] = operator.includes(':') ? operator.split(':') : [null, operator];
  const check = op.replace(/IfExists$/, '');
  assert.match(operator, /^(?:(?:ForAllValues|ForAnyValue):)?(?:String(?:Not)?(?:Like|Equals(?:IgnoreCase)?)|Bool|ArnLike|ArnEquals|NumericLessThanEquals|Null)(?:IfExists)?$/);
  const absent = actual === undefined || actual?.length === 0;
  if (check === 'Null') return absent === (required === 'true');
  const negative = check.includes('Not');
  if (absent) return set ? set === 'ForAllValues' : op.endsWith('IfExists') || negative;
  const method = set === 'ForAllValues' ? 'every' : 'some';
  return list(actual)[method](value => {
    const found = list(required).some(expected => {
      switch (check) {
        case 'StringLike': case 'StringNotLike': case 'ArnLike': return matches(expected, value);
        case 'StringEquals': case 'StringNotEquals': case 'ArnEquals': case 'Bool': return String(value) === expected;
        case 'StringEqualsIgnoreCase': case 'StringNotEqualsIgnoreCase': return value.toLowerCase() === expected.toLowerCase();
        case 'NumericLessThanEquals': return Number(value) <= Number(expected);
        default: assert.fail('Unhandled IAM operator ' + operator);
      }
    });
    return negative ? !found : found;
  });
}

export function allows(policy, action, resource, context) {
  const values = new Map(Object.entries(context).map(([name, value]) => [name.toLowerCase(), value]));
  let found = false;
  for (const rule of policy) {
    assert.ok(rule.Action && rule.Resource && ['Allow','Deny'].includes(rule.Effect));
    if (!list(rule.Action).some(pattern => matches(pattern.toLowerCase(), action.toLowerCase())) ||
        !list(rule.Resource).some(pattern => matches(pattern, resource))) continue;
    if (!Object.entries(rule.Condition ?? {}).every(([op, checks]) => Object.entries(checks).every(([key, expected]) => {
      const resolve = value => typeof value === 'string' ? value.replace(/\$\{([^}]+)\}/g,
        (_, variable) => values.get(variable.toLowerCase()) ?? '<missing>') : value;
      return condition(op, values.get(key.toLowerCase()), Array.isArray(expected) ? expected.map(resolve) : resolve(expected));
    }))) continue;
    if (rule.Effect === 'Deny') return false;
    found = true;
  }
  return found;
}

// The offline fixture includes only exercised action and ARN-format pairs.
// Its source is AWS's service reference, independent of generated grants.
const formats = new Map();
for (const [service, resources] of Object.entries(reference)) {
  const directory = process.env.PROJECT_AWS_REFERENCE_DIR;
  const data = directory && JSON.parse(readFileSync(join(directory, service + '.json'), 'utf8'));
  if (data) assert.equal(data.Name, service);
  for (const [format, operations] of Object.entries(resources)) {
    const source = format.split(/(\$\{[^}]+\})/).map(part => {
      if (!part.startsWith('$')) return RegExp.escape(part);
      if (['${RoleNameWithPath}', '${LogGroupName}', '${LogStreamName}', '${SecretId}',
        '${RepositoryName}', '${ObjectName}'].includes(part)) return '[^:]+';
      return '[^/:]+';
    }).join('');
    const pattern = new RegExp('^' + source + '$');
    for (const operation of operations.split(' ')) {
      const action = service + ':' + operation;
      if (data) {
        const permission = data.Actions.find(a => a.Name === operation);
        assert.ok(permission, 'Unknown AWS permission ' + action);
        const supported = (permission.Resources ?? []).flatMap(r => data.Resources.find(t => t.Name === r.Name).ARNFormats);
        // AWS marks dataset optional. Publishing a namespace metric has no ARN.
        if (!supported.length || action === 'cloudwatch:PutMetricData') supported.push('*');
        assert.ok(supported.includes(format), action + ' does not accept ' + format);
      }
      if (!formats.has(action)) formats.set(action, []);
      formats.get(action).push(pattern);
    }
  }
}

export function checkResourceType(action, resource) {
  assert.ok(formats.get(action)?.some(pattern => pattern.test(resource)), action + ' does not accept ' + resource);
}
