import { createHash, randomUUID } from 'node:crypto';
import { operationFailure } from './telemetry.mjs';
import { awsDenials } from './aws-denials.mjs';
import { helperRef } from './turn-meter.mjs';
import { commandName, shellDetail, shellFailureReason } from './command-observation.mjs';

const commands = [
  ['tests.run', /^(?:npm (?:test|run test)|yarn test|pnpm (?:test|run test)|node --test|pytest|python3? -m pytest|go test|cargo test)(?: |$)/],
  ['git.commit', /^git commit(?: |$)/],
  ['git.push', /^git push(?: |$)/],
  ['github.pr.create', /^gh pr create(?: |$)/],
  ['github.pr.review', /^gh pr review(?: |$)/],
  ['github.pr.merge', /^gh pr merge(?: |$)/],
];
export const nativeActionNames = new Set(commands.map(([name])=>name));
export const subagentActions = new Set(['spawn_agent','send_input','wait','resume_agent','close_agent']);
function shellAction(raw) {
  if (typeof raw!=='string' || raw.length>8192) return undefined;
  // Some SDKs render shell argv as a single quoted literal. Accept only this
  // wrapper and simple tokens. Never evaluate code, expand variables or retain args.
  const wrapped=/^(?:\/bin\/)?(?:ba)?sh -(?:lc|c) (['"])([^'"\r\n]+)\1$/.exec(raw);
  const command=(wrapped?.[2] ?? raw).trim().replace(/^\/usr\/bin\//,'');
  if (!/^[A-Za-z0-9._:/@,+%= -]+$/.test(command)) return undefined;
  return commands.find(([,pattern])=>pattern.test(command))?.[0];
}

// Consume the SDK event stream once. Keep raw shell commands, output and paths local.
export async function observeNativeTurn(thread,prompt,options,publish,meter,onParentThread) {
  const attempt=randomUUID(), open=new Map(), items=[];
  const elapsed=start=>({durationMs:Math.max(0,Math.round(performance.now()-start))});
  let finalResponse='', usage=null, failed=false;
  async function emit(event) {
    try { await publish(event); }
    catch { operationFailure('tool.execute',{command:'activity.record',reason:'service_unavailable'}); }
  }
  try {
    const {events}=await thread.runStreamed(prompt,options);
    for await (const event of events) {
      // The parent SDK stream starts before it can dispatch shell commands.
      // Keep this identifier local, separate from recorded activity and helper IDs.
      if (event.type==='thread.started') {
        onParentThread?.(event.thread_id);
        onParentThread=undefined;
      }
      // Closing this iterator early kills the CLI before its final trace flush.
      if (event.type==='turn.failed') {failed=true;continue;}
      if (event.type==='turn.completed') usage=event.usage;
      if (!['item.started','item.completed'].includes(event.type)) continue;
      const item=event.item;
      if (event.type==='item.completed') meter?.observe(item);
      if (event.type==='item.completed' && item.type==='agent_message') finalResponse=item.text;
      // A collaboration item can contain prompts, child thread IDs and entire
      // responses. Record only the SDK operation and its own lifecycle.
      const subagent=item.type==='collab_tool_call' && subagentActions.has(item.tool);
      const kind=subagent ? 'native.subagent' : item.type==='command_execution' ? 'native.shell' :
        item.type==='file_change' ? 'native.file' : null;
      if (!kind || typeof item.id!=='string' || !item.id) continue;
      const itemId=createHash('sha256').update(JSON.stringify([attempt,kind,item.id])).digest('hex');
      const previous=open.get(itemId);
      const shell=kind==='native.shell';
      const action = subagent ? item.tool : shell ? shellAction(item.command) ?? previous?.activity.action : undefined;
      const name=shell && (item.command ? commandName(item.command) : previous?.activity.commandName ?? 'shell');
      const receiver=subagent && item.receiver_thread_ids?.length===1 && helperRef(item.receiver_thread_ids[0]);
      const detail=shell && (item.command ? shellDetail(item.command,name) : previous?.activity.shellDetail);
      const activity = {kind,itemId,...(action && {action}),...(shell && {commandName:name}),
        ...(detail && {shellDetail:detail}),...(receiver && {helperRef:receiver})};
      if (event.type==='item.started') {
        open.set(itemId,{activity,start:performance.now()});
        await emit({...activity,status:'started'});
      } else {
        open.delete(itemId);
        const exit=shell && Number.isInteger(item.exit_code);
        const status=item.status==='failed' || item.status==='declined' || (exit && item.exit_code!==0) ? 'failed' :
          item.status==='completed' ? 'succeeded' : 'unknown';
        if (!subagent) items.push({type:item.type,status:item.status,...(exit && {exit_code:item.exit_code})});
        // Stack event queries can succeed while reporting a failed resource action.
        // Keep those observations separate from the exit status of the shell.
        const denials=shell ? awsDenials(item.command ?? name,item.aggregated_output) : [];
        await emit({...activity,status,...(exit && item.exit_code>=-255 && item.exit_code<=255 && {exitCode:item.exit_code}),
          ...(shell && previous && elapsed(previous.start)),
          ...(shell && status==='failed' && {reasonCode:shellFailureReason(item,action,denials)}),
          ...(shell && status==='unknown' && {reasonCode:'unknown_outcome'}),
          ...(denials.length && {denials}),
          ...(kind==='native.file' && Array.isArray(item.changes) && {fileCount:item.changes.length})});
      }
    }
  } catch (error) {
    if (!failed) throw error;
  } finally {
    for (const {activity,start} of open.values()) await emit({...activity,status:'unknown',
      ...(activity.kind==='native.shell' && {...elapsed(start),reasonCode:'interrupted'})});
  }
  if (failed) throw new Error('Native model turn failed.');
  return {items,finalResponse,usage};
}
