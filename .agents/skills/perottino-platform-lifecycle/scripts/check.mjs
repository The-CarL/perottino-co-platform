// Local record and rubric checks only. No credentials, live operations or dependencies.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { evaluate } from './rubric.mjs'

const phases = ['design', 'build', 'deploy', 'prepare', 'execute', 'monitor', 'analyze', 'capture', 'review']
const records = {
  design: ['Objective', 'Success criteria', 'Scope and decisions', 'Delivery evidence'],
  assessment: ['Run record', 'Timeline', 'Delivery evidence'],
  retrospective: ['Scorecard', 'Findings', 'Follow-up'],
}

function validDay(day) {
  return /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day
}

function checkTimeline(index, dirs, active, errors) {
  // Start dates can coincide and work can overlap. Folder order breaks same-day ties.
  let previous = ''
  let position = 0
  for (const line of index.split('\n')) {
    if (!line.startsWith('|') || !line.includes('/design.md)')) continue
    const [, dates, , record] = line.split('|').map(cell => cell.trim())
    const entry = record?.match(/^\[(\d{3}) · [^\]]+\]\(([a-z0-9-]+)\/design\.md\)/)
    const expected = String(position + 1).padStart(3, '0')
    if (!entry || entry[1] !== expected || entry[2] !== dirs[position] || !entry[2].startsWith(expected + '-')) {
      errors.push('Expected iteration ' + expected + ' in index order with its matching folder and label')
    }
    const range = dates.split(' → ')
    const [start, end = start] = range
    if (range.length > 2 || !range.every(validDay) || end < start) {
      errors.push('Invalid UTC date range for iteration ' + expected)
    } else if (start < previous) {
      errors.push('Iteration ' + expected + ' starts before the previous iteration')
    }
    previous = start
    position++
  }
  if (position !== dirs.length) errors.push('Expected one dated index row per iteration')
  if (dirs.at(-1) !== active) errors.push('STATE.md must point to the latest iteration')
}

