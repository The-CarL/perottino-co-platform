import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Codex } from '@openai/codex-sdk';
import { companySdkDecision } from '../src/company-decisions.mjs';

function configure(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}

function context(kind = 'task') {
  return { kind, nativeWorkspace: true, agent: {id:'ada',name:'Ada Reed'}, task:{id:'task-42'},
    runtime:{settings:{modelId:process.env.PEROTTINO_BEDROCK_MODEL || 'us.openai.gpt-6-sol',networkAccess:true}},
    allowed:['pass'] };
}

test('only assigned work and review turns can use their bound employee checkout', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'co-shell-config-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  configure(t, {
    PEROTTINO_WORKSPACE:dir, AGENT_ID:'ada', GH_TOKEN:'fixture-writer',
    AWS_ACCESS_KEY_ID:'synthetic-operator', AWS_SECRET_ACCESS_KEY:'synthetic-key',
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:'/v2/credentials/synthetic',
    PEROTTINO_PROJECT_AWS_PREFIX:'test-app-', PEROTTINO_PROJECT_BUCKET_PREFIX:'test-bucket-', PEROTTINO_PROJECT_AWS_TAGS:'{"purpose":"test"}',
  });
  const call = async (ctx, expected) => {
    const Stub = class {
      constructor(options) {
        assert.equal(options.config.features.shell_tool, expected);
        assert.equal(options.config.project_doc_max_bytes, expected ? undefined : 0);
        assert.equal(options.env.GH_TOKEN, expected ? 'fixture-writer' : undefined);
        assert.equal(options.env.AWS_ACCESS_KEY_ID, undefined);
        assert.equal(options.env.AWS_SECRET_ACCESS_KEY, undefined);
        if (expected) {
          const policy = options.config.shell_environment_policy;
          assert.ok(policy.include_only.includes('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'));
          assert.ok(!policy.include_only.some(key => ['AWS_*','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_PROFILE'].includes(key)));
          assert.equal(options.env.AWS_DEFAULT_REGION, options.env.AWS_REGION);
          assert.equal(options.env.PEROTTINO_PROJECT_AWS_PREFIX, 'test-app-');
          assert.equal(options.env.PEROTTINO_PROJECT_BUCKET_PREFIX, 'test-bucket-');
          assert.equal(options.env.PEROTTINO_PROJECT_AWS_TAGS, '{"purpose":"test"}');
        }
      }
      startThread(options) {
        assert.equal(options.sandboxMode === 'danger-full-access', expected);
        return { run: async () => ({finalResponse:'{"decision":{"op":"pass","input":{}}}'}) };
      }
    };
    return companySdkDecision(ctx, undefined, {CodexImplementation: Stub});
  };
  await call(context('task'), true);
  for (const kind of ['mail','message','blocker','plan']) await call(context(kind), false);
  const offline = context();
  offline.runtime.settings.networkAccess = false;
  await call(offline, false);
  const other = context('review');
  other.agent.id = 'kai';
  assert.throws(() => companySdkDecision(other), /workspace binding/);
  const invalid = context();
  invalid.task.id = '../somebody';
  assert.throws(() => companySdkDecision(invalid), /workspace binding/);
});

