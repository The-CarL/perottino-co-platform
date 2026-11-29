import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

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
