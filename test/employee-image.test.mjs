import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const read = file => readFileSync(new URL('../' + file,import.meta.url),'utf8');

test('employee image includes local module dependencies and the documented workspace tools',() => {
  // The resident deliberately receives only a subset of src/. Validate the
  // explicit COPY lists including modules imported lazily during a live turn.
  const copy = read('Dockerfile').split('\n')
    .map(line=>line.replace(/^COPY --chmod=\d+ /,'COPY '))
    .filter(line => /^COPY (src|scripts|infra)\//.test(line));
  const sources = new Set(copy.flatMap(line => line.split(/\s+/).slice(1,-1)));
  const context = read('.dockerignore').split('\n');
  for (const file of ['src/resident.mjs','src/company-worker.mjs','src/workspace-runtime.mjs',
    'scripts/workspace.mjs','scripts/employee.mjs','scripts/employee-inbox.mjs',
    'scripts/publish-site.mjs','infra/WORKSPACE.md','infra/RESIDENT-TOOLS.md']) {
    assert.ok(sources.has(file),'Missing employee image file ' + file);
  }
  for (const cli of ['employee','employee-inbox']) {
    assert.ok(read('Dockerfile').includes('ln -s /app/scripts/'+cli+'.mjs /usr/local/bin/'+cli));
    assert.ok(read('scripts/'+cli+'.mjs').startsWith('#!/usr/bin/env node\n'));
  }
  for (const file of sources) {
    const source = read(file);
    if (!file.startsWith('src/')) assert.ok(context.includes('!' + file),'Missing build context entry ' + file);
    if (!file.endsWith('.mjs')) continue;
    for (const [,specifier] of source.matchAll(/(?:import\s*\(?|from)\s*['"](\.[^'"]+\.mjs)['"]/g)) {
      const dependency = join(dirname(file),specifier);
      assert.ok(sources.has(dependency),file + ' requires ' + dependency + ' in the employee image');
    }
  }
});

test('Lambda build context includes each JSON module imported by application code', () => {
  const context = read('.dockerignore').split('\n');
  assert.match(read('Dockerfile.lambda'), /^COPY src\/ \.\/src\/$/m);
  for (const file of readdirSync(new URL('../src/', import.meta.url)).filter(name => name.endsWith('.mjs'))) {
    for (const [,specifier] of read('src/' + file).matchAll(/(?:import\s*\(?|from)\s*['"](\.[^'"]+\.json)['"]/g)) {
      const dependency = join('src',specifier);
      assert.ok(context.lastIndexOf('!' + dependency) > context.lastIndexOf('src/**'),
        file + ' requires ' + dependency + ' in the Lambda build context');
      JSON.parse(read(dependency));
    }
  }
});
