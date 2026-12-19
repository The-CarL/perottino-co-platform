import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import reference from './project-lifecycle-reference.json' with { type:'json' };

export { allows } from '../scripts/employee-policy-eval.mjs';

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
