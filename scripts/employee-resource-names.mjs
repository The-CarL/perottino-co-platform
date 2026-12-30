// Offline maintenance command. Point at a local copy of AWS's machine-readable
// Service Authorization Reference. Review the resulting changes before release.
// https://servicereference.us-east-1.amazonaws.com/v1/service-list.json
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir] = process.argv.slice(2);
if (!dir) throw new Error('Supply the local service reference directory');
const read = name => JSON.parse(readFileSync(join(dir,name+'.json'),'utf8'));
const names = {};
for (const service of read('service-list').map(x=>x.service).sort()) {
  if (!/^[a-z0-9-]+$/.test(service)) throw new Error('Invalid service prefix');
  const ref = read(service);
  if (ref.Name!==service) throw new Error('Reference service mismatch');
  const formats = new Set();
  for (const action of ref.Actions) {
    const kind = action.Annotations?.Properties;
    if (!/^Create(?!Or)/.test(action.Name) || kind?.IsTaggingOnly!==false ||
        kind.IsPermissionManagement!==false || action.Resources?.length!==1 ||
        !action.ActionConditionKeys?.includes('aws:RequestTag/${TagKey}')) continue;
    const resource = ref.Resources.find(r=>r.Name===action.Resources[0].Name);
    if (!resource?.ConditionKeys?.includes('aws:ResourceTag/${TagKey}')) continue;
    for (const format of resource.ARNFormats) {
      const base='arn:${Partition}:'+service+':${Region}:${Account}:';
      if (!format.startsWith(base)) continue;
      // A single caller-chosen name with no parent, account, or generated ID
      // placeholder. The project prefix is inserted directly before that name.
      const path=format.slice(base.length);
      if (/^(?:[a-zA-Z0-9_-]+[:/])?\$\{[a-zA-Z0-9]*[nN]ame\}$/.test(path))
        formats.add(path.split('$')[0]);
    }
  }
  if (formats.size) names[service]=[...formats].sort();
}
console.log(JSON.stringify(names,null,2));
