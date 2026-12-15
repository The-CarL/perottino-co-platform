import { createConnection } from 'node:net';

const args = process.argv.slice(2);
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
} else {
  try {
    const socket = process.env.PEROTTINO_WORKSPACE_SOCKET;
    if (!socket) throw new Error('Unavailable outside native employee turns.');
    const reply = await new Promise((resolve,reject) => {
      const connection = createConnection(socket);
      let body = '';
      connection.setEncoding('utf8');
      connection.setTimeout(22_000, () => connection.destroy());
      connection.on('connect',() => connection.write(JSON.stringify({args,cwd:process.cwd()}) + '\n'));
      connection.on('data',chunk => {body += chunk;});
      connection.on('error',() => connection.destroy());
      connection.on('close',() => {
        try {resolve(JSON.parse(body));}
        catch {reject(new Error('Workspace unavailable or result unknown. Check list before retrying.'));}
      });
    });
    if (reply.error) throw new Error(reply.error);
    console.log(JSON.stringify(reply.result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
