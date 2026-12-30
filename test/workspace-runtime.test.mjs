import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { startWorkspaceRuntime } from '../src/workspace-runtime.mjs';
import { runCompanyResident } from '../src/company-worker.mjs';

const cli = fileURLToPath(new URL('../scripts/workspace.mjs',import.meta.url));
const run = promisify(execFile);

// A real but wholly local app. Verify both per-context state and shared state.
const application = `
import http from 'node:http';
const participants = [];
const server = http.createServer((req,res) => {
  if (req.url === '/players') return res.end(participants.join(','));
  if (req.url === '/join' && req.method === 'POST') {
    participants.push(req.headers['x-player']);
    return res.end();
  }
  res.setHeader('content-type','text/html');
  res.end(\`<meta name="viewport" content="width=device-width">
    <input id=name><button>Join</button><main></main><footer></footer>
    <script>
      const display = () => document.querySelector("main").textContent =
        (localStorage.player || "new") + (window.innerWidth < 500 ? "-mobile" : "-desktop");
      document.querySelector("button").onclick = async () => {
        localStorage.player = document.querySelector("input").value;
        await fetch("/join",{method:"POST", headers:{"x-player":localStorage.player}});
        display();
      };
      display();
      setInterval(async () => document.querySelector("footer").textContent = await (await fetch("/players")).text(),100);
    </script>\`);
});
server.listen(0,'127.0.0.1',() => console.log('http://127.0.0.1:' + server.address().port));
`;

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(),'employee-tools-'));
  const stop = new AbortController();
  const runtime = await startWorkspaceRuntime({base,employeeId:'tester',signal:stop.signal});
  t.after(async () => {await runtime.close(); await rm(base,{recursive:true,force:true});});
  const cwd = join(base,'tester','checkout');
  await mkdir(cwd);
  await writeFile(join(cwd,'app.mjs'),application);
  const invoke = async (dir,...args) => {
    // Each call is independent. The process that issued start has already
    // exited when the next call is made.
    const options = {cwd:dir,env:{PEROTTINO_WORKSPACE_SOCKET:runtime.socket},timeout:25_000};
    return JSON.parse((await run(process.execPath,[cli,...args],options)).stdout);
  };
  const call = (...args) => invoke(cwd,...args);
  async function serve() {
    await call('start','web','sh','-c','node app.mjs & wait');
    for (let attempts=0;attempts<30;attempts++) {
      const job = await call('logs','web');
      if (job.tail.startsWith('http')) return job.tail.trim();
      assert.equal(job.state,'running');
      await sleep(50);
    }
    assert.fail('Timed out while starting local app');
  }
  return {runtime,stop,base,cwd,invoke,call,serve};
}

test('resident owns foreground processes beyond a shell lifetime without inheriting credentials',async t => {
  const {runtime,base,cwd,call,invoke,serve} = await fixture(t);
  assert.equal((await stat(runtime.socket)).mode & 0o777,0o600);
  await assert.rejects(call('list'),/access disabled/);
  await runtime.setEnabled(true);
  await assert.rejects(invoke(base,'list'),/Run from your workspace/);
  await assert.rejects(call('start','bad','nonexistent-test-command'),/ENOENT/);
  const listEnv = 'console.log(JSON.stringify({cwd:process.cwd(),keys:Object.keys(process.env).sort()}))';
  await call('start','env','node','-e',listEnv);
  while ((await call('status','env')).state === 'running') await sleep(25);
  const output = await call('logs','env');
  assert.equal(output.code,0);
  assert.deepEqual(JSON.parse(output.tail),{cwd,keys:['HOME','LANG','PATH','TMPDIR']});
  assert.equal((await call('start','env','node','-e','process.exit(1)')).started,false);
  await call('stop','env');
  const url = await serve();
  assert.equal((await fetch(url)).status,200);
  assert.equal((await call('list')).processes[0].name,'web');
  assert.equal((await call('start','web','node','app.mjs')).started,false);
  await call('stop','web');
  await assert.rejects(fetch(url));
  assert.deepEqual((await call('list')).processes,[]);
});

test('settings changes, revoked binding and resident shutdown stop live process groups',async t => {
  const {runtime,stop,serve,call} = await fixture(t);
  let polls = 0, url;
  await runCompanyResident({actor:{id:'tester'},workerId:'worker',signal:stop.signal,
    onWorkspaceAccess:runtime.setEnabled,
    execute:async op => {
      if (op === 'worker.heartbeat') return {active:true};
      assert.equal(op,'worker.pulse');
      if (++polls === 4) throw Object.assign(new Error('Revoked'),{code:'MANAGER_DENIED'});
      return {agenda:{revision:1,nextWakeAt:Date.now()+100_000},runtimeSettings:{settings:{networkAccess:polls !== 2}}};
    },
    wait:async () => {
      if (polls === 2) {
        await assert.rejects(fetch(url));
        await assert.rejects(call('list'),/access disabled/);
      } else {
        assert.deepEqual((await call('list')).processes,[]);
        url = await serve();
        assert.equal((await fetch(url)).status,200);
      }
    },
  });
  assert.equal(polls,4);
  await assert.rejects(fetch(url));
  await runtime.setEnabled(true);
  url = await serve();
  stop.abort();
  await runtime.close();
  assert.equal(existsSync(runtime.socket),false);
  await assert.rejects(fetch(url));
});

test('local HTTPS policy, isolated mobile and desktop users, live host and browser recovery between shells',{
  skip:!existsSync('/usr/bin/chromium-headless-shell') && !existsSync(chromium.executablePath()) && 'Install Chromium with npm run setup:browser',
  timeout:60_000,
},async t => {
  const {runtime,base,cwd,serve,call} = await fixture(t);
  await runtime.setEnabled(true);
  const url = await serve();
  const browser = (...args) => call('browser',...args);
  await assert.rejects(browser('open','host','http://example.test/'),/HTTPS/);
  await assert.rejects(browser('open','host','file:///tmp/'),/HTTPS/);
  await browser('open','host',url);
  await browser('fill','host','#name','Host');
  await browser('click','host','button');
  await browser('wait','host','text=Host-desktop');
  await browser('open','first',url,'mobile');
  await browser('open','second',url,'mobile');
  for (const guest of ['first','second']) {
    assert.equal((await browser('read',guest,'main')).text,'new-mobile');
    await browser('fill',guest,'#name',guest);
    await browser('click',guest,'button');
    await browser('wait',guest,'text=' + guest + '-mobile');
  }
  assert.equal((await call('list')).browsers.length,3);
  assert.equal((await browser('open','host',url)).created,false);
  await browser('wait','host','text=Host,first,second');
  await browser('reload','host');
  assert.equal((await browser('read','host','main')).text,'Host-desktop');
  await browser('reopen','first');
  assert.equal((await browser('read','first','main')).text,'first-mobile');
  await browser('image','second','mobile.png');
  assert.equal((await readFile(join(cwd,'mobile.png'))).subarray(1,4).toString(),'PNG');
  await assert.rejects(browser('image','second','mobile.png'),/failed/);
  await symlink(base,join(cwd,'outside'));
  await assert.rejects(browser('image','second','outside/test.png'),/failed/);
  assert.equal(existsSync(join(base,'test.png')),false);
  await browser('close','second');
  assert.equal((await call('list')).browsers.length,2);
  await runtime.setEnabled(false);
  await runtime.setEnabled(true);
  assert.deepEqual(await call('list'),{processes:[],browsers:[]});
  await assert.rejects(fetch(url));
});
