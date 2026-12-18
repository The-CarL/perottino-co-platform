import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { App, Stack } from 'aws-cdk-lib';
import { CfnInclude } from 'aws-cdk-lib/cloudformation-include';
import { Template } from 'aws-cdk-lib/assertions';
import { infrastructureNames, lambdaPurposes } from '../infra/naming.mjs';

test('runtime bootstrap allocates an account-local registry, owner slot and scoped Lambda image access', () => {
  for (const env of [{ account: '111111111111', region: 'us-east-1' }, { account: '222222222222', region: 'eu-west-1' }]) {
    const stack = new Stack(new App(), 'RuntimeBootstrap', { env });
    new CfnInclude(stack, 'Resources', { templateFile: fileURLToPath(new URL('../infra/runtime-bootstrap.yaml', import.meta.url)) });
    const { Resources, Outputs, Parameters, Conditions } = Template.fromStack(stack).toJSON();
    assert.equal(Parameters.ExistingDeployment.Default, undefined);
    assert.deepEqual(new Set(Parameters.ExistingDeployment.AllowedValues), new Set(['true','false']));
    assert.deepEqual(Object.keys(Resources).sort(), ['ConsoleOwner', 'Images','ReleaseTemplateTransport','ReleaseTemplates']);
    for (const r of [Resources.ConsoleOwner,Resources.Images,Resources.ReleaseTemplates]) {
      assert.equal(r.DeletionPolicy, 'Retain');
      assert.equal(r.UpdateReplacePolicy, 'Retain');
    }
    assert.equal(Resources.Images.Properties.ImageTagMutability, 'IMMUTABLE');
    for (const [resource, prop] of [[Resources.Images, 'RepositoryName'], [Resources.ConsoleOwner, 'Name'], [Resources.ReleaseTemplates, 'BucketName']]) {
      const [test, legacy, fresh] = resource.Properties[prop]['Fn::If'];
      assert.equal(test, 'KeepExistingNames');
      assert.deepEqual(legacy, {Ref:'AWS::NoValue'});
      assert.match(JSON.stringify(fresh), /ResourceNamePrefix/);
    }
    assert.deepEqual(Object.keys(Resources.ConsoleOwner.Properties).sort(), ['Description', 'Name', 'Tags']);
    for (const [id, purpose] of Object.entries({ ConsoleOwner: 'owner-verifier', Images: 'runtime-images' })) {
      assert.deepEqual(Resources[id].Properties.Tags, [
        { Key: 'Name', Value: {'Fn::Sub':'${ResourceNamePrefix}-'+(id==='ConsoleOwner'?'owner-console-verifier':purpose)} },
        { Key: 'perottino:assessment', Value: { Ref: 'ProjectScope' } },
        { Key: 'perottino:purpose', Value: purpose },
      ]);
    }
    const [pull, conditional] = Resources.Images.Properties.RepositoryPolicyText.Statement;
    assert.deepEqual(pull.Principal, { Service: 'lambda.amazonaws.com' });
    assert.deepEqual(pull.Action, ['ecr:BatchGetImage','ecr:GetDownloadUrlForLayer']);
    const [condition, legacy, omitted] = conditional['Fn::If'];
    assert.equal(condition, 'KeepExistingNames');
    assert.deepEqual(omitted, {Ref:'AWS::NoValue'});
    const oldSources = legacy.Condition.ArnEquals['aws:SourceArn'].map(a => a['Fn::Sub']);
    assert.deepEqual(oldSources.map(a => a.split('-r-').at(-1)).sort(), ['a','e','f','g','m','o','s']);
    assert.ok(oldSources.every(a => a.startsWith('arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:factory-${ProjectScope}-r-')));
    const [isCompact, compact, regular] = pull.Condition.ArnEquals['aws:SourceArn']['Fn::If'];
    assert.deepEqual(Conditions[isCompact], {'Fn::Equals': [{Ref: 'FactoryScopedNames'}, 'compact']});
    assert.ok(Parameters.FactoryScopedNames.AllowedValues.includes('compact'));
    const scope = '11111111-1111-4111-8111-111111111111-staging';
    const names = infrastructureNames(scope, { factoryScopedNames: true });
    assert.deepEqual(compact.map(a => a['Fn::Sub'].replace('${ProjectScope}', scope)).sort(),
      lambdaPurposes.map(purpose => 'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:' + names.lambda(purpose)).sort());
    const sources = regular.map(a => a['Fn::Sub']);
    const expectedPurposes = [...lambdaPurposes].sort();
    assert.deepEqual(sources.map(([arn]) => arn.split('${Prefix}-')[1]).sort(), expectedPurposes);
    for (const [arn, vars] of sources) {
      assert.ok(arn.startsWith('arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:${Prefix}-'));
      assert.deepEqual(vars.Prefix, {'Fn::If':['UseFactoryNames',{'Fn::Sub':'factory-${ProjectScope}-r'},{Ref:'ResourceNamePrefix'}]});
    }
    assert.doesNotMatch(JSON.stringify(pull.Condition)+JSON.stringify(legacy.Condition), /\*/);
    assert.deepEqual(Outputs.ImageRepositoryUri.Value, { 'Fn::GetAtt': ['Images', 'RepositoryUri'] });
    assert.deepEqual(Outputs.OwnerSecretArn.Value, { Ref: 'ConsoleOwner' });
    assert.doesNotMatch(JSON.stringify({ Resources, Outputs }), /\d{12}:|carloperottino\.com|\/github\/pat/);
  }
});
