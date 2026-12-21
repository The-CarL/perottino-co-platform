// E2E v1. People judge the evidence. This checks the recorded inputs and totals.
const dimensions = ['Autonomy', 'Organization', 'Collaboration', 'Reliability', 'Economics']

function rows(text, header, width) {
  const lines = text.split('\n').map(line => line.trim())
  const headers = lines.filter(line => line.startsWith(header))
  if (headers.length !== 1) throw Error('Expected one table starting with ' + header)
  const start = lines.indexOf(headers[0])
  if (!lines[start + 1]?.startsWith('| ---')) throw Error('Missing separator for ' + header)
  const result = new Map()
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break
    const [id, ...fields] = line.slice(1, -1).split('|').map(cell => cell.trim())
    if (!line.endsWith('|') || !id || fields.length !== width - 1 || fields.includes('')) {
      throw Error('Incomplete row in ' + header)
    }
    if (result.has(id)) throw Error('Duplicate rubric row ' + id)
    result.set(id, fields)
  }
  return result
}

function score(low, high, status, coverage) {
  const range = low === high ? low : low + '–' + high
  return {status, summary: range + '/100 (' + status + ', ' + coverage + ')'}
}

function productScore(assessment) {
  let total = 0, required = 0, passed = 0, failed = 0
  let missed = false, unresolved = false
  for (const [id, [priority, points, , source, result]] of rows(assessment, '| ID | Priority | Points |', 7)) {
    if (!/^P[1-9]\d*$/.test(id) || !['Required', 'Additional'].includes(priority) || !/^[1-9]\d*$/.test(points)) {
      throw Error('Expected a P-number, priority and positive whole points for ' + id)
    }
    if (!['Verified', 'Reported', 'Inferred', 'Unknown'].includes(source) ||
        !['Passed', 'Failed', 'Blocked', 'Untested'].includes(result)) {
      throw Error('Invalid source or result for ' + id)
    }
    if (['Passed', 'Failed'].includes(result) && source !== 'Verified') {
      throw Error('Passed and Failed require Verified evidence for ' + id)
    }
    total += Number(points)
    if (result === 'Passed') passed += Number(points)
    if (result === 'Failed') failed += Number(points)
    if (priority === 'Required') {
      required++
      if (result === 'Failed') missed = true
      if (result !== 'Passed') unresolved = true
    }
  }
  if (total !== 100 || !required) throw Error('Allocate 100 product points with at least one Required outcome')
  const high = 100 - failed
  const status = missed || high < 80 ? 'Fail' : !unresolved && passed >= 80 ? 'Pass' : 'Inconclusive'
  return score(passed, high, status, (passed + failed) + ' points verified')
}

function companyScore(retrospective) {
  const ratings = rows(retrospective, '| Dimension | Rating |', 4)
  if (ratings.size !== dimensions.length) throw Error('Expected exactly five company dimensions')
  let low = 0, known = 0, belowFloor = false
  for (const name of dimensions) {
    const rating = ratings.get(name)?.[0]
    if (rating === 'Unknown') continue
    if (!/^[0-4]$/.test(rating)) throw Error('Expected 0–4 or Unknown for ' + name)
    known++
    low += 5 * Number(rating)
    if (Number(rating) < (name === 'Autonomy' ? 3 : 2)) belowFloor = true
  }
  const high = low + (5 - known) * 20
  const status = belowFloor || high < 75 ? 'Fail' : known === 5 ? 'Pass' : 'Inconclusive'
  return score(low, high, status, known + '/5 rated')
}

export function evaluate(assessment, retrospective) {
  const product = productScore(assessment)
  if (!retrospective) return
  const company = companyScore(retrospective)
  const outcomes = [company.status, product.status]
  const overall = outcomes.includes('Fail') ? 'Fail' : outcomes.includes('Inconclusive') ? 'Inconclusive' : 'Pass'
  return 'Company ' + company.summary + ' · Product ' + product.summary + ' · Overall ' + overall
}
