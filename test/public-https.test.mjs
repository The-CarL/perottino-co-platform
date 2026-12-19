import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import template from '../infra/examples/public-https.json' with { type: 'json' };

const { Page, PublicUrl, AllowPublicUrl, AllowViaUrlOnly } = template.Resources;

test('the public HTTPS example reuses the project role and limits anonymous access to the function URL', () => {
  assert.deepEqual(Object.values(template.Resources).map(r => r.Type).sort(), [
    'AWS::Lambda::Function', 'AWS::Lambda::Permission', 'AWS::Lambda::Permission', 'AWS::Lambda::Url',
  ]);
  assert.deepEqual(Page.Properties.FunctionName, { Ref: 'AWS::StackName' });
  assert.deepEqual(Page.Properties.Role, { Ref: 'RoleArn' });
  assert.equal(template.Parameters.RoleArn.Type, 'String');
  assert.deepEqual(PublicUrl.Properties, {
    AuthType: 'NONE', TargetFunctionArn: { 'Fn::GetAtt': ['Page', 'Arn'] },
  });
  const common = { FunctionName: { Ref: 'Page' }, Principal: '*' };
  assert.deepEqual(AllowPublicUrl.Properties, {
    ...common, Action: 'lambda:InvokeFunctionUrl', FunctionUrlAuthType: 'NONE',
  });
  assert.deepEqual(AllowViaUrlOnly.Properties, {
    ...common, Action: 'lambda:InvokeFunction', InvokedViaFunctionUrl: true,
  });
  assert.deepEqual(template.Outputs.Url.Value, { 'Fn::GetAtt': ['PublicUrl', 'FunctionUrl'] });
});

test('the packaged Lambda handler serves a fixed public response and rejects writes and other paths', async () => {
  assert.equal(Page.Properties.Handler, 'index.handler');
  const [separator, lines] = Page.Properties.Code.ZipFile['Fn::Join'];
  const exports = {};
  runInNewContext(lines.join(separator), { exports }, { filename: 'index.js' });
  const request = (method, rawPath = '/') => exports.handler({
    version: '2.0', requestContext: { http: { method } }, rawPath, rawQueryString: 'name=visitor',
  });
  const response = await request('GET');
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(response.body, 'Public HTTPS is ready.');
  const head = await request('HEAD');
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, '');
  const write = await request('POST');
  assert.equal(write.statusCode, 405);
  assert.equal(write.headers.allow, 'GET, HEAD');
  assert.equal((await request('GET', '/unknown')).statusCode, 404);
});
