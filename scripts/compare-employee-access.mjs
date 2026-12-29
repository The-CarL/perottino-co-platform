// Offline change review. Compare trusted private snapshots from two releases,
// never import or execute code referenced by a snapshot. This compares the
// declared identity policy. It cannot establish effective permission in AWS.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { WORKER_POLICY_LIMIT } from '../infra/project-permissions.mjs';
import { actionSelector } from './employee-policy-eval.mjs';

const roleIds = ['WorkerRole', 'ExecutionRole', 'ManagerRole', 'ProjectRuntimeRole', 'ApplicationEcsExecutionRole',
  'ApplicationEcsTaskRole', 'ApplicationCodeBuildRole', 'ApplicationStatesRole'];
const record = obj => obj !== null && typeof obj === 'object' && !Array.isArray(obj);
const json = value => JSON.stringify(value, (_, item) => record(item)
  ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
const hash = text => createHash('sha256').update(text).digest('hex');
const digest = value => hash(json(value));
const list = value => Array.isArray(value) ? value : [value];
function requireValue(value, message = 'Incomplete employee access snapshot.') {
  if (!value) throw new Error(message);
}
function conditions(source) {
  if (source === undefined) return null;
  requireValue(record(source) && Object.keys(source).length);
  return Object.fromEntries(Object.entries(source).map(([op, keys]) => {
    requireValue(record(keys) && Object.keys(keys).length);
    return [op, Object.fromEntries(Object.entries(keys).map(([key, values]) => {
      // An IAM condition's value list is unordered. Arrays inside Fn::Join
      // and other CloudFormation expressions must retain their order.
      const entries = [...new Set(list(values).map(json))].sort();
      requireValue(entries.length);
      return [key, entries];
    }))];
  }));
}

// IAM statements apply each action to each resource. Compare those pairs,
// independent of document packing, duplicate statements, ordering and Sids.
// Never print ARNs, conditions, tag values, templates or inline policy bodies.
function rules(documents) {
  const result = { Allow: new Map(), Deny: new Map() };
  for (const doc of documents) {
    requireValue(doc?.Version === '2012-10-17' && list(doc.Statement).length);
    for (const s of list(doc.Statement)) {
      const exclusion = record(s) && Object.hasOwn(s,'NotResource');
      requireValue(record(s) &&
        Object.keys(s).every(k => ['Effect', 'Action', 'NotAction', 'Resource', 'NotResource', 'Condition', 'Sid'].includes(k)) &&
        (!exclusion || (s.Effect==='Deny' && !Object.hasOwn(s,'Resource') && list(s.NotResource).every(t=>typeof t==='string' && t.length || record(t)))) &&
        list(s.Resource ?? s.NotResource).length, 'Unsupported employee IAM statement.');
      const { except, actions } = actionSelector(s);
      // Splitting a NotAction list creates independent complements that can
      // grant every action when combined. Preserve it as a single selector.
      const selectors = except
        ? ['NotAction(' + [...new Set(actions.map(a => a.toLowerCase()))].sort().join(',') + ')']
        : actions;
      const condition = s.Condition === undefined ? null : digest(conditions(s.Condition));
      // A NotResource list is a single complement, just like NotAction.
      const targets=exclusion ? [{ except:list(s.NotResource).map(json).sort() }] : list(s.Resource);
      for (const target of targets) {
        requireValue((typeof target === 'string' && target.length) || record(target));
        const scope = exclusion ? 'except' : record(target) ? 'expression' : target === '*' ? 'all' : /[*?]/.test(target) ? 'pattern' : 'exact';
        const resource = digest(exclusion ? { NotResource:target } : target);
        for (const action of selectors) {
          result[s.Effect].set(json([action.toLowerCase(), resource, condition]), { action, scope, resource, condition });
        }
      }
    }
  }
  return result;
}

function snapshot({ template, policies, obligations }) {
  const resources = template?.Resources;
  const worker = resources?.WorkerRole?.Properties;
  const attached = worker?.ManagedPolicyArns;
  requireValue(resources?.WorkerRole?.Type === 'AWS::IAM::Role' && /^\/factory\/[a-z0-9-]+\/$/.test(worker?.Path) &&
    Array.isArray(policies) && Array.isArray(attached) && attached.length > 0 && attached.length <= WORKER_POLICY_LIMIT &&
    new Set(attached).size === attached.length && Array.isArray(worker.Policies) && worker.Policies.length);
  requireValue(json(resources.WorkerTask?.Properties?.TaskRoleArn) === json({ 'Fn::GetAtt': ['WorkerRole', 'Arn'] }),
    'Task does not reference the employee role.');
  // worker-policy-update emits content-addressed documents. Read only the
  // attached employee policies, never other roles' documents in the receipt.
  const documents = attached.map(arn => {
    const matches = policies.filter(p => p?.arn === arn);
    const body = matches[0]?.document;
    requireValue(matches.length === 1 && record(body) && typeof arn === 'string' &&
      /^arn:aws:iam::\d{12}:policy\/factory\/[a-z0-9-]+\/[a-z0-9-]+-employee-[a-z0-9-]+-[a-f0-9]{16}$/.test(arn) &&
      arn.includes(':policy' + worker.Path) && arn.endsWith('-' + hash(JSON.stringify(body)).slice(0, 16)),
    'Employee policy attachment or content hash mismatch.');
    return body;
  });
  const account = attached[0].split(':')[4];
  requireValue(attached.every(arn => arn.split(':')[4] === account));
  const workerRules = rules([...documents, ...worker.Policies.map(p => p.PolicyDocument)]);
  const { ProtectedResourceArns:inventory=[] }=resources.WorkerRole.Metadata ?? {};
  requireValue(Array.isArray(inventory) && new Set(inventory).size===inventory.length &&
    inventory.every(arn=>typeof arn==='string' && arn.startsWith('arn:aws:') && !/[*?]/.test(arn) &&
      workerRules.Deny.has(json(['*',digest(arn),null]))),
    'Protected resource inventory is invalid or missing unconditional worker denies.');
  const roles = new Map();
  for (const id of roleIds) {
    const role = resources[id];
    if (!role) continue;
    const p = role.Properties;
    requireValue(role.Type === 'AWS::IAM::Role' && p?.Path && p.AssumeRolePolicyDocument && p.PermissionsBoundary);
    roles.set(id, {
      identity: digest([p.Path, p.RoleName]), boundary: digest(p.PermissionsBoundary),
      trust: digest(p.AssumeRolePolicyDocument), attachments: digest([...(p.ManagedPolicyArns ?? [])].sort()),
      // The worker's inline grants are included in the normalized comparison.
      ...(id === 'WorkerRole' ? { inventory: digest([...inventory].sort()) } : { inline: digest(p.Policies ?? []) }),
    });
  }
  const rows = new Map();
  requireValue(Array.isArray(obligations) && obligations.length, 'Missing employee requirements.');
  for (const obligation of obligations) {
    const id = obligation?.id;
    requireValue(typeof id === 'string' && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/.test(id) && !rows.has(id),
      'Missing or duplicate employee requirement.');
    rows.set(id, digest(obligation));
  }
  return { binding: digest([account, worker.Path]), ...workerRules, roles, obligations: rows };
}

const difference = (a, b) => [...a.keys()].filter(k => !b.has(k)).sort();
function compareRules(a, b) {
  return { added: difference(b, a).map(k => b.get(k)), removed: difference(a, b).map(k => a.get(k)) };
}

function compareEntries(a, b, fields) {
  const changed = [...a.keys()].sort().filter(k => b.has(k) && json(a.get(k)) !== json(b.get(k))).map(id => {
    const old = a.get(id), current = b.get(id);
    return fields ? { id, fields: Object.keys(current).filter(key => current[key] !== old[key]) }
      : { id, before: old, after: current };
  });
  return { added: difference(b, a), removed: difference(a, b), changed };
}

export function compareEmployeeAccess(before, after) {
  const a = snapshot(before), b = snapshot(after);
  requireValue(a.binding === b.binding, 'Cannot compare different installations.');
  const changes = {
    grants: compareRules(a.Allow, b.Allow), denies: compareRules(a.Deny, b.Deny),
    roles: compareEntries(a.roles, b.roles, true), obligations: compareEntries(a.obligations, b.obligations, false),
  };
  const changed = Object.values(changes).some(group => Object.values(group).some(entries => entries.length));
  return { kind: 'employee-access-diff', version: 1, changed, ...changes };
}

export function runComparison(args, output, error) {
  try {
    const { values } = parseArgs({ args, options: {
      before: { type: 'string' }, after: { type: 'string' }, output: { type: 'string' },
    } });
    const read = path => JSON.parse(readFileSync(path, 'utf8'));
    const diff = compareEmployeeAccess(read(values.before), read(values.after));
    const text = JSON.stringify(diff, null, 2) + '\n';
    if (values.output) writeFileSync(values.output, text, { mode: 0o600, flag: 'wx' });
    else output(text);
    return 0;
  } catch {
    // Filesystem errors and parser errors can include private paths and input.
    error('Unable to compare employee access. Check private --before and --after files and new --output path.');
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = runComparison(process.argv.slice(2), text => process.stdout.write(text), console.error);
}
