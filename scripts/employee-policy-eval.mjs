// Small, fail-closed evaluator for the subset emitted by this repository.
// This checks identity statements only. The service and the target account
// still decide the actual request context, dependencies and boundary.
import assert from 'node:assert/strict';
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

export function decisionFor(policy, action, resource, context) {
  const values = new Map(Object.entries(context).map(([name, value]) => [name.toLowerCase(), value]));
  let found = false;
  for (const rule of policy) {
    const exclusion = Object.hasOwn(rule,'NotResource');
    assert.ok(rule.Action && ['Allow','Deny'].includes(rule.Effect));
    if (exclusion) assert.ok(rule.Effect==='Deny' && !Object.hasOwn(rule,'Resource') &&
      typeof rule.NotResource==='string' && rule.NotResource.length);
    else assert.ok(rule.Resource);
    if (!list(rule.Action).some(pattern => matches(pattern.toLowerCase(), action.toLowerCase()))) continue;
    if (exclusion ? matches(rule.NotResource,resource) : !list(rule.Resource).some(pattern=>matches(pattern,resource))) continue;
    if (!Object.entries(rule.Condition ?? {}).every(([op, checks]) => Object.entries(checks).every(([key, expected]) => {
      const resolve = value => typeof value === 'string' ? value.replace(/\$\{([^}]+)\}/g,
        (_, variable) => values.get(variable.toLowerCase()) ?? '<missing>') : value;
      return condition(op, values.get(key.toLowerCase()), Array.isArray(expected) ? expected.map(resolve) : resolve(expected));
    }))) continue;
    if (rule.Effect === 'Deny') return 'explicitDeny';
    found = true;
  }
  return found ? 'allowed' : 'implicitDeny';
}

export function allows(policy, action, resource, context) {
  return decisionFor(policy,action,resource,context)==='allowed';
}