// The only mock is the Bedrock response stream. The installed SDK and CLI execute
// real shell calls in successive decision processes under the resident settings.
test('an employee builds and tests locally before a push, then resumes its checkout on a later turn', {timeout:60_000}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'co-checkout-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  configure(t, {PEROTTINO_WORKSPACE:dir, AGENT_ID:'ada', GH_TOKEN:'synthetic-writer-token'});
  const remote = path.join(dir,'origin.git');
  execFileSync('git',['init','--bare','-q',remote]);
  let steps = [
    'test -n "$GH_TOKEN" && git init -q && git switch -qc task-42 && printf "module.exports = false;\\n" > app.cjs && printf "require(\x27node:assert\x27).equal(require(\x27./app.cjs\x27), true);\\n" > test.cjs && node test.cjs',
    'printf "module.exports = true;\\n" > app.cjs && node test.cjs && git add app.cjs test.cjs && git commit -qm tested && git status --porcelain',
  ];
  const projectGuide = 'Run the module tests with node test.cjs before pushing.';
  let sawGuide = false;
  let callCount = 0;
  let failure;
  const observed = [];
  const endpoint = createServer(async (req,res) => {
    try {
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (JSON.stringify(body.input).includes(projectGuide)) sawGuide = true;
      assert.match(req.headers.authorization,/^AWS4-HMAC-SHA256 /);
      assert.ok(!JSON.stringify(body).includes('synthetic-writer-token'));
      const outputs = body.input?.filter?.(entry => entry.type === 'function_call_output') ?? [];
      if (outputs.length) observed.push(JSON.stringify(outputs.at(-1).output));
      const script = steps.shift();
      let item;
      if (script) {
        const flat = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools.map(child => ({...child,namespace:tool.name})) : [tool]);
        const exec = flat.find(tool => tool.name === 'exec_command');
        assert.ok(exec, 'Model must be offered exec_command');
        assert.ok(flat.some(tool => tool.name === 'apply_patch'), 'File edits available');
        item = {type:'function_call', name:exec.name, ...(exec.namespace && {namespace:exec.namespace}), status:'completed',
          arguments:JSON.stringify({cmd:script,login:false}), call_id:'call_'+(++callCount), id:'fc_'+callCount};
      } else {
        item = {type:'message',id:'msg_final',role:'assistant',status:'completed',content:[
          {type:'output_text',text:'{"decision":{"op":"pass","input":{}}}',annotations:[]}]};
      }
      const response = {id:'resp_'+callCount,object:'response',model:body.model,status:'completed',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
      const events = [
        {type:'response.created',response:{...response,output:[],status:'in_progress'}},
        {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress'}},
        {type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response},
      ];
      res.writeHead(200,{'Content-Type':'text/event-stream'}).end(events.map((event,i) =>
        'event: '+event.type+'\ndata: '+JSON.stringify({...event,sequence_number:i})+'\n\n').join(''));
    } catch (error) {
      failure = error;
      res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"fixture assertion failed"}}');
    }
  });
  endpoint.listen(0,'127.0.0.1');
  await once(endpoint,'listening');
  t.after(() => {endpoint.closeAllConnections();return new Promise(resolve => endpoint.close(resolve));});
  class FixtureBedrock extends Codex {
    constructor(options) {
      options.config.model_providers['amazon-bedrock-runtime'].base_url = 'http://127.0.0.1:'+endpoint.address().port;
      for (const key of Object.keys(options.env)) if (key.startsWith('AWS_CONTAINER_')) delete options.env[key];
      Object.assign(options.env,{AWS_ACCESS_KEY_ID:'AKIAXXXXXXXXXXXXXXXX',AWS_SECRET_ACCESS_KEY:'offline-fixture',AWS_EC2_METADATA_DISABLED:'true'});
      super(options);
    }
  }
  async function run(kind, agent = context().agent) {
    try {
      await companySdkDecision({...context(kind),agent},AbortSignal.timeout(25_000),{CodexImplementation:FixtureBedrock});
    } catch (error) { throw failure ?? error; }
  }
  await run('task');
  assert.ok(observed.some(output => output.includes('AssertionError')), 'The model saw the failing assertion');
  assert.ok(observed.some(output => output.includes('code 0') || output.includes('exit_code')), 'A corrected test must succeed');
  const checkout = path.join(dir,'ada','task-42');
  assert.equal(await readFile(path.join(checkout,'app.cjs'),'utf8'),'module.exports = true;\n');
  assert.equal(execFileSync('git',['-C',checkout,'log','-1','--format=%an']).toString().trim(),'Ada Reed');
  assert.equal(execFileSync('git',['--git-dir',remote,'branch','--list']).toString(),'');
  await writeFile(path.join(checkout,'AGENTS.md'),projectGuide);
  steps = ['git remote add origin '+remote+' && git push -q origin task-42'];
  await run('task');
  assert.ok(sawGuide,'The next native Codex turn receives the project’s AGENTS.md');
  assert.equal(execFileSync('git',['--git-dir',remote,'rev-parse','refs/heads/task-42']).toString(),
    execFileSync('git',['-C',checkout,'rev-parse','HEAD']).toString());
  const tested = execFileSync('git',['-C',checkout,'rev-parse','HEAD']).toString().trim();
  process.env.AGENT_ID = 'kai';
  steps = ['git clone -q --branch task-42 '+remote+' app && cd app && test "$(git rev-parse HEAD)" = '+tested+
    ' && node test.cjs && touch ../review-tested'];
  await run('review',{id:'kai',name:'Kai Silva'});
  assert.equal(await readFile(path.join(dir,'kai','task-42','review-tested'),'utf8'),'');
});
