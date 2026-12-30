import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Codex } from '@openai/codex-sdk';
import { checkCompanyDecision, companySdkDecision } from '../src/company-decisions.mjs';
import { capabilitiesFor, useCapability } from '../src/company-capabilities.mjs';
import { startWorkspaceRuntime } from '../src/workspace-runtime.mjs';

function configure(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}

const deploymentInputs = {
  PEROTTINO_PAYMENT_SECRET_ARN:'fixture-shared-method-reference',
  PEROTTINO_PROJECT_RUNTIME_ROLE_ARN:'fixture-lambda',
  PEROTTINO_PROJECT_ROLE_POLICY_ARN:'fixture-role-policy',
  PEROTTINO_PROJECT_ROLE_BOUNDARY_ARN:'fixture-role-boundary',
  PEROTTINO_PROJECT_ECS_EXECUTION_ROLE_ARN:'fixture-ecs-execution',
  PEROTTINO_PROJECT_ECS_TASK_ROLE_ARN:'fixture-ecs-task',
  PEROTTINO_PROJECT_CODEBUILD_ROLE_ARN:'fixture-build',
  PEROTTINO_PROJECT_STATES_ROLE_ARN:'fixture-states',
  PEROTTINO_PROJECT_ZONE_ID:'fixture-zone',
  PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS:'["reserved.apps.example.test"]',
  PEROTTINO_PROJECT_DNS_RECORD_PREFIX:'app-0123456789ab-',
};

function context(kind = 'pulse') {
  return { kind, nativeWorkspace: true, agent: {id:'ada',name:'Ada Reed'},
    runtime:{settings:{modelId:process.env.PEROTTINO_BEDROCK_MODEL || 'us.openai.gpt-6-sol',networkAccess:true}},
    allowed:['pass'] };
}

test('an employee has the same checkout on timer, peer chat, and company mail pulses', async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'co-shell-config-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  configure(t, {
    ...deploymentInputs, PEROTTINO_PROJECT_DNS_CREATE_ONLY:'',
    PEROTTINO_WORKSPACE:dir, AGENT_ID:'ada', GH_TOKEN:'fixture-writer',
    PEROTTINO_WORKSPACE_SOCKET:'/tmp/fixture.sock', PEROTTINO_PROJECT_DOMAIN:'apps.example.test',
    PEROTTINO_PROJECT_PRODUCTS:'[{"id":"support","origin":"https://help.apps.example.test"}]',
    PEROTTINO_PROJECT_CUSTOMER_AUTH:'{"clientId":"public-test"}', PEROTTINO_PROJECT_BALANCER_PREFIX:'app-0123456789ab-',
    PEROTTINO_EMPLOYEE_CAPABILITY:'fixture-broker', PEROTTINO_PROJECTS_REPOSITORY:'co/projects',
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
        assert.equal(options.env.PEROTTINO_WORKSPACE_SOCKET, expected ? '/tmp/fixture.sock' : undefined);
        assert.equal(options.env.PEROTTINO_PROJECT_DOMAIN, expected ? 'apps.example.test' : undefined);
        assert.equal(options.env.PEROTTINO_PROJECT_PRODUCTS, expected ? process.env.PEROTTINO_PROJECT_PRODUCTS : undefined);
        assert.equal(options.env.PEROTTINO_PROJECT_CUSTOMER_AUTH, expected ? '{"clientId":"public-test"}' : undefined);
        assert.equal(options.env.PEROTTINO_PROJECT_BALANCER_PREFIX,expected ? 'app-0123456789ab-' : undefined);
        for (const key of [...Object.keys(deploymentInputs),'PEROTTINO_PROJECT_DNS_CREATE_ONLY']) {
          assert.equal(options.env[key],expected ? process.env[key] || undefined : undefined,key);
          if (expected) assert.ok(options.config.shell_environment_policy.include_only.includes(key),key);
        }
        assert.equal(options.env.PEROTTINO_EMPLOYEE_CAPABILITY, undefined);
        assert.equal(options.env.AWS_ACCESS_KEY_ID, undefined);
        assert.equal(options.env.AWS_SECRET_ACCESS_KEY, undefined);
        if (expected) {
          const policy = options.config.shell_environment_policy;
          assert.ok(policy.include_only.includes('PEROTTINO_WORKSPACE_SOCKET'));
          assert.ok(policy.include_only.includes('PEROTTINO_PROJECT_BALANCER_PREFIX'));
          assert.ok(policy.include_only.includes('PEROTTINO_PROJECT_PRODUCTS'));
          assert.ok(policy.include_only.includes('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'));
          assert.ok(!policy.include_only.some(key => ['AWS_*','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_PROFILE'].includes(key)));
          assert.equal(options.env.AWS_DEFAULT_REGION, options.env.AWS_REGION);
          assert.equal(options.env.PEROTTINO_PROJECTS_REPOSITORY,'co/projects');
          assert.equal(options.env.PEROTTINO_PROJECT_AWS_PREFIX, 'test-app-');
          assert.equal(options.env.PEROTTINO_PROJECT_BUCKET_PREFIX, 'test-bucket-');
          assert.equal(options.env.PEROTTINO_PROJECT_AWS_TAGS, '{"purpose":"test"}');
        }
      }
      startThread(options) {
        assert.equal(options.sandboxMode === 'danger-full-access', expected);
        if (expected) assert.equal(options.workingDirectory,path.join(dir,'ada'));
        return { run: async () => ({finalResponse:'{"decision":{"op":"pass","input":{}}}'}) };
      }
    };
    return companySdkDecision(ctx, undefined, {CodexImplementation: Stub});
  };
  await call(context(),true);
  await call({...context('message'),message:{senderId:'peer'}},true);
  await call({...context('mail'),externalMail:false,trustedOwner:false},true);
  await call({...context('mail'),externalMail:true,trustedOwner:true},true);
  await call({...context('mail'),externalMail:true,trustedOwner:false},false);
  await call(context('mail'),false);
  await call({...context(),nativeWorkspace:false},false);
  const offline = context();
  offline.runtime.settings.networkAccess = false;
  await call(offline,false);
  delete process.env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS;
  process.env.PEROTTINO_PROJECT_DNS_CREATE_ONLY='["game"]';
  await call(context(),true);
  assert.throws(() => companySdkDecision({...context(),agent:{id:'kai'}}), /workspace binding/);
  process.env.AGENT_ID = '../somebody';
  assert.throws(() => companySdkDecision({...context(),agent:{id:'../somebody'}}), /workspace binding/);
});

