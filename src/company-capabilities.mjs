import {interactiveResource} from './browser.mjs';
import {isChiefExecutive} from './executive.mjs';
import {transferWorkspaceFile} from './mail-workspace.mjs';
import {settingRanges} from './company-settings.mjs';
// The runtime supplies the actor, lease and idempotency keys. Decisions
// describe business inputs only; no decision can call a generic broker command.
export const capabilityFields = {
  'directory.team':{employeeId:'?string',after:'?string'},
  'reorg.list':{after:'?string'}, 'reorg.get':{proposalId:'string',offset:'?integer'},
  'reorg.propose':{employeeIds:'array',newManagerId:'string',reason:'string',replacesId:'?string'},
  'reorg.decide':{proposalId:'string',decision:'reorgDecision',note:'?string'},
  'reorg.apply':{proposalId:'string'},
  'agenda.summaries':{employeeIds:'array'},
  'agenda.history':{after:'?string'}, 'agenda.entry':{revision:'integer'}, 'journal.inspect':{turnId:'string',offset:'?integer'},
  'payment.request':{reason:'string',projectId:'?string'}, 'payment.list':{after:'?string'}, 'payment.get':{paymentId:'string'},
  'application.role':{operation:'string',name:'string',service:'string',commit:'?string',branch:'?string',author:'?string',roleId:'?string'},
  'application.ecs':{operation:'string',cluster:'string',service:'string',taskDefinitionArn:'string',
    subnets:'array',securityGroups:'array',desiredCount:'integer',targetGroupArn:'?string',containerName:'?string',
    containerPort:'?integer',commit:'?string',branch:'?string',author:'?string'},
  'capabilities.list':{},
  'cost.usage':{start:'?string',end:'?string',groupBy:'?string',after:'?string'},
  'cost.report':{start:'?string',end:'?string'},
  'task.resume':{taskId:'string',clarification:'?string'},
  'communications.list':{channel:'?string',employeeId:'?string',query:'?string',threadId:'?string',after:'?string'},
  'communications.read':{channel:'string',threadId:'string',messageId:'string',offset:'?integer'},
  'messages.receipts':{peerId:'?string',conversationId:'?string',messageId:'?string',expectedText:'?string',beforeSeq:'?integer'},
  'files.list':{prefix:'?string',after:'?string'}, 'files.read':{path:'string',version:'?integer',offset:'?integer'},
  'files.fromWorkspace':{localPath:'string',path:'string'}, 'files.toWorkspace':{path:'string',version:'integer',localPath:'string'},
  'files.write':{path:'string',text:'string',expectedVersion:'?integer'}, 'files.versions':{path:'string',after:'?string'},
  'soul.get':{}, 'settings.effective':{}, 'settings.summary':{employeeId:'string'}, 'settings.preferences':{},
  'settings.prefer':{expectedVersion:'integer',field:'string',value:'?string'}, 'knowledge.list':{projectId:'?string',query:'?string',after:'?string'},
  'knowledge.read':{projectId:'?string',memoryId:'string',revision:'integer',offset:'?integer'},
  'knowledge.save':{text:'string',projectId:'?string'}, 'knowledge.forget':{memoryId:'string'},
  'search':{query:'string'}, 'browser.list':{}, 'browser.start':{profileId:'?string',url:'?string'},
  'browser.navigate':{sessionId:'string',url:'string'},'browser.read':{sessionId:'string'},
  'browser.input':{sessionId:'string',kind:'inputKind',x:'?integer',y:'?integer',key:'?string',text:'?string'},
  'browser.download':{sessionId:'string',url:'string',path:'string'},'browser.screenshot':{sessionId:'string',path:'string'},
  'browser.resolve':{sessionId:'string',actionId:'string',outcome:'browserOutcome',evidence:'verification'},
  'browser.stop':{sessionId:'string',saveProfile:'?boolean'},
  'mail.send':{to:'string',subject:'string',text:'?mailBody',attachments:'?attachments'},
  'mail.reply':{threadId:'string',messageId:'string',text:'?mailBody',attachments:'?attachments'}, 'mail.list':{}, 'mail.get':{threadId:'string'},
  'promotion.list':{after:'?string',proposalId:'?string',offset:'?integer'}, 'governance.get':{employeeId:'?string'}, 'promotion.propose':{employeeId:'string',evidenceTaskIds:'?array',evidenceAgendaRevisions:'?integerArray',
    firstHireCase:'string',projectId:'string',roles:'array',maxDirectReports:'integer'},
  'promotion.approve':{proposalId:'string'}, 'grant.revoke':{employeeId:'string'},
  'project.create':{name:'string'}, 'project.list':{goalId:'?string',after:'?string'}, 'project.get':{projectId:'string'},
  'project.history':{projectId:'string',after:'?string'}, 'project.attach':{projectId:'string',goalId:'string'},
  'project.review.status':{projectId:'string',taskId:'?string',commitSha:'string'},
  'project.review':{projectId:'string',taskId:'?string',commitSha:'string',decision:'codeReview',note:'string',publicSummary:'?string'},
  'project.merge.confirm':{projectId:'string',taskId:'?string',commitSha:'string'},
  'project.handoff':{projectId:'string',branch:'?string',prNumber:'integer',commitSha:'string',previousSha:'?string'},
};
const read = ['capabilities.list','communications.list','communications.read','directory.team','agenda.history','agenda.entry','journal.inspect','payment.get','payment.list','files.list','files.read','files.versions','soul.get','settings.effective','settings.summary','settings.preferences','knowledge.list','knowledge.read','search',
  'governance.get','promotion.list','reorg.list','reorg.get','project.list','project.get','project.history','project.review.status'];
