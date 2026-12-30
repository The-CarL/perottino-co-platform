import { fstatSync } from 'node:fs';
import { createConnection } from 'node:net';

const args = process.argv.slice(2);
const company = args[0] === 'company';
const usage = 'employee help  |  employee OPERATION [JSON_OBJECT]  |  employee OPERATION -  (read JSON from stdin)';
const tooLarge = 'Company command exceeds 128 KiB. Share larger files using files.fromWorkspace.';

async function companyInput(value) {
  // An explicit "-" works with all pipes, including Node's socket-based stdio.
  // Omitted input normally means {}. Do not wait on a long-lived shell for EOF.
  if (value === '-' || (value === undefined && (fstatSync(0).isFIFO() || fstatSync(0).isFile()))) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      if ((bytes += chunk.length) > 128 * 1024) throw new Error(tooLarge);
      chunks.push(chunk);
    }
    value = Buffer.concat(chunks).toString('utf8');
  }
  if (value === undefined) return {};
  let input;
  try { input = JSON.parse(value); } catch { /* Do not echo private input. */ }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(usage);
  return input;
}

if (!args.length || args[0] === 'help' || args[0] === '--help') {
  console.log([
    'Resident tools for synthetic tests in your current employee workspace',
    'node /app/scripts/workspace.mjs list',
    '  start NAME PROGRAM [ARG ...]  |  status NAME  |  logs NAME  |  stop NAME',
    '  browser open NAME URL [mobile|desktop]',
    '  browser read NAME [SELECTOR]  |  browser wait NAME SELECTOR',
    '  browser click NAME SELECTOR  |  browser fill NAME SELECTOR TEXT',
    '  browser image NAME NEW.png   |  browser reload NAME',
    '  browser reopen NAME [URL]    |  browser close NAME',
    'Check list before resuming. Keep secrets out of commands, pages and logs.',
    'See /app/reference/RESIDENT-TOOLS.md for scope and recovery.',
  ].join('\n'));
} else if (company && (!args[1] || args[1] === '--help')) {
  console.log(usage);
} else {
  try {
    const socket = process.env.PEROTTINO_WORKSPACE_SOCKET;
    if (!socket) throw new Error('Unavailable outside native employee turns.');
    const turn = process.env.PEROTTINO_COMPANY_TURN;
    if (company && !turn) throw new Error('Company commands require an active work turn.');
    if (company && (args.length > 3 || !/^[a-z][a-zA-Z0-9.]{0,63}$/.test(args[1]))) throw new Error(usage);
    const payload = company
      ? {op:args[1],threadId:process.env.CODEX_THREAD_ID,input:args[1] === 'help' && args.length === 2 ? {} : await companyInput(args[2]),turn}
      : {args,...(args[0] === 'inbox' && turn && {turn})};
    const request = JSON.stringify({...payload,cwd:process.cwd()}) + '\n';
    if (Buffer.byteLength(request) > 128 * 1024) throw new Error(tooLarge);
    const reply = await new Promise((resolve,reject) => {
      const connection = createConnection(socket);
      let body = '';
      connection.setEncoding('utf8');
      connection.setTimeout(company ? 122_000 : 22_000, () => connection.destroy());
      connection.on('connect',() => connection.write(request));
      connection.on('data',chunk => {
        body += chunk;
        if (company && Buffer.byteLength(body) > 256 * 1024) connection.destroy();
      });
      connection.on('error',() => connection.destroy());
      connection.on('close',() => {
        try {resolve(JSON.parse(body));}
        catch {reject(new Error(company
          ? 'Company command unavailable or result unknown. Check receipts before retrying.'
          : 'Workspace unavailable or result unknown. Check list before retrying.'));}
      });
    });
    if (reply.error) throw new Error(reply.error);
    if (company && reply.pendingDirection) console.error('New direction may be waiting. Check employee-inbox list before continuing.');
    if (company && (reply.result?.ok === false || reply.result?.error)) process.exitCode = 1;
    console.log(company && args[1] === 'help' && typeof reply.result === 'string'
      ? reply.result : JSON.stringify(reply.result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
