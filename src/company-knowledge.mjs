import {createHash} from 'node:crypto';
import {fileRequest} from './company-files.mjs';
import {eventRows} from './company-events.mjs';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const note=r=>({id:r.sk,employeeId:r.employeeId,...(r.projectId&&{projectId:r.projectId}),text:r.text,
  source:r.source,authorId:r.authorId,pinned:r.pinned,createdAt:r.createdAt,updatedAt:r.updatedAt,revision:r.version,status:r.status});
export function createKnowledge({records,employee,files,conversations,projects}) {
  async function execute(actor,op,input) {
    const employeeId=input.employeeId ?? actor;
    if(actor!=='owner' && employeeId!==actor) fail(403,'Private employee memory.');
    if(input.projectId) {
      if(!projects) fail(503,'Projects unavailable.');
      await projects.execute(actor,'project.get',{projectId:input.projectId});
    } else if(employeeId==='owner' || !await employee(employeeId)) fail(404,'Select an employee.');
    const pk=input.projectId?'knowledge-project#'+input.projectId:'knowledge-employee#'+employeeId;
    if(op==='knowledge.list') {
      const limit=input.limit ?? 50;
      if(!Number.isInteger(limit)||limit<1||limit>100||input.query!==undefined&&(typeof input.query!=='string'||input.query.length>240)) fail(400,'Invalid memory search.');
      const terms=(input.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const scope=digest([pk,terms]).slice(0,20)+'#';
      if(input.after!==undefined && (typeof input.after!=='string'||!input.after.startsWith(scope)||
          !/^[01]\d{18}[a-f0-9]{64}$/.test(input.after.slice(scope.length)))) fail(400,'Invalid memory cursor.');
      // The worker reads exactly this hot page on every turn. A write atomically
      // invalidates the page even if a reader is concurrently building it.
      const hot=limit===8 && !input.after && !terms.length;
      const cache=hot && await records.get('knowledge-head',pk);
      if(cache?.page) return cache.page;
      // IDs are hashes, so the first storage page has no relevance to the user's
      // order. Rank every active match and keep only the best limit + 1 rows.
      const matches=[];
      let after;
      do {
        const page=await records.list(pk,{limit:100,after});
        for(const r of page.items) {
          if(r.status!=='active') continue;
          const score=terms.filter(term=>r.text.toLowerCase().includes(term)).length;
          if(terms.length && !r.pinned && !score) continue;
          const rank=scope+(r.pinned?'0':'1')+String(999-score).padStart(3,'0')+
            String(1e14-Date.parse(r.updatedAt)).padStart(15,'0')+r.sk;
          if(!input.after || rank>input.after) matches.push({rank,memory:note(r)});
        }
        matches.sort((a,b)=>a.rank<b.rank?-1:a.rank>b.rank?1:0);
        if(matches.length>limit+1) matches.length=limit+1;
        after=page.next;
      } while(after);
      const result={memories:matches.slice(0,limit).map(r=>r.memory),
        ...(matches.length>limit && {next:matches[limit-1].rank})};
      if(hot && (cache || matches.length))
        await records.transact([{pk:'knowledge-head',sk:pk,expect:cache?.version ?? null,value:{page:result}}]);
      return result;
    }
    if(op==='knowledge.read') {
      if(typeof input.memoryId!=='string'||!/^[a-f0-9]{64}$/.test(input.memoryId)) fail(400,'Invalid memory ID.');
      const row=await records.get(pk,input.memoryId);
      if(!row || row.status!=='active') fail(404,'Active memory unavailable.');
      if(input.revision!==undefined && input.revision!==row.version) fail(409,'Memory revision has changed.');
      return {memory:note(row)};
    }
    if(!['knowledge.save','knowledge.correct','knowledge.forget'].includes(op)) fail(404,'Unknown memory operation.');
    const id=fileRequest(input.requestId), create=op==='knowledge.save', forget=op==='knowledge.forget';
    const memoryId=create?digest([pk,actor,id]):input.memoryId;
    if(typeof memoryId!=='string'||!/^[a-f0-9]{64}$/.test(memoryId)) fail(400,'Invalid memory ID.');
    const receipt='knowledge-request#'+actor;
    const signature=digest([pk,op,memoryId,input.text ?? null,input.source ?? null,input.pinned ?? null,input.expectedVersion ?? null]);
    async function replay() {
      const row=await records.get(receipt,id);
      if(!row)return;
      if(row.signature!==signature) fail(409,'Memory requestId already used.');
      return {memoryId,revision:row.revision};
    }
    const done=await replay();if(done)return done;
    const old=await records.get(pk,memoryId);
    if(!create && (!old || old.status!=='active')) fail(404,'Active memory unavailable.');
    if(!create && input.projectId && actor!=='owner' && old.authorId!==actor) fail(403,'Only author or owner can edit this decision.');
    if(input.expectedVersion!==undefined && input.expectedVersion!==(old?.version ?? 0)) fail(409,'Memory revision has changed.');
    if(!forget && (typeof input.text!=='string'||!input.text.trim()||input.text.length>4000)) fail(400,'Invalid memory.');
    if(input.pinned!==undefined && typeof input.pinned!=='boolean')fail(400,'Invalid pin setting.');
    let source=old?.source ?? {type:'direct',authorId:actor};
    if(!forget && input.source) {
      const s=input.source;
      if(typeof s.path==='string' && Number.isSafeInteger(s.version)) {
        await files.execute(actor,'files.read',{path:s.path,version:s.version});
        source={path:s.path,version:s.version};
      } else if(typeof s.conversationId==='string'&&typeof s.messageId==='string'&&!input.projectId) {
        // Every source reader must already be a participant, including administrative writes.
        await conversations.execute(employeeId,'messages.get',{conversationId:s.conversationId,messageId:s.messageId});
        source={conversationId:s.conversationId,messageId:s.messageId};
      } else fail(400,'Invalid memory source.');
    }
    const now=new Date().toISOString(), revision=(old?.version ?? 0)+1;
    const next={employeeId:old?.employeeId ?? employeeId,...(input.projectId&&{projectId:input.projectId}),
      authorId:old?.authorId ?? actor,updatedBy:actor,createdAt:old?.createdAt ?? now,updatedAt:now,
      pinned:forget?false:input.pinned ?? old?.pinned ?? false,source:forget?null:source,text:forget?'':input.text.trim(),status:forget?'forgotten':'active'};
    const changes=[{pk,sk:memoryId,expect:old?.version ?? null,value:next},
      {pk:receipt,sk:id,expect:null,value:{signature,revision}},...eventRows('knowledge.'+(forget?'forgotten':create?'saved':'corrected'),{actor,employeeId,projectId:input.projectId},id)];
    for(let i=0;i<6;i++) {
      const cache=await records.get('knowledge-head',pk);
      if(await records.transact([...changes,{pk:'knowledge-head',sk:pk,expect:cache?.version ?? null,value:{}}])) return {memoryId,revision};
      const result=await replay();
      if(result) return result;
    }
    fail(409,'Retry after refreshing the memory.');
  }
  return {execute};
}