test('discovery recognizes native DNS without a stack role and preserves legacy installations', async t => {
  const ctx = context('message');
  const dns = async () => (await useCapability('capabilities.list',{}, {ctx})).dns;
  configure(t,{...deploymentInputs,PEROTTINO_PROJECT_DNS_ROLE_ARN:''});
  assert.equal(await dns(),true);
  delete process.env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX;
  assert.equal(await dns(),true);
  process.env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS='[]';
  assert.equal(await dns(),true);
  delete process.env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS;
  assert.equal(await dns(),false);
  process.env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX=deploymentInputs.PEROTTINO_PROJECT_DNS_RECORD_PREFIX;
  assert.equal(await dns(),true);
  delete process.env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX;
  process.env.PEROTTINO_PROJECT_DNS_ROLE_ARN='fixture-legacy-role';
  assert.equal(await dns(),true);
  delete process.env.PEROTTINO_PROJECT_ZONE_ID;
  assert.equal(await dns(),false);
});

test('employees can hand off and review a PR from a pulse without a work ID',async () => {
  const projectId='project-example', branch='feat/collab', commitSha='a'.repeat(40);
  const operations = [['project.create',{name:'Example'}],['project.handoff',{projectId,branch,prNumber:1,commitSha}],
    ['project.review',{projectId,commitSha,decision:'approve',note:'Ran the tests.'}],['project.merge.confirm',{projectId,commitSha}]];
  for (const ctx of [context(),{...context('message'),message:{senderId:'peer'}},{...context('mail'),externalMail:false}]) {
    for (const [op,input] of operations) {
      assert.ok(capabilitiesFor(ctx).includes(op));
      const response = await useCapability(op,input,{ctx,call:async (name,params)=>{
        assert.equal(name,op);
        assert.deepEqual(params,input);
        return {accepted:true};
      }});
      assert.deepEqual(response,{accepted:true});
    }
  }
  assert.deepEqual(capabilitiesFor({...context('mail'),externalMail:true,trustedOwner:false}),[]);
});

