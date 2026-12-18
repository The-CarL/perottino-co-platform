import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

function run(mode) {
  const result=spawnSync('python3',['test/support/assessment-reset.py',mode],{
    encoding:'utf8',env:process.env,timeout:120_000,
  });
  assert.equal(result.status,0,result.stderr || result.error?.message);
}
test('assessment reset refuses drift, resumes a partial deletion and restores original reservations',() => run('guards'));
test('assessment reset pauses the bound outbox clock before freezing mail and restores its prior state last',() => run('clocks'));
test('assessment reset fences SES receipt writes and verifies the sealed raw mail versions on resume',() => run('raw_mail'));
test('one scoped reset seals late arrivals, refuses control drift and preserves exact recovery',() => run('scope'));
test('assessment reset removes exact versions, marker, multipart upload and app records in local stores', {
  skip: !process.env.PEROTTINO_RESET_AWS_CLI || !process.env.PEROTTINO_DDB_TEST_ENDPOINT || !process.env.S3_TEST_ENDPOINT,
},() => run('integration'));