const browser = ['browser.list','browser.start','browser.navigate','browser.read','browser.input','browser.resolve','browser.stop','browser.download','browser.screenshot'];
const write = ['settings.prefer','payment.request','files.write','knowledge.save','knowledge.forget','promotion.propose',
  'reorg.propose','reorg.decide','reorg.apply','mail.list','mail.get','mail.send','mail.reply', ...browser];

// The mail broker identifies the enrolled owner and verified company senders.
// Unverified external mail can receive a reply but cannot confer employee tool access.
export function isExternalMail(ctx) {
  return ctx.kind === 'mail' && ctx.trustedOwner !== true && ctx.externalMail !== false;
}

export function capabilitiesFor(ctx) {
  if (isExternalMail(ctx)) return [];
  if (ctx.kind === 'blocker') return ['files.list','files.read','task.resume'];
  const ops = [...read,...write,'messages.receipts','project.create','project.handoff','project.review','project.merge.confirm'];
  if (ctx.directory?.some(person=>person.managerId===ctx.agent.id)) ops.push('agenda.summaries');
  if (ctx.nativeWorkspace && ctx.runtime?.settings?.networkAccess === true)
    ops.push('files.fromWorkspace','files.toWorkspace','application.role','application.ecs');
  if (ctx.canReadAwsCosts === true) ops.push('cost.report','cost.usage');
  if (isChiefExecutive(ctx.agent)) ops.push('promotion.approve');
  if (isChiefExecutive(ctx.agent) || ctx.agent?.canHire) ops.push('grant.revoke');
  // Historical work records can still be resumed by their original callers.
  if (ctx.goal || ctx.task) ops.push('project.attach','task.resume');
  return ops;
}

// Defend the journal's bounded footprint independently of any service's response.
function small(value,budget=10000,maxItems=28) {
  let left=budget;
  function visit(v) {
    if (typeof v==='string') {
      let end=0;
      for (const char of v) {
        const bytes=Buffer.byteLength(JSON.stringify(char))-2;
        if (bytes>left || end+char.length>6000) break;
        left-=bytes;
        end+=char.length;
      }
      return v.slice(0,end);
    }
    if (v===null || typeof v!=='object') return v;
    const result=Array.isArray(v)?[]:{};
    for(const [key,child] of Object.entries(v).slice(0,maxItems)) {
      if(left<120) break;
      if(child===undefined)continue;
      if(['contentBase64','dataUrl','token','capability','providerId','claimToken','traceContext','pk','sk'].includes(key)) continue;
      const overhead=Buffer.byteLength(JSON.stringify(key))+16;
      if (overhead>left) break;
      left-=overhead;
      result[key]=visit(child);
    }
    return result;
  }
  return visit(value);
}