export function check(root) {
  const errors = []
  let verdict
  function read(path) {
    try {
      return readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n')
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      errors.push('Missing ' + path)
      return ''
    }
  }
  function field(text, key) {
    const matches = text.split(/\r?\n/).filter(line => line.startsWith(key + ': '))
    return matches.length === 1 ? matches[0].slice(key.length + 2).trim() : ''
  }
  function ids(name, values) {
    if (!values.length || new Set(values).size !== values.length) errors.push(name + ' IDs missing or duplicated')
  }

  const state = read('docs/STATE.md')
  const active = field(state, 'Iteration')
  const phase = field(state, 'Phase')
  const updated = field(state, 'Updated')
  if (!phases.includes(phase)) errors.push('Unknown phase in STATE.md')
  if (!field(state, 'Next')) errors.push('Missing next action in STATE.md')
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(updated) || !Number.isFinite(Date.parse(updated))) {
    errors.push('Expected Updated in UTC (YYYY-MM-DDTHH:mmZ)')
  }
  ids('Feature', [...read('docs/FEATURES.md').matchAll(/^(\d+)\. \[[ x]\] /gm)].map(m => Number(m[1])))
  ids('Bug', [...read('BUGS.md').matchAll(/^## BUG-(\d+) /gm)].map(m => Number(m[1])))
  const path = 'docs/iterations'
  const index = read(path + '/README.md')
  const linked = new Set([...index.matchAll(/\]\(([^)\n#]+)(?:#[^)\n]+)?\)/g)].map(m => m[1]))
  // Cross-run summaries may link to run records, but must not hold a second set of them.
  const history = join(root, 'docs/history')
  if (existsSync(history)) {
    const names = new Set(Object.keys(records).map(kind => kind + '.md'))
    for (const entry of readdirSync(history, {recursive: true, withFileTypes: true})) {
      if (entry.isFile() && names.has(entry.name)) {
        errors.push('Run record outside docs/iterations/NNN-name: ' + relative(root, join(entry.parentPath, entry.name)))
      }
    }
  }
  let folders
  try {
    folders = readdirSync(join(root, path), { withFileTypes: true })
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    folders = []
  }
  const dirs = folders
    .filter(d => d.isDirectory()).map(d => d.name).sort()
  ids('Iteration', dirs.map(d => d.split('-')[0]))
  if (!dirs.includes(active)) errors.push('Missing active iteration ' + active)
  checkTimeline(index, dirs, active, errors)

  for (const dir of dirs) {
    if (!/^\d{3}-[a-z0-9]+(-[a-z0-9]+)*$/.test(dir)) errors.push('Invalid iteration folder ' + dir)
    const prefix = path + '/' + dir + '/'
    const files = readdirSync(join(root, prefix))
    const current = dir === active
    const statuses = {}
    const docs = {}
    for (const [kind, headings] of Object.entries(records)) {
      const file = kind + '.md'
      const required = kind === 'design' || statuses.design === 'reconstructed' ||
        (current && phases.indexOf(phase) >= phases.indexOf(kind === 'assessment' ? 'prepare' : 'analyze'))
      if (!required && !files.includes(file)) continue
      const text = read(prefix + file)
      docs[kind] = text
      const fail = reason => errors.push(prefix + file + ' — ' + reason)
      if (!linked.has(dir + '/' + file)) fail('missing link in iteration index')
      if (!text.startsWith('# ' + dir.slice(0, 3) + ' · ')) fail('wrong iteration ID')
      if (/<[A-Z][^<>\n]+>/.test(text)) fail('check for unfilled template fields')
      for (const title of headings) {
        const section = text.split(/^## /m).find(s => s.startsWith(title + '\n'))
        if (!section?.slice(title.length).trim()) fail('missing or empty section ' + title)
      }
      const status = statuses[kind] = field(text, 'Status')
      const allowed = {design: ['proposed', 'accepted'], assessment: ['planned', 'active', 'concluded'], retrospective: ['draft', 'reviewed']}
      const historical = statuses.design === 'reconstructed'
      if (historical ? status !== 'reconstructed' : !allowed[kind].includes(status)) fail('invalid status')
      if (kind === 'design' && current && phase !== 'design' && status === 'proposed') fail('design is still proposed')
      if (kind === 'assessment') {
        const release = field(text, 'Platform release')
        if (historical && release === 'unknown') {
          if (!field(text, 'Release gap')) fail('explain the unknown release in Release gap')
        } else if (!/^[a-f0-9]{40}$/.test(release) && !(status === 'planned' && release === 'pending')) {
          fail('missing release SHA')
        }
        if (current && phase === 'monitor' && status !== 'active') fail('monitor requires an active run')
        if (status === 'active' && (!current || !['monitor', 'analyze'].includes(phase))) {
          fail('active run outside current observation')
        }
        if (status === 'concluded' && !files.includes('retrospective.md')) fail('missing retrospective')
      }
    }
    if (statuses.design === 'reconstructed' || !docs.assessment) continue
    const type = field(docs.assessment, 'Record type')
    if (['Supporting check', 'Platform iteration'].includes(type)) continue
    if (type !== 'Company delivery attempt') {
      errors.push(prefix + 'assessment.md — missing or invalid record type')
      continue
    }
    if (field(docs.assessment, 'Rubric') !== 'E2E v1') errors.push(prefix + 'assessment.md — expected Rubric: E2E v1')
    try {
      const line = evaluate(docs.assessment, docs.retrospective)
      if (current) verdict = line
      if (!line) continue
      const recorded = field(docs.retrospective, 'Verdict')
      if (recorded !== line && !(statuses.retrospective === 'draft' && recorded === 'pending')) {
        errors.push(prefix + 'retrospective.md — expected Verdict: ' + line)
      }
    } catch (error) {
      errors.push(prefix + error.message)
    }
  }
  return {active, phase, next: field(state, 'Next'), errors, verdict}
}

if (import.meta.main) {
  const result = check(resolve(import.meta.dirname, '../../../..'))
  if (result.errors.length) {
    console.error(result.errors.join('\n'))
    process.exitCode = 1
  } else {
    console.log(result.active + ' · ' + result.phase + '\nNext — ' + result.next)
    if (result.verdict) console.log('Verdict: ' + result.verdict)
  }
}
