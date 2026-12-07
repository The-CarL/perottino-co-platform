import {interactiveResource} from './browser.mjs';
import {isChiefExecutive} from './executive.mjs';
// Trusted runtime supplies actor, work IDs, lease and idempotency keys. Decisions
// describe business inputs only; no decision can call a generic broker command.
export const capabilityFields = {
  'directory.team':{employeeId:'?string',after:'?string'},
  'payment.request':{reason:'string',projectId:'?string'}, 'payment.list':{after:'?string'}, 'payment.get':{paymentId:'string'},
  'cost.report':{start:'?string',end:'?string'},
  'task.resume':{taskId:'string',clarification:'?string'},
  'messages.receipts':{peerId:'?string',conversationId:'?string',messageId:'?string',expectedText:'?string',beforeSeq:'?integer'},
  'files.list':{prefix:'?string',after:'?string'}, 'files.read':{path:'string',version:'?integer',offset:'?integer'},
  'files.write':{path:'string',text:'string',expectedVersion:'?integer'}, 'files.versions':{path:'string'},
  'soul.get':{}, 'settings.effective':{}, 'knowledge.list':{projectId:'?string'},
  'knowledge.save':{text:'string',projectId:'?string'}, 'knowledge.forget':{memoryId:'string'},
  'search':{query:'string'}, 'browser.list':{}, 'browser.start':{profileId:'?string',url:'?string'},
  'browser.navigate':{sessionId:'string',url:'string'},'browser.read':{sessionId:'string'},
  'browser.input':{sessionId:'string',kind:'inputKind',x:'?integer',y:'?integer',key:'?string',text:'?string'},
  'browser.download':{sessionId:'string',url:'string',path:'string'},'browser.screenshot':{sessionId:'string',path:'string'},
  'browser.stop':{sessionId:'string',saveProfile:'?boolean'},
  'mail.send':{to:'string',subject:'string',text:'string'},
  'mail.reply':{threadId:'string',messageId:'string',text:'string'}, 'mail.list':{}, 'mail.get':{threadId:'string'},
  'promotion.list':{after:'?string'}, 'governance.get':{employeeId:'?string'}, 'promotion.propose':{employeeId:'string',evidenceTaskIds:'array',
    firstHireCase:'string',projectId:'string',roles:'array',maxDirectReports:'integer'},
  'promotion.approve':{proposalId:'string'}, 'grant.revoke':{employeeId:'string'},
  'project.create':{name:'string'}, 'project.list':{goalId:'?string'}, 'project.get':{projectId:'string'},
  'project.history':{projectId:'string',after:'?string'}, 'project.attach':{projectId:'string',goalId:'string'},
  'project.review.status':{projectId:'string',taskId:'string',commitSha:'string'},
  'project.review':{projectId:'string',taskId:'string',commitSha:'string',decision:'codeReview',note:'string'},
  'project.merge.confirm':{projectId:'string',taskId:'string',commitSha:'string'},
  'project.handoff':{projectId:'string',prNumber:'integer',commitSha:'string',previousSha:'?string'},
};
const read = ['directory.team','payment.get','payment.list','files.list','files.read','files.versions','soul.get','settings.effective','knowledge.list','search',
  'governance.get','promotion.list','project.list','project.get','project.history','project.review.status'];
const browser = ['browser.list','browser.start','browser.navigate','browser.read','browser.input','browser.stop','browser.download','browser.screenshot'];
const write = ['payment.request','files.write','knowledge.save','knowledge.forget','promotion.propose','mail.list','mail.get','mail.send','mail.reply', ...browser];

export function capabilitiesFor(ctx) {
  if (ctx.kind === 'blocker') return ['files.list','files.read','task.resume'];
  if (ctx.kind === 'mail' && !ctx.trustedOwner || ctx.kind === 'message' && ctx.message.senderId !== 'owner' &&
      (!ctx.agent.managerId || ctx.message.senderId !== ctx.agent.managerId)) return [];
  const ops = [...read];
  if (ctx.canReadAwsCosts===true) ops.push('cost.report');
  if (ctx.kind === 'task' || ctx.kind === 'review') ops.push('messages.receipts','project.review','project.merge.confirm');
  if (!['review','close'].includes(ctx.kind)) ops.push(...write);
  if (ctx.kind === 'task') ops.push('project.create','project.handoff');
  if (['message','plan','mail','task'].includes(ctx.kind)) ops.push('project.attach','task.resume');
  if (isChiefExecutive(ctx.agent) && ['message','plan','mail','task'].includes(ctx.kind)) ops.push('promotion.approve','grant.revoke');
  return ops;
}

// Defend the journal's bounded footprint independently of any service's response.
function small(value,budget=10000) {
  let left=budget;
  function visit(v) {
    if (typeof v==='string') { const result=v.slice(0,Math.min(6000,left)); left-=result.length; return result; }
    if (v===null || typeof v!=='object') return v;
    const result=Array.isArray(v)?[]:{};
    for(const [key,child] of Object.entries(v).slice(0,28)) {
      if(left<120) break;
      if(child===undefined)continue;
      if(['contentBase64','dataUrl','token','capability','providerId','claimToken','traceContext','pk','sk'].includes(key)) continue;
      left-=key.length+16;
      result[key]=visit(child);
    }
    return result;
  }
  return visit(value);
}

export async function useCapability(op,input,{ctx,unit,execute,call,browse,signal}) {
  if (!Object.hasOwn(capabilityFields,op)) throw new Error('Unknown employee capability.');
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
  if (op === 'project.list') return small(await execute(op,{...input,goalId:input.goalId??ctx.goal?.id,limit:12}));
  if (op === 'project.create') return small(await call(op,{name:input.name,goalId:ctx.goal.id,taskId:unit.task.id}));
  if (op === 'project.handoff') return small(await call(op,{...input,taskId:unit.task.id}));
  if (['project.review','project.merge.confirm'].includes(op)) {
    if (ctx.kind === 'review') {
      if (input.taskId !== unit.task.id) return {error:'Use the producing task currently under review.'};
      return small(await call(op,input));
    }
    return small(await call(op,{...input,reviewTaskId:unit.task.id}));
  }
  if(op==='mail.get') {
    const result=await execute(op,input);
    return small({thread:result.thread,messages:result.messages?.map(({id,subject,text,from,createdAt})=>({id,subject,text,from,createdAt}))});
  }
  if(op==='files.read') {
    const { offset = 0, ...selector } = input;
    if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && !selector.version))
      return {error:'Continue with the file version and byte offset supplied in next.'};
    const {file} = await execute(op,selector);
    const metadata = small({path:file.path,version:file.version,sha256:file.sha256,size:file.size});
    if (typeof file.text !== 'string') {
      if (offset) return {error:'Byte offsets apply to text files.'};
      return {file:{...metadata, ...((file.encoding === 'base64' || file.contentBase64) && {encoding:'binary'})}};
    }
    const bytes = Buffer.from(file.text);
    if (offset > bytes.length || (bytes[offset] & 0xc0) === 0x80)
      return {error:'The byte offset must be on a character boundary within this file version.'};
    // Budget JSON-escaped content so even control characters fit the worker journal.
    let end = offset, serializedBytes = 0;
    for (const char of bytes.toString('utf8',offset)) {
      serializedBytes += Buffer.byteLength(JSON.stringify(char)) - 2;
      if (serializedBytes > 6000) break;
      end += Buffer.byteLength(char);
    }
    return {file:{...metadata,text:bytes.toString('utf8',offset,end)},
      ...(end < bytes.length && {next:{path:file.path,version:file.version,offset:end}})};
  }
  return small(await call(op,input));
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