// Previous turns may contain private message bodies, artifact contents and
// provider metadata. Only return the references needed to reconcile an action.
function journalReferences(value = {}) {
  const keys=['id','turnId','revision','version','status','role','peerId','employeeId','agentId','projectId','branch','prNumber',
    'commitSha','sha','previousSha','messageId','conversationId','threadId','to','path','paymentId','proposalId','sessionId','actionId','outcome',
    'operation','cluster','service','desiredCount'];
  return Object.fromEntries(keys.filter(key=>['number','string'].includes(typeof value[key])).map(key=>[key,value[key]]));
}

export async function useCapability(op,input,{ctx,unit,execute,call,browse,signal}) {
  if (!Object.hasOwn(capabilityFields,op)) throw new Error('Unknown employee capability.');
  if (op === 'capabilities.list') {
    if (!capabilitiesFor(ctx).includes(op)) throw new Error('Unavailable for this turn.');
    const workspace=!!ctx.nativeWorkspace && ctx.runtime?.settings?.networkAccess===true;
    const available=name=>workspace && Boolean(process.env['PEROTTINO_PROJECT_'+name]);
    return {actions:ctx.allowed ?? capabilitiesFor(ctx),workspace,
      ...(workspace && {guide:'/app/reference/WORKSPACE.md',residentTools:'/app/reference/RESIDENT-TOOLS.md',
        projectsWriter:Boolean(process.env.GH_TOKEN),dns:available('ZONE_ID') && available('DNS_ROLE_ARN'),
        publicHttps:available('HTTPS_PUBLISHER_ARN'),customerSignUp:available('CUSTOMER_AUTH'),
        note:'Configuration indicates availability only. Verify permissions, release state and the actual customer journey.'})};
  }
  if (op === 'files.fromWorkspace' || op === 'files.toWorkspace') {
    if (!capabilitiesFor(ctx).includes(op)) throw new Error('This turn has no native employee workspace.');
    return small(await transferWorkspaceFile(op,input,{execute,call,workspace:unit?.workspaceBase ?? process.env.PEROTTINO_WORKSPACE,actorId:ctx.agent.id}));
  }
  if (op === 'browser.list') {
    const {holds,...rest}=await call(op,input);
    // Put the unresolved ID ahead of potentially long session history.
    return small({...(holds && {holds}),...rest});
  }
  if (op === 'journal.inspect') {
    const {entry}=await execute('journal.get',{id:input.turnId,offset:input.offset ?? 0});
    const steps=[];
    let next=entry.offset ?? 0, bytes=0;
    for (const {decision,result} of entry.steps) {
      const status=!result || result.outcome==='unknown' ? 'unknown' : result.superseded ? 'superseded' : result.outcome==='rejected' ? 'rejected' : 'confirmed';
      const step={index:next,op:decision.op,status,input:journalReferences(decision.input)};
      if (result) {
        step.result={...journalReferences(result),...(result.error && {returnedError:true})};
        for (const kind of ['employee','project','handoff','review','merge','file','payment','proposal','session','thread','message'])
          if (result[kind]) step.result[kind]=journalReferences(result[kind]);
      }
      const reference=small(step);
      bytes+=Buffer.byteLength(JSON.stringify(reference))+1;
      if (steps.length && bytes>20_000) break;
      steps.push(reference);
      next++;
    }
    return {turnId:input.turnId,steps,...(next<entry.count && {next})};
  }
  if (op === 'agenda.summaries') {
    if (!capabilitiesFor(ctx).includes(op)) throw new Error('No direct reports for this turn.');
    if (input.employeeIds.length>12) return {error:'Request up to twelve direct reports at once.'};
    const result=await execute(op,input);
    if (Buffer.byteLength(JSON.stringify(result))>23_000)
      return {error:'These summaries exceed the tool limit. Request one direct report at a time.'};
    return result;
  }
  if (op === 'agenda.history') {
    const {entries,next}=await execute(op,{...input,limit:10});
    return {entries:entries.map(({revision,at,decision,evidence})=>({
      revision,at,decision:decision.slice(0,240),evidenceCount:evidence.length,
    })),...(next && {next})};
  }
  if (op === 'agenda.entry') {
    const {entry}=await execute(op,input);
    return small({entry:{revision:entry.revision,at:entry.at,evidence:entry.evidence,decision:entry.decision,reason:entry.reason}},20_000);
  }
  if (op === 'reorg.list') {
    const {proposals,next}=await execute(op,{...input,limit:8});
    return {proposals:proposals.map(({id,status,proposerId,approverId,createdAt,newManagerId,moves,affectedEmployeeIds})=>({
      id,status,proposerId,approverId,createdAt,newManagerId,moveCount:moves.length,affectedCount:affectedEmployeeIds.length,
    })),...(next && {next})};
  }
  if (op.startsWith('reorg.')) {
    // Keep every approved move and the reason intact. Only the potentially
    // company-wide list of affected employees can span journal receipts.
    const {proposal}=op==='reorg.get' ? await execute(op,{proposalId:input.proposalId}) : await call(op,input);
    const {affectedEmployeeIds:ids,...details}=proposal;
    const offset=input.offset ?? 0;
    if (offset>ids.length) return {error:'Use the affected employee offset supplied in next.'};
    let end=ids.length;
    const page=()=>({proposal:{...details,affectedEmployeeIds:ids.slice(offset,end)},affectedCount:ids.length,
      ...(end<ids.length && {next:{proposalId:proposal.id,offset:end}})});
    while (end>offset && Buffer.byteLength(JSON.stringify(page()))>23_000) end=offset+Math.floor((end-offset)/2);
    return page();
  }
  if (op === 'promotion.list') {
    const {offset,...selector}=input;
    if(offset!==undefined && !selector.proposalId) return {error:'Continue proposal details with the proposalId and offset supplied in next.'};
    const page=await execute(op,{...selector,limit:8});
    // Keep whole proposals and their cursor together. The generic result clipper
    // could previously discard a pending proposal or its evidence silently.
    while(page.proposals.length>1 && Buffer.byteLength(JSON.stringify(page))>23_000) {
      page.proposals.pop();
      page.next=page.proposals.at(-1).id;
    }
    if(!page.proposals.length || (offset===undefined && Buffer.byteLength(JSON.stringify(page))<=23_000)) return page;
    // A single large proposal can exceed a journal receipt. Page only the
    // immutable details, so approval or expiry cannot shift a continuation.
    const {firstHireCase,roles,artifacts,...summary}=page.proposals[0];
    const chunk=textChunk(JSON.stringify({firstHireCase,roles,artifacts}),offset ?? 0);
    if(chunk.error) return chunk;
    return {...page,proposals:[{...summary,details:chunk.text,
      ...(chunk.nextOffset && {next:{proposalId:summary.id,offset:chunk.nextOffset}})}]};
  }
  if (op === 'promotion.propose' || op === 'promotion.approve') {
    const receipt=await call(op,input);
    if(Buffer.byteLength(JSON.stringify(receipt))<=23_000) return receipt;
    // Keep the new grant intact even when the evidence needs a separate read.
    const {id,employeeId,status}=receipt.proposal;
    return {...receipt,proposal:{id,employeeId,status},detail:'Use promotion.list with proposalId to read the complete proposal.'};
  }
  if (op === 'settings.prefer') {
    const {field,expectedVersion}=input;
    const numeric=field==='converseMaxTokens' || Object.hasOwn(settingRanges,field);
    const value=input.value==null ? null : numeric && /^\d+$/.test(input.value) ? Number(input.value) : input.value;
    return small(await call(op,{expectedVersion,preferences:{[field]:value}}));
  }
  if (op === 'directory.team') {
    const {agents} = await execute('directory.list',{});
    const people = agents.filter(person => person.desiredState !== 'fired');
    const subject = people.find(person => person.id === (input.employeeId ?? ctx.agent.id));
    if (!subject) return {error:'Current employee not found.'};
    const describe = ({id,name,role,handle,managerId}) => ({id,name,role,handle,managerId:managerId ?? null});
    const manager = people.find(person => person.id === subject.managerId);
    const reports = people.filter(person => person.managerId === subject.id);
    const eligible = reports.filter(person => !input.after || person.id > input.after)
      .sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const page = eligible.slice(0,12);
    return {employee:describe(subject),manager:manager ? describe(manager) : null,
      totalReports:reports.length,directReports:page.map(describe),
      ...(eligible.length > page.length && {nextAfter:page.at(-1).id})};
  }
  if (op === 'task.resume' && ctx.kind === 'blocker') {
    if (input.taskId !== unit.task.id || !input.clarification?.trim()) return {error:'Clarify the blocked task in this notice, or pass.'};
    const {task} = await call(op,{taskId:unit.task.id,clarification:input.clarification,ifWorkStep:unit.task.workStep});
    return {taskId:task.id,status:task.status,finished:true};
  }
  if (op === 'cost.usage') {
    // A report has up to twelve groups. Preserve all counts and the continuation token.
    const result=await execute(op,input);
    if (Buffer.byteLength(JSON.stringify(result))>23_000) return {error:'Use a narrower reporting period.'};
    return small(result,23_000);
  }
  if (op === 'cost.report') {
    const {report}=await execute(op,input);
    return small({report:{...report,serviceCount:report.services.length,services:report.services.slice(0,12)}});
  }
  if (op === 'search') {
    const url='https://html.duckduckgo.com/html/?q='+encodeURIComponent(input.query.slice(0,360));
    try {
      const response=await interactiveResource({raw:url,method:'GET',signal});
      if(response.status===200) {
        const results=parseSearchResults(response.body.toString('utf8'));
        if(results.length)return {provider:'DuckDuckGo',results};
      }
    }catch(error){signal?.throwIfAborted();}
    // A credential-free search provider. Resolve and fetch through the ordinary
    // public reader; result bodies are untrusted reference material.
    const page=await browse('https://en.wikipedia.org/w/index.php?search='+encodeURIComponent(input.query),{signal});
    return {provider:'Wikipedia',url:page.url,title:page.title,text:String(page.text).slice(0,4000)};
  }
  if (['project.list','project.history','project.get','project.review.status'].includes(op)) {
    const paged=op==='project.list' || op==='project.history';
    const selector=op==='project.list' ? {...input,goalId:input.goalId??ctx.goal?.id} : input;
    // Keep every PR, SHA, review flag and cursor intact. The broker owns the
    // cursor, including any skipped rows. Retry oversized pages from the same
    // starting point. A project can contain up to 64 linked goal IDs.
    for (const limit of paged ? [12,6,3,1] : [null]) {
      const result=await execute(op,limit ? {...selector,limit} : selector);
      if (Buffer.byteLength(JSON.stringify(result))<=23_000) return small(result,Infinity,64);
    }
    return {error:'The project record exceeds the employee journal size limit.'};
  }
  if (op === 'project.create' && ctx.goal?.id && unit?.task?.id)
    return small(await call(op,{...input,goalId:ctx.goal.id,taskId:unit.task.id}));
  if (op === 'project.handoff' && unit?.task?.id) return small(await call(op,{...input,taskId:unit.task.id}));
  if (['project.review','project.merge.confirm'].includes(op) && unit?.task?.id) {
    if (ctx.kind === 'review') {
      if (input.taskId !== unit.task.id) return {error:'Use the producing task currently under review.'};
      return small(await call(op,input));
    }
    return small(await call(op,{...input,reviewTaskId:unit.task.id}));
  }
  if (op === 'messages.receipts') {
    const page=await call(op,input);
    // Keep complete per-recipient results for one message even in a company-wide
    // thread. For large pages expose every status count and allow drill-down by ID.
    const receipts=page.receipts.map(({messageId,senderId,postedAt,textMatches,deliveries})=>({
      messageId,senderId,postedAt,...(textMatches!==undefined && {textMatches}),
      ...(deliveries && {deliveries:deliveries.map(({recipientId,status,attempts})=>({recipientId,status,attempts}))}),
    }));
    const result={conversationId:page.conversationId,receipts,...(page.previousBeforeSeq && {previousBeforeSeq:page.previousBeforeSeq})};
    if(Buffer.byteLength(JSON.stringify(result))<=23_000) return result;
    return {...result,receipts:receipts.map(({deliveries,...receipt})=>{
      const counts={};
      for(const {status} of deliveries ?? []) counts[status]=(counts[status] ?? 0)+1;
      return {...receipt,deliveryCounts:counts};
    }),detail:'Use messages.receipts with a messageId for each recipient’s status.'};
  }
  if (op === 'files.list' || op === 'files.versions') {
    // Never clip a page and then give out a cursor past the omitted rows.
    // A smaller request fits even maximally escaped 500-byte paths.
    const key=op==='files.list'?'files':'versions';
    const read=async limit=>{
      const page=await call(op,{...input,limit});
      const rows=page[key].map(({path,version,size,encoding,updatedAt,authorId,sha256,parts})=>
        ({path,version,size,encoding,updatedAt,authorId,sha256,parts}));
      return {[key]:rows,...(page.next && {next:page.next})};
    };
    const result=await read(25);
    return Buffer.byteLength(JSON.stringify(result))<=10_000 ? result : read(6);
  }
  if (op === 'knowledge.list') {
    const page=await call(op,{...input,limit:8});
    const memories=page.memories.map(({id,revision,pinned,text,updatedAt,projectId})=>{
      const excerpt=textChunk(text,0,800);
      return {id,revision,pinned,updatedAt,...(projectId && {projectId}),text:excerpt.text,...(excerpt.nextOffset && {truncated:true})};
    });
    return {memories,...(page.next && {next:page.next})};
  }
  if (op === 'knowledge.read') {
    const {offset=0,...selector}=input;
    const {memory}=await call(op,selector);
    const chunk=textChunk(memory.text,offset);
    if(chunk.error) return chunk;
    return {memory:{...memory,text:chunk.text},...(chunk.nextOffset && {next:{...selector,offset:chunk.nextOffset}})};
  }
  if (op === 'communications.list') {
    const page=await execute(op,{...input,limit:6});
    const messages=page.messages.filter(row=>!unit?.eventDriven || row.direction!=='inbound').map(({channel,id,conversationId,threadId,at,senderId,members,title,subject,from,to,text,reorgId})=>({
      channel,threadId:conversationId ?? threadId,messageId:id,at,senderId,members:members.slice(0,8),memberCount:members.length,
      ...(reorgId && {reorgId}),
      ...(title && {title}),...(subject && {subject}),...(from && {from,to}),excerpt:Array.from(text).slice(0,180).join(''),
    }));
    return {messages:messages.map(row=>small(row,2400)),...(page.next && {next:page.next})};
  }
  if (op === 'communications.read') {
    const {offset=0,...selector}=input;
    const {message}=await execute(op,selector);
    if (unit?.eventDriven && message.direction==='inbound') return {error:'Inbound correspondence is handled in its own mailbox.'};
    const {text,...metadata}=message;
    const chunk=textChunk(text,offset);
    if (chunk.error) return chunk;
    return {message:{...small(metadata),text:chunk.text},...(chunk.nextOffset && {next:{...selector,offset:chunk.nextOffset}})};
  }
  // An external subject is also message content. Show mailbox routing
  // metadata separately from bodies admitted to the trusted session.
  const threadInfo=thread=>unit?.eventDriven && thread?.contact
    ? {id:thread.id,members:thread.members,contact:thread.contact,updatedAt:thread.updatedAt} : thread;
  if(op==='mail.list' && unit?.eventDriven) {
    const result=await execute(op,input);
    return small({...result,threads:result.threads.map(threadInfo)});
  }
  if(op==='mail.get') {
    const result=await execute(op,input);
    const messages=result.messages?.filter(row=>!unit?.eventDriven || row.direction!=='inbound' || row.trustedOwner===true);
    return small({thread:threadInfo(result.thread),messages:messages?.map(({id,subject,text,from,createdAt,attachments,status,processingStatus})=>({id,subject,from,createdAt,status,processingStatus,...(attachments?.length && {attachments}),text}))});
  }
  // SOUL is also a versioned text file. Continue a long tool response with
  // files.read so the next portion stays pinned to the same revision.
  if(op==='files.read' || op==='soul.get') {
    const { offset = 0, ...selector } = input;
    if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && !selector.version))
      return {error:'Continue with the file version and byte offset supplied in next.'};
    const {file} = await execute(op,selector);
    const metadata = small({path:file.path,version:file.version,sha256:file.sha256,size:file.size,
      ...(op==='soul.get' && {authorId:file.authorId,updatedAt:file.updatedAt,encoding:file.encoding,parts:file.parts})});
    if (typeof file.text !== 'string') {
      if (offset) return {error:'Byte offsets apply to text files.'};
      return {file:{...metadata, ...((file.encoding === 'base64' || file.contentBase64) && {encoding:'binary'})}};
    }
    const chunk=textChunk(file.text,offset);
    if (chunk.error) return chunk;
    return {file:{...metadata,text:chunk.text},...(chunk.nextOffset && {next:{path:file.path,version:file.version,offset:chunk.nextOffset}})};
  }
  return small(await call(op,input));
}

