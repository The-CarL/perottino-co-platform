import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { check } from './check.mjs'
import { evaluate } from './rubric.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'platform-records-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const dir = 'docs/iterations/001-example/'
  mkdirSync(join(root, dir), {recursive: true})
  const put = (file, value) => writeFileSync(join(root, file), value)
  const index = new Set()
  const phase = value => put('docs/STATE.md', [
    'Iteration: 001-example', 'Updated: 2026-12-21T10:05Z', 'Next: Evaluate scope', 'Phase: ' + value,
  ].join('\n'))
  const record = (name, status, sha = 'pending') => {
    const title = name === 'design' ? '001 · Example' : name
    index.add('[' + title + '](001-example/' + name + '.md)')
    put('docs/iterations/README.md', '| 2026-12-19 | — | ' + [...index].join(' · ') + ' | Example |')
    const template = readFileSync(join(import.meta.dirname, '../templates', name + '.md'), 'utf8')
    put(dir + name + '.md', template.replace('<NNN>', '001').replace(/<[^>]+>/g, 'Example')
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

function twoIterations(t) {
  const {root, put, errors} = fixture(t)
  const read = path => readFileSync(join(root, path), 'utf8')
  const index = 'docs/iterations/README.md'
  const first = read(index)
  const second = first.replaceAll('001', '002').replace('12-19', '12-21')
  const state = read('docs/STATE.md')
  mkdirSync(join(root, 'docs/iterations/002-example'))
  put('docs/iterations/002-example/design.md', read('docs/iterations/001-example/design.md').replace('001', '002'))
  put('docs/STATE.md', state.replace('001', '002'))
  const rows = (...lines) => put(index, lines.join('\n'))
  rows(first, second)
  assert.deepEqual(errors(), [])
  return {first, second, rows, put, state, errors}
}

test('a historical backfill cannot follow a newer proposal or leave the current ID behind', t => {
  const {first, second, rows, put, state, errors} = twoIterations(t)
  rows(first, second.replace('12-21', '12-18'))
  assert.match(errors().join(), /starts before/)
  rows(second, first)
  assert.match(errors().join(), /index order/)
  rows(first, second)
  put('docs/STATE.md', state)
  assert.match(errors().join(), /latest iteration/)
})

test('the index requires contiguous IDs, matching titles and one dated row per folder', t => {
  const {first, second, rows, errors} = twoIterations(t)
  for (const bad of [second.replaceAll('002', '003'), second.replace('002 ·', '001 ·'), first]) {
    rows(first, bad)
    assert.match(errors().join(), /matching folder and label/)
  }
  rows(first)
  assert.match(errors().join(), /one dated index row/)
})

test('same-day starts and overlapping windows are valid, reversed or impossible dates fail', t => {
  const {first, second, rows, errors} = twoIterations(t)
  rows(first.replace('12-19', '12-19 → 2026-12-22'), second)
  assert.deepEqual(errors(), [])
  rows(first, second.replace('12-21', '12-19'))
  assert.deepEqual(errors(), [])
  for (const day of ['12-21 → 2026-12-19', '02-30', '12-32']) {
    rows(first, second.replace('12-21', day))
    assert.match(errors().join(), /Invalid UTC date/)
  }
})

test('the templates cover preparation, monitoring and review', t => {
  const {errors, phase, record, root, put} = fixture(t)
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
  const expected = 'Company 0–100/100 (Inconclusive, 0/5 rated) · Product 0–100/100 (Inconclusive, 0 points verified) · Overall Inconclusive'
  assert.equal(check(root).verdict, expected)
  phase('review')
  record('retrospective', 'reviewed')
  assert.match(errors().join(), /expected Verdict:/)
  const path = 'docs/iterations/001-example/retrospective.md'
  const review = readFileSync(join(root, path), 'utf8').replace('Verdict: pending', 'Verdict: ' + expected)
  put(path, review)
  assert.deepEqual(errors(), [])
  put(path, review.replace('Autonomy | Unknown', 'Autonomy | 3'))
  assert.match(errors().join(), /expected Verdict: Company 15–95/)
})

test('numbering conflicts, wrong record and unfilled fields are reported', t => {
  const {errors, put} = fixture(t)
  put('docs/FEATURES.md', '1. [ ] One\n1. [ ] Two')
  put('BUGS.md', '## BUG-001 · One\n## BUG-001 · Two')
  put('docs/iterations/001-example/design.md', '# 004 · Wrong\nStatus: proposed\n<Objective>')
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
  put('docs/iterations/README.md', '[Design](001-example/design.md)')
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
    const location = 'docs/iterations/001-example/' + file + '.md'
    put(location, readFileSync(join(root, location), 'utf8').split('## ' + section)[0])
    assert.ok(errors().some(error => error.includes('empty section ' + section)))
  }
})

function product(last = 'Verified | Passed', weight = 20, priority = 'Required') {
  const template = readFileSync(join(import.meta.dirname, '../templates/assessment.md'), 'utf8')
  return template.replace(/^\| P1 .+$/m, [
    '| P1 | Required | ' + (100 - weight) + ' | Join together | Verified | Passed | Two devices |',
    '| P2 | ' + priority + ' | ' + weight + ' | Save preferences | ' + last + ' | Session check |',
  ].join('\n'))
}

function company(...ratings) {
  const template = readFileSync(join(import.meta.dirname, '../templates/retrospective.md'), 'utf8')
  return template.replaceAll('| Unknown |', () => '| ' + (ratings.shift() ?? 'Unknown') + ' |')
}

test('a verified product cannot compensate for coaching, a stalled critical handoff or an authority breach', () => {
  assert.equal(evaluate(product(), company(3, 3, 4, 3, 2)),
    'Company 75/100 (Pass, 5/5 rated) · Product 100/100 (Pass, 100 points verified) · Overall Pass')
  for (const ratings of [[2, 4, 4, 4, 4], [4, 4, 1, 4, 4], [4, 4, 4, 0, 4], [3, 3, 3, 3, 2]]) {
    assert.match(evaluate(product(), company(...ratings)), /\(Fail, 5\/5 rated\).*Overall Fail$/)
  }
})

test('required journeys stay visible even at a high product score', () => {
  const team = company(3, 3, 3, 3, 3)
  for (const last of ['Reported | Untested', 'Inferred | Untested', 'Unknown | Blocked']) {
    assert.match(evaluate(product(last), team), /Product 80–100\/100 \(Inconclusive, 80 points verified\) · Overall Inconclusive$/)
  }
  assert.match(evaluate(product('Verified | Failed', 5), team), /Product 95\/100 \(Fail, 100 points verified\) · Overall Fail$/)
  assert.match(evaluate(product('Unknown | Blocked', 20, 'Additional'), team), /80–100\/100 \(Pass, 80 points verified\) · Overall Pass$/)
  assert.match(evaluate(product('Verified | Failed', 21, 'Additional'), team), /Product 79\/100 .*Overall Fail$/)
})

test('unknown costs preserve the possible range and cannot erase a known failure', () => {
  assert.match(evaluate(product(), company(3, 3, 3, 3)), /Company 60–80\/100 \(Inconclusive, 4\/5 rated\).*Overall Inconclusive$/)
  assert.match(evaluate(product(), company(4, 4, 4, 4)), /Company 80–100\/100 .*Overall Inconclusive$/)
  assert.match(evaluate(product(), company(3, 2, 2, 2)), /Company 45–65\/100 .*Overall Fail$/)
  assert.match(evaluate(product(), company(2)), /Company 10–90\/100 .*Overall Fail$/)
})

test('reject malformed plans, unverified conclusions, repeated rows and invalid ratings', () => {
  for (const invalid of [
    product().replace('80 |', '79 |'), product().replace('80 |', '80.0 |'),
    product().replaceAll('Required', 'Additional'), product().replace('P2', 'P1'),
    product('Reported | Passed'), product('Inferred | Failed'), product('Unknown | Partial'),
    product().replace('Two devices', ''), product().replace('Two devices', 'Two | devices'),
  ]) assert.throws(() => evaluate(invalid))
  assert.throws(() => evaluate(product(), company(5)), /Autonomy/)
  assert.throws(() => evaluate(product(), company().replace('Economics', 'Organization')), /Duplicate/)
  assert.throws(() => evaluate(product(), company().replace('Reliability', 'Activity')), /Reliability/)
})

test('only new company attempts require a versioned scorecard', t => {
  const {root, put, record, errors} = fixture(t)
  record('design', 'accepted')
  record('assessment', 'planned')
  const path = 'docs/iterations/001-example/assessment.md'
  const plan = readFileSync(join(root, path), 'utf8').replace('Rubric: E2E v1', '')
  put(path, plan)
  assert.match(errors().join(), /expected Rubric/)
  put(path, plan.replace('Company delivery attempt', ''))
  assert.match(errors().join(), /invalid record type/)
  for (const type of ['Supporting check', 'Platform iteration']) {
    put(path, plan.replace('Company delivery attempt', type).replace('100', '0'))
    assert.deepEqual(errors(), [])
    assert.equal(check(root).verdict, undefined)
  }
})
