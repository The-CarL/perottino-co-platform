import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { check } from './check.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'platform-records-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = 'docs/iterations/003-example/'
  mkdirSync(join(root, dir), {recursive: true})
  const put = (file, value) => writeFileSync(join(root, file), value)
  const index = new Set()
  const phase = value => put('docs/STATE.md', [
    'Iteration: 003-example', 'Updated: 2026-12-21T10:05Z', 'Next: Evaluate scope', 'Phase: ' + value,
  ].join('\n'))
  const record = (name, status, sha = 'pending') => {
    index.add('[' + name + '](003-example/' + name + '.md)')
    put('docs/iterations/README.md', [...index].join('\n'))
    const template = readFileSync(join(import.meta.dirname, '../templates', name + '.md'), 'utf8')
    put(dir + name + '.md', template.replace('<NNN>', '003').replace(/<[^>]+>/g, 'Example')
      .replace(/^Status: .+$/m, 'Status: ' + status).replace('Platform release: pending', 'Platform release: ' + sha))
  }
  put('docs/FEATURES.md', '1. [ ] Example')
  put('BUGS.md', '## BUG-001 · Example')
  phase('design')
  record('design', 'proposed')
  return {root, put, phase, record, errors: () => check(root).errors}
}

test('a proposal needs no invented release or assessment', t => {
  const {errors, phase} = fixture(t)
  assert.deepEqual(errors(), [])
  phase('build')
  assert.match(errors().join(), /still proposed/)
})

test('the templates cover preparation, monitoring and review', t => {
  const {errors, phase, record} = fixture(t)
  record('design', 'accepted')
  phase('prepare')
  assert.match(errors().join(), /Missing .*assessment.md/)
  record('assessment', 'planned')
  assert.deepEqual(errors(), [])
  phase('monitor')
  assert.match(errors().join(), /requires an active run/)
  record('assessment', 'active')
  assert.match(errors().join(), /missing release SHA/)
  record('assessment', 'active', 'a'.repeat(40))
  assert.deepEqual(errors(), [])
  phase('analyze')
  record('assessment', 'concluded', 'a'.repeat(40))
  assert.match(errors().join(), /retrospective/)
  record('retrospective', 'draft')
  assert.deepEqual(errors(), [])
  phase('review')
  record('retrospective', 'reviewed')
  assert.deepEqual(errors(), [])
})

test('numbering conflicts, wrong record and unfilled fields are reported', t => {
  const {errors, put} = fixture(t)
  put('docs/FEATURES.md', '1. [ ] One\n1. [ ] Two')
  put('BUGS.md', '## BUG-001 · One\n## BUG-001 · Two')
  put('docs/iterations/003-example/design.md', '# 004 · Wrong\nStatus: proposed\n<Objective>')
  const found = errors().join()
  for (const expected of ['Feature IDs', 'Bug IDs', 'wrong iteration ID', 'unfilled', 'empty section']) {
    assert.ok(found.includes(expected), expected)
  }
})

test('a historical baseline needs the full set of source records', t => {
  const {errors, record} = fixture(t)
  record('design', 'reconstructed')
  assert.match(errors().join(), /Missing .*retrospective/)
  record('assessment', 'reconstructed', 'b'.repeat(40))
  record('retrospective', 'reconstructed')
  assert.deepEqual(errors(), [])
})

test('only a reconstruction with a stated evidence gap can use an unknown release', t => {
  const {errors, record, phase} = fixture(t)
  record('design', 'reconstructed')
  record('retrospective', 'reconstructed')
  record('assessment', 'reconstructed', 'pending')
  assert.match(errors().join(), /missing release SHA/)
  record('assessment', 'reconstructed', 'unknown')
  assert.match(errors().join(), /Release gap/)
  const missing = 'unknown\n\nRelease gap: No hosted receipt survived.'
  record('assessment', 'reconstructed', missing)
  assert.deepEqual(errors(), [])
  record('design', 'accepted')
  record('retrospective', 'draft')
  for (const [stage, status] of [['prepare', 'planned'], ['monitor', 'active'], ['review', 'concluded']]) {
    phase(stage)
    record('assessment', status, missing)
    assert.match(errors().join(), /missing release SHA/)
  }
})

test('every run record belongs to a numbered folder and is reachable from the index', t => {
  const {root, errors, put, record} = fixture(t)
  record('design', 'accepted')
  record('assessment', 'planned')
  put('docs/iterations/README.md', '[Design](003-example/design.md)')
  assert.match(errors().join(), /assessment.md .*missing link in iteration index/)
  mkdirSync(join(root, 'docs/history/old-run'), {recursive: true})
  put('docs/history/old-run/assessment.md', '# Old run · Assessment\n\nStatus: reconstructed')
  assert.match(errors().join(), /outside docs\/iterations/)
})

test('the capture phase requires follow-up and delivery evidence in the run records', t => {
  const {root, errors, put, record, phase} = fixture(t)
  record('design', 'accepted')
  record('assessment', 'concluded', 'c'.repeat(40))
  record('retrospective', 'draft')
  phase('capture')
  assert.deepEqual(errors(), [])
  for (const [file, section] of [['assessment', 'Delivery evidence'], ['retrospective', 'Follow-up']]) {
    const location = 'docs/iterations/003-example/' + file + '.md'
    put(location, readFileSync(join(root, location), 'utf8').split('## ' + section)[0])
    assert.ok(errors().some(error => error.includes('empty section ' + section)))
  }
})
