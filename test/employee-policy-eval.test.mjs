import assert from 'node:assert/strict';
import test from 'node:test';
import { allows, decisionFor } from '../scripts/employee-policy-eval.mjs';

const region = 'arn:aws:*:us-east-1:111111111111:*';
const table = 'arn:aws:dynamodb:us-east-1:111111111111:table/widgets';
const owner = { 'aws:ResourceTag/factory:s':'example', 'aws:ResourceTag/perottino:purpose':'project-workload' };
const grant = {
  Effect:'Allow', NotAction:['iam:*','DynamoDB:Delete*','dynamodb:Put?tem'],
  Resource:region, Condition:{StringEquals:owner},
};

test('NotAction complements the full case-insensitive list within the resource and ownership conditions', () => {
  assert.ok(allows([grant], 'DynamoDB:UpdateTable', table, owner));
  for (const action of ['dynamodb:DELETETABLE', 'DynamoDB:putItem', 'IAM:PassRole'])
    assert.equal(decisionFor([grant], action, table, owner), 'implicitDeny');
  for (const target of [table.replace('us-east-1', 'us-west-2'), table.replace('1111', '2222')])
    assert.ok(!allows([grant], 'dynamodb:UpdateTable', target, owner));
  for (const context of [{}, {'aws:ResourceTag/factory:s':'example'}, {...owner, 'aws:ResourceTag/factory:s':'other'}])
    assert.ok(!allows([grant], 'dynamodb:UpdateTable', table, context));
});

test('an exclusion grants nothing by itself and explicit denies always win', () => {
  const read = {Effect:'Allow', Action:'dynamodb:GetItem', Resource:table};
  const guard = {Effect:'Deny', NotAction:'DYNAMODB:Get*', Resource:table};
  assert.equal(decisionFor([guard], 'dynamodb:GetItem', table, {}), 'implicitDeny');
  assert.ok(allows([guard, read], 'dynamodb:GetItem', table, {}));
  for (const statements of [[grant, guard], [guard, grant]])
    assert.equal(decisionFor(statements, 'dynamodb:UpdateTable', table, owner), 'explicitDeny');
  const other = {Effect:'Allow', Action:'*', Resource:'*'};
  assert.ok(allows([grant, other], 'dynamodb:DeleteTable', table, owner));
  assert.ok(!allows([{...grant, NotAction:'*'}], 'dynamodb:UpdateTable', table, owner));
});

test('malformed selectors and nonconcrete evaluations fail closed', () => {
  const rule = {Effect:'Allow', Resource:'*'};
  const invalid = [undefined, null, '', ' ', '*:Delete*', 'iam:', 'iam:* ', [], Array(1), ['iam:*', ''], ['iam:*', 0]];
  for (const statement of [
    rule, {...grant, Action:'*'}, {...grant, Action:undefined}, {...grant, Effect:'Permit'},
    ...invalid.flatMap(value => [{...rule, Action:value}, {...rule, NotAction:value}]),
  ]) assert.throws(() => allows([statement], 'dynamodb:UpdateTable', table, owner), assert.AssertionError);
  for (const action of ['', '*', 'dynamodb:*', 'DynamoDB'])
    assert.throws(() => allows([grant], action, table, owner), /concrete IAM action/);
});
