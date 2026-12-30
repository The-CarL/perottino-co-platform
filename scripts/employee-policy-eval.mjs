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
  assert.match(operator, /^(?:(?:ForAllValues|ForAnyValue):)?(?:String(?:Not)?(?:Like|Equals(?:IgnoreCase)?)|Bool|Arn(?:Not)?Like|Arn(?:Not)?Equals|NumericLessThanEquals|Null)(?:IfExists)?$/);
  const absent = actual === undefined || actual?.length === 0;
  if (check === 'Null') return absent === (required === 'true');
  const negative = check.includes('Not');
  if (absent) return set ? set === 'ForAllValues' : op.endsWith('IfExists') || negative;
  const method = set === 'ForAllValues' ? 'every' : 'some';
  return list(actual)[method](value => {
    const found = list(required).some(expected => {
      switch (check) {
        case 'StringLike': case 'StringNotLike': case 'ArnLike': case 'ArnNotLike': return matches(expected, value);
        case 'StringEquals': case 'StringNotEquals': case 'ArnEquals': case 'ArnNotEquals': case 'Bool': return String(value) === expected;
        case 'StringEqualsIgnoreCase': case 'StringNotEqualsIgnoreCase': return value.toLowerCase() === expected.toLowerCase();
        case 'NumericLessThanEquals': return Number(value) <= Number(expected);
        default: assert.fail('Unhandled IAM operator ' + operator);
      }
    });
    return negative ? !found : found;
  });
}

// Reject malformed selectors before matching or comparing a snapshot. An
// empty NotAction array would otherwise cover every possible operation.
export function actionSelector(rule) {
  const except = Object.hasOwn(rule, 'NotAction');
  assert.ok(['Allow','Deny'].includes(rule.Effect) && except !== Object.hasOwn(rule, 'Action'),
    'Expected Allow or Deny and exactly one of Action and NotAction');
  const actions = list(except ? rule.NotAction : rule.Action);
  assert.ok(actions.length, 'Empty IAM action selector');
  for (const pattern of actions)
    assert.ok(typeof pattern === 'string' && /^(?:\*|[a-z0-9-]+:[a-z0-9*?]+)$/i.test(pattern),
      'Invalid IAM action selector');
  return { except, actions };
}

export function decisionFor(policy, action, resource, context) {
  assert.match(action, /^[a-z0-9-]+:[a-z0-9_-]+$/i, 'Expected a concrete IAM action');
  const operation = action.toLowerCase();
  const values = new Map(Object.entries(context).map(([name, value]) => [name.toLowerCase(), value]));
  let found = false;
  for (const rule of policy) {
    const { except, actions } = actionSelector(rule);
    const exclusion = Object.hasOwn(rule,'NotResource');
    if (exclusion) assert.ok(rule.Effect==='Deny' && !Object.hasOwn(rule,'Resource') &&
      list(rule.NotResource).length && list(rule.NotResource).every(r=>typeof r==='string' && r.length));
    else assert.ok(rule.Resource);
    // Complement the entire list before testing resources and conditions.
    if (actions.some(pattern => matches(pattern.toLowerCase(), operation)) === except) continue;
    if (exclusion ? list(rule.NotResource).some(pattern=>matches(pattern,resource)) : !list(rule.Resource).some(pattern=>matches(pattern,resource))) continue;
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