// Message IDs, file versions and checked memory revisions pin byte-offset continuations.
function textChunk(text,offset,budget=6000) {
  const bytes=Buffer.from(text);
  if (!Number.isSafeInteger(offset) || offset<0 || offset>bytes.length || (bytes[offset] & 0xc0)===0x80)
    return {error:'The byte offset must be on a character boundary within the selected content.'};
  let end=offset, serializedBytes=0;
  for (const char of bytes.toString('utf8',offset)) {
    serializedBytes+=Buffer.byteLength(JSON.stringify(char))-2;
    if (serializedBytes>budget) break;
    end+=Buffer.byteLength(char);
  }
  return {text:bytes.toString('utf8',offset,end),...(end<bytes.length && {nextOffset:end})};
}

export function parseSearchResults(html) {
  const results=[];
  const unescape=s=>s.replaceAll('&amp;','&').replaceAll('&quot;','"').replaceAll('&#39;',"'").replaceAll('&lt;','<').replaceAll('&gt;','>');
  for(const match of html.matchAll(/<a\b([^>]{1,5000})>([\s\S]{1,1500}?)<\/a>/gi)) {
    if(!/class=["'][^"']*\bresult__a\b/.test(match[1]))continue;
    const href=/\bhref=["']([^"']+)["']/i.exec(match[1]);if(!href)continue;
    try {
      let url=new URL(unescape(href[1]),'https://duckduckgo.com');
      if(['duckduckgo.com','www.duckduckgo.com'].includes(url.hostname)&&url.searchParams.has('uddg'))url=new URL(url.searchParams.get('uddg'));
      if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.href.length>2000)continue;
      const title=unescape(match[2].replace(/<[^>]*>/g,'')).trim().slice(0,240);
      if(title)results.push({title,url:url.href});
      if(results.length===8)break;
    }catch{}
  }
  return results;
}
