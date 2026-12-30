import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listenServer } from './private-socket.mjs';
import { createWorkspaceBrowser } from './workspace-browser.mjs';

// This lives in the resident, outside the lifetime of a single SDK invocation.
// It never receives the broker capability or forwards the resident environment.
export async function startWorkspaceRuntime({ base, employeeId, signal, inbox }) {
  if (!path.isAbsolute(base) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(employeeId))
    throw new Error('Invalid workspace binding.');
  mkdirSync(base, { mode:0o700, recursive:true });
  const root = path.join(realpathSync(base), employeeId);
  mkdirSync(root, { mode:0o700, recursive:true });
  if (realpathSync(root) !== root) throw new Error('Invalid workspace directory.');
  const dir = await mkdtemp(path.join(tmpdir(), 'employee-'));
  const socket = path.join(dir,'workspace.sock');
  const clients = new Set();
  let active, draining, closing, tools, allowed = false, boundInbox = false;

  let latestDirection;
  function noticeInbox(value) {
    latestDirection=value?.messages?.filter(message=>message.urgent).sort((a,b)=>b.at.localeCompare(a.at))[0];
  }

  function inside(directory) {
    const actual = realpathSync(directory);
    if (actual !== root && !actual.startsWith(root + path.sep)) throw new Error('Run from your workspace.');
    return actual;
  }

  // The resident installs only the operations allowed on the current delivery.
  // Each new CLI process must present the current turn's local binding. A shell
  // left behind by a previous turn cannot borrow the next delivery's authority.
  function bindCompanyTools(handler,parentThreadId) {
    if (!active || tools || closing || signal?.aborted || typeof handler !== 'function' || typeof parentThreadId !== 'function')
      throw new Error('Cannot bind company tools.');
    const binding = randomUUID();
    // Socket callbacks run in the listener's context. Carry the employee turn
    // and trace through to each company operation, including asynchronous work.
    const dispatch = AsyncLocalStorage.bind(handler);
    let open = true, tail = Promise.resolve();
    async function unbind() {
      open = false;
      await tail;
      if (tools === current) tools = undefined;
    }
    const current = {
      unbind,
      accepts: key => open && key === binding,
      // Native helpers inherit the turn binding but their CLI shells have
      // distinct thread IDs. This guards routing inside a shared workspace.
      isParent: id => typeof id === 'string' && id.length>0 && id === parentThreadId(),
      async call(op,input,client) {
        // A single delivery journal orders calls, even from parallel shell tools.
        const run = tail.then(() => {
          if (!open || client.destroyed) throw new Error('Turn closed.');
          return dispatch(op,input);
        });
        tail = run.then(() => {}, () => {});
        const result = await run;
        if (!open) throw new Error('Turn closed.');
        return result;
      },
    };
    tools = current;
    boundInbox = true;
    return Object.assign(unbind,{binding});
  }

  const server = createServer(client => {
    const generation = active, turn = tools;
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => client.destroy());
    client.setTimeout(20_000, () => client.destroy());
    let request = '';
    client.setEncoding('utf8');
    client.on('data', async chunk => {
      request += chunk;
      if (Buffer.byteLength(request) > 128 * 1024) return client.destroy();
      if (!request.includes('\n')) return;
      client.pause();
      let payload;
      try { payload = JSON.parse(request); }
      catch { return client.end(JSON.stringify({error:'Invalid workspace request.'})); }
      if (payload?.op !== undefined) {
        try {
          const {op,input,cwd} = payload;
          if (!generation || generation !== active || !turn?.accepts(payload.turn) ||
              typeof op !== 'string' || !/^[a-z][a-zA-Z0-9.]{0,63}$/.test(op) ||
              !input || typeof input !== 'object' || Array.isArray(input))
            throw new Error('Invalid company command.');
          inside(cwd);
          if (!turn.isParent(payload.threadId))
            return client.end(JSON.stringify({error:'Only the employee parent thread can run company commands. Return findings to the parent.'}));
          client.setTimeout(120_000);
          const result = await turn.call(op,input,client);
          const notice=latestDirection?.messageId;
          const changed=notice && turn.lastNotice!==notice;
          if (changed) turn.lastNotice=notice;
          const response = JSON.stringify({result,...(changed && {pendingDirection:true})});
          if (Buffer.byteLength(response) > 256 * 1024) throw new Error('Response too large.');
          client.end(response);
        } catch {
          // Exceptions may contain caller input, provider credentials or metadata.
          client.end(JSON.stringify({error:'Company command unavailable or result unknown. Check receipts before retrying.'}));
        }
        return;
      }
      try {
        if (!generation || active !== generation) throw new Error('Workspace access disabled.');
        const {args,cwd} = payload ?? {};
        if (request.length > 16_384 || !Array.isArray(args) || args.some(s => typeof s !== 'string' || s.includes('\0')))
          throw new Error('Invalid workspace command.');
        const checkTurn = () => args[0] !== 'inbox' || (!boundInbox && payload.turn === undefined) || turn?.accepts(payload.turn);
        if (!checkTurn()) throw new Error('Inbox unavailable.');
        const result = await generation.run(args, inside(cwd));
        if (generation !== active || !checkTurn()) throw new Error('Workspace access changed.');
        client.end(JSON.stringify({result}));
      } catch (error) {
        // Never send child output, launch arguments or Playwright logs to resident logs.
        client.end(JSON.stringify({error:error.code ? 'Workspace operation failed (' + error.code + ').' : error.message}));
      }
    });
  });
  server.maxConnections = 16;

  async function setEnabled(enabled) {
    allowed = enabled;
    if (!enabled) {
      const current = active;
      active = undefined;
      if (current) draining = Promise.all([tools?.unbind(),current.close()]);
      return draining;
    }
    await draining;
    if (!allowed || active || closing || signal?.aborted) return;
    const home = mkdtempSync(path.join(dir,'local-'));
    const env = { HOME:home, TMPDIR:home, PATH:path.dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin', LANG:'C.UTF-8' };
    const browser = createWorkspaceBrowser(env);
    const jobs = new Map();

    function describe([name,job]) {
      return {name,startedAt:job.startedAt,state:job.exit ? 'exited' : 'running', ...job.exit};
    }
    async function run([op,name,...args],cwd) {
      if (op === 'inbox') {
        if (!inbox) throw new Error('Inbox unavailable.');
        try { return await inbox(name,args); }
        catch { throw new Error('Could not read delivery. Check employee-inbox list during an active turn.'); }
      }
      if (op === 'list') return {processes:Array.from(jobs,describe), browsers:browser.list()};
      if (op === 'browser') {
        return browser.run(name,args,(file,png) => {
          const target = path.resolve(cwd,file);
          inside(path.dirname(target));
          writeFileSync(target,png,{flag:'wx',mode:0o600});
          return path.relative(root,target);
        });
      }
      if (!/^[\w-]{1,48}$/.test(name ?? '')) throw new Error('Use a short process name.');
      const job = jobs.get(name);
      if (op === 'start') {
        const [file,...params] = args;
        if (!file) throw new Error('Supply a foreground command.');
        if (job) return {...describe([name,job]),started:false};
        if (jobs.size >= 16) throw new Error('Stop unused processes first.');
        const child = spawn(file,params,{cwd,env,detached:true,stdio:['ignore','pipe','pipe']});
        const entry = {startedAt:new Date().toISOString(),tail:Buffer.alloc(0)};
        jobs.set(name,entry);
        for (const stream of [child.stdout,child.stderr]) {
          stream.on('data', chunk => {entry.tail = Buffer.concat([entry.tail,chunk]).subarray(-16_384);});
        }
        // Keep only an owned, live group identifier. A foreground launcher like
        // npm may exit before its descendants. Never leave a server behind.
        function killGroup() {
          if (!child.pid || entry.exit) return;
          try {process.kill(-child.pid,'SIGKILL');}
          catch (error) {if (error.code !== 'ESRCH') throw error;}
        }
        const closed = new Promise(resolve => child.once('close',resolve));
        entry.stop = () => { killGroup(); return closed; };
        child.once('exit',(code,signal) => {killGroup(); entry.exit = {code,signal};});
        try { await once(child,'spawn'); }
        catch (error) { jobs.delete(name); throw error; }
        return {...describe([name,entry]),started:true};
      }
      if (!job) throw new Error('Unknown process. Check list before resuming.');
      if (op === 'status') return describe([name,job]);
      if (op === 'logs') return {...describe([name,job]),tail:job.tail.toString()};
      if (op !== 'stop') throw new Error('Unknown command. See help.');
      await job.stop();
      if (jobs.get(name) === job) jobs.delete(name);
      return {name,stopped:true};
    }
    active = {run,async close() {
      await Promise.all([browser.close(), ...Array.from(jobs.values(),job => job.stop())]);
      await rm(home,{recursive:true,force:true,maxRetries:2});
    }};
  }

  function close() {
    return closing ??= (async () => {
      signal?.removeEventListener('abort',abort);
      for (const client of clients) client.destroy();
      const stopped = new Promise(resolve => server.close(resolve));
      await Promise.all([stopped,setEnabled(false)]);
      await rm(dir,{recursive:true,force:true,maxRetries:2});
    })();
  }
  function abort() { void close().catch(() => {}); }
  try {
    await listenServer(server,socket);
    await chmod(socket,0o600);
    signal?.addEventListener('abort',abort,{once:true});
    signal?.throwIfAborted();
    return {path:root,base:path.dirname(root),socket,setEnabled,bindCompanyTools,noticeInbox,close};
  } catch (error) { await close(); throw error; }
}
