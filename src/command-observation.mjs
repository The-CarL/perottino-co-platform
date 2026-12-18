import { awsCommandName, isAwsCommandName } from './aws-denials.mjs';

// Project output can include tokens, program text, private paths and message
// bodies. Use names from this vocabulary only, including at the broker.
const names = new Set(('aws sh bash zsh shell node python python3 pip pip3 curl wget tar unzip zip jq '+
  'sed awk find head tail cat grep rg ls pwd mkdir mv cp rm touch chmod diff du df sort wc xargs test '+
  'employee employee-inbox make cmake cargo go rustc java javac tsc eslint playwright docker podman '+
  'npm npx yarn pnpm bun deno pipenv pytest git gh cdk sam terraform kubectl helm').split(' '));
const commands = {
  git:'status diff log show rev-parse checkout branch switch worktree config clone remote fetch pull add commit push restore rebase merge tag reset ls-files',
  gh:'pr issue repo api auth run workflow',
  'gh pr':'list checks create view review merge diff status comment close',
  npm:'install ci run test start build publish audit pack init',
  'npm run':'test build lint check start dev typecheck',
  node:'--test --check',python:'-m',python3:'-m',
  'python -m':'pytest pip unittest','python3 -m':'pytest pip unittest',
  yarn:'install test build lint',pnpm:'install run test build lint',go:'test build run',cargo:'test build run',
  docker:'build run ps pull push compose images',cdk:'synth deploy diff destroy',terraform:'init plan apply destroy',
};
for (const [tool,verbs] of Object.entries(commands)) for (const verb of verbs.split(' ')) names.add(tool+' '+verb);
export const isCommandName = value => names.has(value) || isAwsCommandName(value);

export function commandName(raw) {
  if (typeof raw!=='string') return 'shell';
  // Never evaluate shell syntax. Only a leading recognizable invocation can
  // label a command. A compound shell invocation may fail in a later command.
  const cmd=raw.slice(0,8192).trim()
    .replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -(?:lc|c) ['"]?/,'').replace(/['"]$/,'')
    .trimStart().replace(/^set -[a-z]+(?: pipefail)?[;\n]\s*/,'')
    .replace(/^cd [^;&|\n]{1,1024}(?:&&|[;\n])\s*/,'')
    .replace(/^(?:[A-Za-z_]\w*=\S+\s+)+/,'').replace(/^(?:\/usr\/(?:local\/)?bin\/|\/bin\/)/,'');
  const first=cmd.split(/[\r\n;&|]/,1)[0];
  const [tool,verb,sub]=first.split(/\s+/,3);
  if (tool==='aws') return awsCommandName(first) ?? 'aws';
  if (first.length===cmd.length) {
    for (const label of [tool+' '+verb+' '+sub,tool+' '+verb]) if (names.has(label)) return label;
  }
  return names.has(tool) ? tool : 'shell';
}

const reasons = new Set(['aws_denied','command_not_found','not_executable','timeout','permission_denied','disk_full',
  'network_error','test_failed','nonzero_exit','command_failed','interrupted','unknown_outcome']);
export const isShellReason = value=>reasons.has(value);
export function shellFailureReason(item,action,denials) {
  if (denials.length) return 'aws_denied';
  const tail=typeof item.aggregated_output==='string' ? item.aggregated_output.slice(-4096) : '';
  if (item.exit_code===127 || /\bcommand not found\b/i.test(tail)) return 'command_not_found';
  if (item.exit_code===126) return 'not_executable';
  if (/\b(no space left on device|ENOSPC)\b/i.test(tail)) return 'disk_full';
  if (/\b(permission denied|EACCES|EPERM)\b/i.test(tail)) return 'permission_denied';
  if (/\b(timed out|ETIMEDOUT)\b/i.test(tail)) return 'timeout';
  if (/\b(ECONNREFUSED|ENETUNREACH|ENOTFOUND|ECONNRESET|could not resolve host)\b/i.test(tail)) return 'network_error';
  if (action==='tests.run') return 'test_failed';
  return item.exit_code ? 'nonzero_exit' : 'command_failed';
}