test('employee mail tools carry pinned references without exposing file content in decision history', async () => {
  const attachment = {path:'projects/bulletin.pdf',version:1,filename:'Bulletin.pdf',contentType:'application/pdf'};
  const decision = {op:'mail.send',input:{to:'reader@example.net',subject:'Bulletin',text:'See attachment.',attachments:[attachment]}};
  assert.deepEqual(checkCompanyDecision(decision),decision);
  const attachmentOnly = {...decision,input:{...decision.input,text:''}};
  assert.deepEqual(checkCompanyDecision(attachmentOnly),attachmentOnly);
  assert.throws(()=>checkCompanyDecision({...decision,input:{...decision.input,text:' ',attachments:[]}}),/email text or an attachment/);
  assert.throws(()=>checkCompanyDecision({...decision,input:{...decision.input,attachments:[{...attachment,contentBase64:'bGFrZQ=='}]}}));
  const ref = {path:attachment.path,version:null,filename:null,contentType:null};
  assert.deepEqual(checkCompanyDecision({...decision,input:{...decision.input,attachments:[ref]}}).input.attachments,[{path:attachment.path}]);
  const result = await useCapability('mail.get',{threadId:'thread'},{
    ctx:context(),execute:async()=>({thread:{id:'thread'},messages:[{id:'letter',text:'See attachment.',attachments:[{...attachment,size:4,contentBase64:'bGFrZQ=='}]}]}),
  });
  assert.deepEqual(result.messages[0].attachments,[{...attachment,size:4}]);
  for (const op of ['files.fromWorkspace','files.toWorkspace']) {
    assert.ok(capabilitiesFor(context()).includes(op));
    assert.ok(!capabilitiesFor({...context(),nativeWorkspace:false}).includes(op));
    assert.ok(!capabilitiesFor({...context(),runtime:{settings:{networkAccess:false}}}).includes(op));
    assert.ok(!capabilitiesFor({...context('mail'),externalMail:true,trustedOwner:false}).includes(op));
  }
});

test('an employee can page through past decisions and recover evidence by revision',async()=>{
  const ctx=context(), entry={revision:1,at:0,evidence:['git:abc'],decision:'POC works',reason:'Tests green'};
  const after='9000000000000000';
  for(const op of ['agenda.history','agenda.entry']) assert.ok(capabilitiesFor(ctx).includes(op));
  const page=await useCapability('agenda.history',{after},{ctx,execute:async(op,input)=>{
    assert.deepEqual(input,{after,limit:10});
    return {entries:[entry],next:'8000000000000000'};
  }});
  assert.equal(page.entries[0].evidenceCount,1);
  assert.ok(page.next);
  const details=await useCapability('agenda.entry',{revision:1},{ctx,execute:async()=>({entry})});
  assert.deepEqual(details.entry,entry);
});

test('past private journal inspection identifies a recorded or uncertain effect without content or bearer material',async()=>{
  const ctx=context(),turnId='a'.repeat(64),text='private chat content';
  assert.ok(capabilitiesFor(ctx).includes('journal.inspect'));
  const result=await useCapability('journal.inspect',{turnId},{ctx,execute:async(op,input)=>{
    assert.equal(op,'journal.get');
    assert.deepEqual(input,{id:turnId,offset:0});
    return {entry:{steps:[
      {decision:{op:'dm.send',input:{peerId:'kai',text}},result:{conversationId:'conv-1',messageId:'message-1',text}},
      {decision:{op:'browser.start',input:{}},result:{session:{id:'session-1',token:'private'}}},
      {decision:{op:'mail.send',input:{to:'teammate@example.org',subject:text,text}}},
    ]}};
  }});
  assert.deepEqual(result.steps.map(s=>s.status),['confirmed','confirmed','unknown']);
  assert.deepEqual(result.steps[0].result,{messageId:'message-1',conversationId:'conv-1'});
  assert.deepEqual(result.steps[1].result.session,{id:'session-1'});
  assert.equal(JSON.stringify(result).includes('private'),false);
});

test('Unicode and escaped tool output fits the durable journal receipt',async()=>{
  for(const char of ['文',String.fromCharCode(1)]) {
    const text=char.repeat(5900);
    const result=await useCapability('knowledge.list',{},{ctx:context(),call:async()=>({memories:[{text},{text}]})});
    assert.ok(result.memories[0].text.length>0);
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=24_000);
  }
});

test('the image entrypoint consumes the broker credential before employee shells can inspect the resident environment',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'co-credential-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(path.join(dir,'src'));
  const residentModule=new URL('../src/resident.mjs',import.meta.url).href;
  await writeFile(path.join(dir,'src/resident.mjs'),`
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    import {readEmployeeCapability} from ${JSON.stringify(residentModule)};
    assert.ok(process.execArgv.includes('--disable-sigusr1'));
    assert.equal(readEmployeeCapability(),'entrypoint-fixture');
    assert.equal(process.env.PEROTTINO_EMPLOYEE_CAPABILITY,undefined);
    assert.equal(readFileSync('/proc/self/environ','utf8').includes('entrypoint-fixture'),false);
    assert.throws(()=>readFileSync(3),{code:'EBADF'});
  `);
  const entrypoint=new URL('../src/employee-entrypoint.sh',import.meta.url).pathname;
  execFileSync('bash',[entrypoint,'node','src/resident.mjs'],{
    cwd:dir,env:{PATH:process.env.PATH,PEROTTINO_EMPLOYEE_CAPABILITY:'entrypoint-fixture'},
  });
});

