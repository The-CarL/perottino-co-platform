import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import test from 'node:test';
import {Codex} from '@openai/codex-sdk';
import {sdkDecision} from '../src/agent.mjs';
const fixtureKey = 'AKIAXXXXXXXXXXXXXXXX';
const fixtureSecret = 'offline-fixture';
const fixtureToken = 'offline-session-token';

// Reconstruct the native provider's signature at the receiving endpoint.
function validateSignature(request, payload, region, host) {
  const credentials = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, *SignedHeaders=([^,]+), *Signature=([a-f0-9]{64})$/.exec(request.headers.authorization || '');
  assert.ok(credentials, 'Expected a complete native SigV4 authorization');
  const [, key, date, signedRegion, service, names, signature] = credentials;
  assert.equal(key, fixtureKey);
  assert.equal(signedRegion, region);
  assert.equal(service, 'bedrock');
  assert.equal(request.headers.host, host);
  assert.ok(names.split(';').includes('host'));
  assert.equal(request.headers['x-amz-security-token'], fixtureToken);
  const headers = names.split(';').map(name => name + ':' + request.headers[name].trim().replace(/\s+/g, ' ')).join('\n') + '\n';
  const sha = value => createHash('sha256').update(value).digest('hex');
  const canonical = [request.method, request.url, '', headers, names, sha(payload)].join('\n');
  const scope = [date, region, service, 'aws4_request'].join('/');
  const stringToSign = ['AWS4-HMAC-SHA256', request.headers['x-amz-date'], scope, sha(canonical)].join('\n');
  let signingKey = Buffer.from('AWS4' + fixtureSecret);
  for (const part of [date, region, service, 'aws4_request']) {
    signingKey = createHmac('sha256', signingKey).update(part).digest();
  }
  assert.equal(createHmac('sha256', signingKey).update(stringToSign).digest('hex'), signature);
}

test('the native provider gets temporary task credentials, signs its requests and recovers from a temporary Bedrock error', { timeout: 60_000 }, async t => {
  const reply = { action: 'reply', value: 'Offline fixture reply.' };
  const item = { type: 'message', id: 'msg_fixture', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: JSON.stringify(reply), annotations: [] }] };
  let request, credentialRequests = 0, inferenceRequests = 0;
  const endpoint = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/task-credentials') {
      credentialRequests++;
      res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({
        AccessKeyId:fixtureKey, SecretAccessKey:fixtureSecret, Token:fixtureToken,
        Expiration:new Date(Date.now()+3_600_000).toISOString(),
      }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = Buffer.concat(chunks);
    const body = JSON.parse(payload);
    request = { incoming: req, payload, path: req.url, method: req.method,
      model: body.model, schema: body.text?.format?.schema, input:body.input, effort:body.reasoning?.effort, tools: body.tools };
    if (++inferenceRequests === 1) {
      res.writeHead(503, {'Content-Type':'application/json'}).end('{"message":"Temporarily unavailable"}');
      return;
    }
    const response = { id: 'resp_fixture', object: 'response', model: body.model, status: 'completed', output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    const events = [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: JSON.stringify(reply) },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map((event, i) => 'event: ' + event.type + '\ndata: ' +
      JSON.stringify({ ...event, sequence_number: i }) + '\n\n').join(''));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => { endpoint.closeAllConnections(); return new Promise(resolve => endpoint.close(resolve)); });
  const region = process.env.AWS_REGION || 'us-east-1';
  const address = '127.0.0.1:' + endpoint.address().port;
  class OfflineBedrock extends Codex {
    constructor(options) {
      const provider = options.config.model_providers['amazon-bedrock-runtime'];
      assert.deepEqual(provider, {aws:{region}});
      // Only the test SDK redirects the AWS endpoint and credentials to local fixtures.
      provider.base_url = 'http://' + address + '/openai/v1';
      for (const key of Object.keys(options.env)) if (key.startsWith('AWS_CONTAINER_')) delete options.env[key];
      options.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = 'http://' + address + '/task-credentials';
      options.env.AWS_EC2_METADATA_DISABLED = 'true';
      super(options);
    }
  }
  assert.deepEqual(await sdkDecision({ message: 'Return the fixture reply.' }, AbortSignal.timeout(45_000), OfflineBedrock,
    {settings:{modelId:process.env.PEROTTINO_BEDROCK_MODEL||'us.openai.gpt-6-sol',reasoningEffort:'high'},
      schema:{type:'object',properties:{action:{type:'string'},value:{type:'string'}},required:['action','value'],additionalProperties:false},
      instructions:'Return the specified response.',operatingInstructions:'Record a verified source for every release.',validate:v=>v}), reply);
  assert.ok(credentialRequests > 0);
  assert.equal(inferenceRequests, 2);
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/openai/v1/responses');
  validateSignature(request.incoming, request.payload, region, address);
  assert.equal(request.model, process.env.PEROTTINO_BEDROCK_MODEL || 'us.openai.gpt-6-sol');
  assert.ok(request.input.some(m=>m.role==='developer' && JSON.stringify(m.content).includes('Record a verified source for every release.')));
  assert.deepEqual(request.schema.required, ['action', 'value']);
  assert.deepEqual(request.tools, []);assert.equal(request.effort,'high');
});
