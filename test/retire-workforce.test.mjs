import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('a later retirement archives the consumed marker and fences the next commission', () => {
  const code = `
import runpy
Retirement = runpy.run_path("scripts/retire-workforce.py")["Retirement"]
r = Retirement.__new__(Retirement)
r.table, r.stack = "table", "stack"
batches = []
r.checked = batches.append
chief = "e-0123456789abcdef01234567"
old = {"stackId":{"S":"stack"}, "planDigest":{"S":"old"}, "commissionedEmployeeId":{"S":chief}}
targets = [("profiles", "DIRECTORY", "AGENT#"+chief)]
r.record_retirement(old, "new", targets, 1)
archive, current = [step["Put"] for step in batches[0]]
assert archive["Item"]["sk"]["S"] == "RETIREMENT#old"
assert archive["Item"]["commissionedEmployeeId"]["S"] == chief
assert current["Item"]["planDigest"]["S"] == "new" and "commissionedEmployeeId" not in current["Item"]
assert current["ExpressionAttributeValues"] == {":old":{"S":"old"}, ":chief":{"S":chief}}
r.record_retirement(current["Item"], "remaining", [], 0)
assert len(batches) == 1
try:
    r.record_retirement(old, "other", [], 0)
except RuntimeError:
    pass
else:
    raise AssertionError("missing CEO in plan")
`;
  const result = spawnSync('python3', ['-c', code], {encoding:'utf8', timeout:10000});
  assert.equal(result.status, 0, result.stderr);
});

test('retirement selects operational identity keys and preserves evidence and unrelated data', () => {
  const employee = 'e-0123456789abcdef01234567';
  const cases = [
    ['DIRECTORY', 'AGENT#ceo', 'profiles'],
    ['DIRECTORY', 'AGENT#' + employee, 'profiles'],
    ['FACTORY#ROSTER', 'HANDLE#mara', 'aliases'],
    ['FACTORY#ROSTER', 'COUNT', 'headcount'],
    ['FACTORY#CONTROL', 'RUN#ceo', 'worker-bindings'],
    ['FACTORY#CONTROL', 'WAIT#' + employee, 'worker-bindings'],
    ['AGENT#' + employee, 'PULSE', 'runtime-metadata'],
    ['V2#billing:readers', employee, 'billing-grants'],
    ['V2#governance:grants', 'ceo', 'hiring-grants'],
    ['V2#browser-grants#ceo', 'profile', 'browser-grants'],
    ['V2#browser-grants-catalog', employee + '#profile', 'browser-grants'],
    ['V2#browser-locks', 'employee#ceo', 'browser-locks'],
    ['V2#settings', 'employee#ceo', 'employee-settings'],
    ['V2#billing:readers', 'owner', null],
    ['V2#settings', 'company', null],
    ['FACTORY#CONTROL', 'WORKFORCE_RETIRED', null],
    ['FACTORY#CONTROL', 'COMPANY', null],
    ['FACTORY#ROSTER', 'ACTION#archived', null],
    ['V2#governance:budgets', 'ceo', null],
    ['V2#governance:reservations', employee, null],
    ['V2#work-events', 'hire', null],
    ['V2#mail-messages', 'message', null],
    ['V2#mail-routing', 'receipt', null],
    ['AGENT#' + employee, 'TURN#previous', null],
  ];
  const code = [
    'import json, runpy, sys',
    'classify = runpy.run_path("scripts/retire-workforce.py")["category"]',
    'print(json.dumps([classify(pk, sk) for pk, sk, _ in json.loads(sys.argv[1])]))',
  ].join('\n');
  const result = spawnSync('python3', ['-c', code, JSON.stringify(cases)], {encoding: 'utf8', timeout: 10000});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), cases.map(([, , expected]) => expected));
});
