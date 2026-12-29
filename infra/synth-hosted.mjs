import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { synthHosted } from './hosted.mjs';
import { workerBoundaryCandidate } from './worker-boundary.mjs';

const { values } = parseArgs({ options: { 'prepare-credentials': { type:'boolean' }, config: { type: 'string' }, provenance: { type: 'string' },
  'boundary-source': { type: 'string' }, 'boundary-sha256': { type: 'string' },
  outdir: { type: 'string', default: 'cdk.hosted.out' } } });
if (Boolean(values.config) !== Boolean(values.provenance)) throw new Error('Supply both private config and provenance');
const source = values['boundary-source'], sha256 = values['boundary-sha256'];
if ((source !== undefined || sha256 !== undefined) && !(source && sha256 && values.config))
  throw new Error('Worker boundary review needs private config, provenance, boundary-source and boundary-sha256.');
const read = (file, sample) => JSON.parse(readFileSync(file ?? new URL(sample, import.meta.url), 'utf8'));
let config = read(values.config, './example-hosted.json');
const provenance = read(values.provenance, './example-provenance.json');
if (values['prepare-credentials']) {
  if (!values.config || source) throw new Error('Credential deployment requires private inputs and a separate boundary review.');
  process.umask(0o077);
  const { prepareCredentials } = await import('./credential-bootstrap.mjs');
  config = await prepareCredentials(config, provenance);
  console.log('Projects writer ' + (config.projectsGitSecretArn ? 'referenced' : 'awaiting owner input'));
}
const stack = synthHosted(config, provenance, resolve(values.outdir));
if (source) {
  const proposal = workerBoundaryCandidate(config, stack.template, readFileSync(source), sha256);
  // Keep this private, detached proposal out of CDK's deployable assembly.
  const output = resolve(values.outdir, 'worker-boundary.review.json');
  writeFileSync(output, JSON.stringify(proposal) + '\n', { flag:'wx', mode:0o600 });
  console.log('Detached worker boundary proposal written to ' + output);
}
// Keep the staged S3 template deterministic and record the digest of these exact bytes.
writeFileSync(stack.templateFullPath, JSON.stringify(stack.template) + '\n');
console.log((values.config ? 'Hosted template' : 'Example hosted template') + ' written to ' + stack.templateFullPath);