// The only mock is the Bedrock response stream. The installed SDK and CLI execute
// real shell calls in successive decision processes under the resident settings.
test('an employee builds and tests locally before a push, then resumes its checkout on a later turn', {timeout:60_000}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(),'co-checkout-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const runtime = await startWorkspaceRuntime({base:dir,employeeId:'ada'});
  t.after(() => runtime.close());
  await runtime.setEnabled(true);
  const cli = 'node ' + JSON.stringify(new URL('../scripts/workspace.mjs',import.meta.url).pathname);
  configure(t, {...deploymentInputs,
    PEROTTINO_WORKSPACE:dir, PEROTTINO_WORKSPACE_SOCKET:runtime.socket, AGENT_ID:'ada', GH_TOKEN:'synthetic-writer-token'});
  const checkInputs = Object.entries(deploymentInputs).map(([key,value]) => `test "$${key}" = '${value}'`).join(' && ');
  const remote = path.join(dir,'origin.git');
  execFileSync('git',['init','--bare','-q',remote]);
  let steps = [
    checkInputs + ' && test -n "$GH_TOKEN" && git init -q && git switch -qc task-42 && printf "module.exports = false;\\n" > app.cjs && printf "require(\x27node:assert\x27).equal(require(\x27./app.cjs\x27), true);\\n" > test.cjs && node test.cjs',
    'printf "module.exports = true;\\n" > app.cjs && node test.cjs && git add app.cjs test.cjs && git commit -qm tested && git status --porcelain',
  ];
  steps[1] += ' && ' + cli + ' start fixture sleep 300';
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
  const lifecycle=[];
  async function run(kind, agent = context().agent) {
    try {
      await companySdkDecision({...context(kind),agent},AbortSignal.timeout(25_000),{CodexImplementation:FixtureBedrock,onNativeActivity:event=>lifecycle.push(event)});
    } catch (error) { throw failure ?? error; }
  }
  await run('pulse');
  assert.ok(observed.some(output => output.includes('AssertionError')), 'The model saw the failing assertion');
  assert.ok(observed.some(output => output.includes('code 0') || output.includes('exit_code')), 'A corrected test must succeed');
  const checkout = path.join(dir,'ada');
  assert.equal(await readFile(path.join(checkout,'app.cjs'),'utf8'),'module.exports = true;\n');
  assert.equal(execFileSync('git',['-C',checkout,'log','-1','--format=%an']).toString().trim(),'Ada Reed');
  assert.equal(execFileSync('git',['--git-dir',remote,'branch','--list']).toString(),'');
  await writeFile(path.join(checkout,'AGENTS.md'),projectGuide);
  steps = [cli + ' status fixture | grep -q running && ' + cli + ' stop fixture && git remote add origin '+remote+' && git push -q origin task-42'];
  await run('message');
  await runtime.close();
  delete process.env.PEROTTINO_WORKSPACE_SOCKET;
  assert.ok(sawGuide,'The next native Codex turn receives the project’s AGENTS.md');
  assert.equal(execFileSync('git',['--git-dir',remote,'rev-parse','refs/heads/task-42']).toString(),
    execFileSync('git',['-C',checkout,'rev-parse','HEAD']).toString());
  const tested = execFileSync('git',['-C',checkout,'rev-parse','HEAD']).toString().trim();
  process.env.AGENT_ID = 'kai';
  steps = ['git clone -q --branch task-42 '+remote+' app && cd app && test "$(git rev-parse HEAD)" = '+tested+
    ' && node test.cjs && touch ../review-tested'];
  await run('pulse',{id:'kai',name:'Kai Silva'});
  assert.equal(await readFile(path.join(dir,'kai','review-tested'),'utf8'),'');
  // Replace the author's ephemeral disk and recover the same tested revision from Git.
  process.env.AGENT_ID='ada';
  await rm(checkout,{recursive:true});
  steps=['git clone -q --branch task-42 '+remote+' recovered && cd recovered && test "$(git rev-parse HEAD)" = '+tested+
    ' && node test.cjs && touch ../recovered-tested'];
  await run('pulse');
  assert.equal(await readFile(path.join(dir,'ada','recovered-tested'),'utf8'),'');
  assert.ok(lifecycle.some(event=>event.kind==='native.shell' && event.status==='succeeded'));
  assert.ok(lifecycle.some(event=>event.kind==='native.shell' && event.status==='failed'));
  assert.ok(lifecycle.some(start=>start.status==='started' && lifecycle.some(end=>end.itemId===start.itemId && end.status==='succeeded')));
  assert.doesNotMatch(JSON.stringify(lifecycle),/app.cjs|synthetic-writer-token|printf/);
});
