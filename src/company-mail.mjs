import { previewTime } from './inbox-observation.mjs';
import { directionsFirst } from './resident-inbox.mjs';
import { deliveryBudget } from './foundation-records.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { eventRows } from './company-events.mjs';
import { inCompanyRun } from './company-run.mjs';
import { isChiefExecutive } from './executive.mjs';
import { commitClaim } from './inbox-health.mjs';
import { currentOwnerTrust, directMailRoutes, ownerMailSettings } from './owner-mail-trust.mjs';

export const mailHash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const failMail = (status, message) => Object.assign(new Error(message), { status });
export const mailValue = row => { const { pk, sk, version, ...data } = row; return data; };
export const writeMail = (pk, sk, value, expect = null) => ({ pk, sk, value, expect });
export function mailActivity(kind,message,actor,employeeId,status,reasonCode) {
  return eventRows(kind,{actor,employeeId,threadId:message.threadId,messageId:message.id,replyTo:message.replyTo,status,reasonCode},
    [message.id,message.attempts??0,status].join('/'));
}
const keyPattern = /^[a-f0-9]{64}$/;
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const padded = n => String(n).padStart(13,'0');
const receipt = (threadId, messageId, status) => ({ threadId, messageId, status });
function requireText(value, max, header = false, allowEmpty = false) {
  if (allowEmpty && value === undefined) return '';
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max || !value.isWellFormed() ||
      (header ? /[\x00-\x1f\x7f]/ : /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/).test(value)) throw failMail(400,'Invalid mail text.');
  return value.trim();
}
export function mailAddress(value) {
  if (typeof value !== 'string' || value.length > 254 || value !== value.trim()) throw failMail(400,'Invalid mail address.');
  const [local,domain,...rest] = value.toLowerCase().split('@');
  if (rest.length || !domainPattern.test(domain) || local.length>64 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local))
    throw failMail(400,'Invalid mail address.');
  return local+'@'+domain;
}
export function mailRoute(address,domain,people) {
  if (typeof address !== 'string' || !address.toLowerCase().endsWith('@'+domain)) return null;
  const at=address.toLowerCase().split('@');
  if(at.length!==2) return null;
  const members=people.filter(p=>p.desiredState!=='fired');
  if(at[0]==='ceo') {
    const executives=members.filter(isChiefExecutive);
    return executives.length===1 ? executives[0] : null;
  }
  const named=members.find(p=>p.handle===at[0]);
  if(named) return named;
  const roles=members.filter(p=>p.role.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')===at[0]);
  return roles.length===1 ? roles[0] : null;
}
export function rfcId(value) {
  return typeof value==='string' && value.length<=255 && /^<[!-~]+@[a-z0-9.-]+>$/i.test(value) &&
    !/[<>()\s]/.test(value.slice(1,-1)) ? value : null;
}
const publicThread = t => ({ id:t.id, subject:t.subject, members:t.members, contact:t.contact, createdAt:t.createdAt, updatedAt:t.updatedAt });
function attachmentFields(message) {
  return message.attachments?.length ? {attachments:message.attachments} : {};
}
function attachmentFingerprint(refs) {
  if (refs === undefined) return [];
  if (!Array.isArray(refs) || refs.some(ref => !ref || typeof ref !== 'object' || Array.isArray(ref)))
    throw failMail(400,'Supply an array of attachment references.');
  // Omitted attachments preserve the request hash of every pre-attachment message.
  return refs.length ? [refs.map(ref => Object.keys(ref).sort().map(key => [key,ref[key]]))] : [];
}
function publicMessage(m) {
  const {id,subject,from,to,text,createdAt,direction,status,inReplyTo,trustedOwner}=m;
  return {id,subject,from,to,text,createdAt,direction,status,inReplyTo,trustedOwner:Boolean(trustedOwner),
    ...attachmentFields(m),...(m.deliveryError && {deliveryError:m.deliveryError}),
    ...(m.processingStatus && {processingStatus:m.processingStatus})};
}
function options(input) {
  const {limit=35,after}=input;
  if(!Number.isInteger(limit)||limit<1||limit>100||after!==undefined && (typeof after!=='string'||after.length>100||!/^\d{13}#[a-f0-9]{64}$/.test(after)))
    throw failMail(400,'Invalid mail cursor.');
  return {limit,...(after && {after})};
}
function requestKey(id) {
  if(typeof id!=='string'||!/^[-a-zA-Z0-9._:]{1,160}$/.test(id)) throw failMail(400,'Supply a unique mail request ID.');
  return id;
}
export async function mailRetry(fn) {
  for(let i=0;i<12;i++) {
    const result=await fn();
    if(result!==undefined) return result;
  }
  throw failMail(503,'Mail changed concurrently. Retry the same request.');
}

// This non-hash routing key fences a delivery that read the roster before
// retirement. Ingress already has conditional access to mail-references.
const retiredKey = employeeId => 'retired#'+employeeId;

// Keep only the transport evidence. The lease token and message contents
// remain private to their existing records.
function mailOutcome(delivery,finishedAt) {
  return {attempts:delivery.attempts, ...(delivery.claimedAt && {claimedAt:delivery.claimedAt}),finishedAt};
}

// Called only by lifecycle recovery for a confirmed, permanently fired ID.
// Keep this bounded so a large mailbox cannot block a whole retirement sweep.
export async function retireMailDeliveries(records,employeeId) {
  const key=retiredKey(employeeId);
  if(!await records.get('mail-references',key) &&
      !await records.transact([writeMail('mail-references',key,{retired:true})]) &&
      !await records.get('mail-references',key)) return false;
  const pk='mail-inbox#'+employeeId;
  const {items,next}=await records.list(pk,{limit:16});
  if(!items.length) return !next;
  const changes=await Promise.all(items.map(async delivery=>{
    const msg=await records.get('mail-messages',delivery.messageId);
    if(!msg || msg.recipient!==employeeId) throw failMail(409,'Inconsistent mail delivery.');
    return [writeMail(pk,delivery.sk,null,delivery.version),
      writeMail(msg.pk,msg.sk,{...mailValue(msg),processingStatus:'cancelled',
        outcome:mailOutcome(delivery,new Date().toISOString())},msg.version),
      ...mailActivity('mail.processing',msg,'factory',employeeId,'cancelled','recipient_retired')];
  }));
  return await records.transact(changes.flat()) && !next;
}

export function createCompanyMail({records,store,getRun,domain='company.invalid',externalEnabled=false,transport,attachments,now=Date.now}) {
  if(!domainPattern.test(domain)) throw new TypeError('Invalid company mail domain.');
  const outbound=transport?.localCapture ? 'capture' : externalEnabled ? 'ses' : 'disabled';
  const people=()=>store.listEmployees ? store.listEmployees() : store.directory();
  const folder=id=>'mail-folder#'+id;
  async function threadFor(actor,id) {
    if(!keyPattern.test(id??'')) throw failMail(404,'Mail thread not found.');
    const row=await records.get('mail-threads',id);
    if(!row || actor!=='owner' && !row.members.includes(actor)) throw failMail(404,'Mail thread not found.');
    return row;
  }
  async function matchedThread(contact,employeeId,references) {
    for(const ref of [...references].reverse()) {
      let link=await records.get('mail-references',mailHash(employeeId,contact,ref));
      if(!link && /@(?:[a-z0-9-]+\.)*amazonses\.com>$/i.test(ref))
        link=await records.get('mail-provider',ref.slice(1,ref.indexOf('@')));
      if(!link) continue;
      const thread=await records.get('mail-threads',link.threadId);
      if(thread?.contact===contact && thread.members.includes(employeeId)) return {threadId:thread.id,anchor:link.messageId};
    }
    return {};
  }
  async function append(args, completion) {
    const {id,requestHash,sender,recipient,to,from,subject,text,direction,contact,members}=args;
    let pinned=args.attachments;
    return mailRetry(async()=>{
      const old=await records.get('mail-messages',id);
      if(old) {
        if(old.requestHash!==requestHash) throw failMail(409,'Mail request ID belongs to another message.');
        if(completion?.agenda) throw failMail(409,'Mail reply has already been recorded.');
        return receipt(old.threadId,old.id,old.status);
      }
      if (args.resolveAttachments && !pinned) pinned=await args.resolveAttachments();
      const when=now(),at=new Date(when).toISOString();
      const threadId=args.threadId??mailHash('thread',id);
      const current=await records.get('mail-threads',threadId);
      if(args.threadId && !current) throw failMail(404,'Mail thread not found.');
      const seq=(current?.seq??0)+1;
      const sk=padded(seq)+'#'+id;
      // Sequence is monotonic even if several messages arrive in the same millisecond.
      const updated=Math.max(when,(current?.updatedMs??0)+1);
      const index=padded(9999999999999-updated)+'#'+threadId;
      const run=!current && getRun ? await getRun() : undefined;
      if (!current && getRun && !run) throw failMail(409,'A company run is required to start an email thread.');
      const runId=current ? current.runId : run?.id ?? args.runId;
      const thread={id:threadId,members,contact,...(runId && {runId}),subject:current?.subject??subject,seq,index,updatedMs:updated,
        createdAt:current?.createdAt??at,updatedAt:new Date(updated).toISOString()};
      const status=direction==='outbound'?'queued':direction==='inbound'?'received':'delivered';
      const msg={id,threadId,requestHash,seq,from,to,sender:sender??null,recipient:recipient??null,subject,text,direction,status,createdAt:at,
        ...((args.replyTo ?? args.anchor) && {replyTo:args.replyTo ?? args.anchor}),...(pinned?.length && {attachments:pinned}),inReplyTo:args.inReplyTo??null,references:args.references??[],rfcMessageId:args.rfcMessageId??null,
        trustedOwner:Boolean(args.trustedOwner),...(args.directGrant && {directGrant:args.directGrant}),
        ownerReplyRoute:Boolean(args.ownerReplyRoute),canReply:args.canReply!==false};
      const changes=[writeMail('mail-messages',id,msg),writeMail('mail-threads',threadId,thread,current?.version??null),
        writeMail('mail-thread#'+threadId,sk,{id}),
        ...mailActivity(direction==='outbound'?'mail.queued':'mail.received',msg,args.actor,recipient??sender,status)];
      for(const member of [...members,'owner']) {
        if(current) {
          const prior=await records.get(folder(member),current.index);
          if(!prior) return;
          changes.push(writeMail(folder(member),prior.sk,null,prior.version));
        }
        changes.push(writeMail(folder(member),index,{threadId}));
      }
      if(direction==='outbound') changes.push(writeMail('mail-outbox',padded(when)+'#'+id,{id,attempts:0,at:when}));
      if(recipient && args.notify!==false) {
        const deliveryId=padded(when)+'#'+id;
        changes.push(writeMail('mail-references',retiredKey(recipient),null),
          writeMail('mail-inbox#'+recipient,deliveryId,{id:deliveryId,messageId:id,attempts:0,notice:notice(msg)}));
      }
      if(direction==='inbound' && msg.rfcMessageId && args.allowThreading!==false) {
        const rk=mailHash(recipient,contact,msg.rfcMessageId);
        const link=await records.get('mail-references',rk);
        if(!link) changes.push(writeMail('mail-references',rk,{threadId,messageId:id}));
      }
      if(completion) changes.push(...completion.changes);
      if(completion?.expiresAt<=now()) throw failMail(409,'Mail delivery lease expired.');
      if(await records.transact(changes)) return receipt(threadId,id,status);
      if(recipient && args.notify!==false && await records.get('mail-references',retiredKey(recipient)))
        throw failMail(direction==='inbound'?410:404,'Recipient is unavailable.');
    });
  }
  async function receive(input) {
    const employee=await store.employee(input.employeeId);
    const from=mailAddress(input.from),to=mailAddress(input.to);
    if(!employee || employee.desiredState==='fired') throw failMail(410,'Recipient is unavailable.');
    const roster=await people();
    if(mailRoute(to,domain,roster)?.id!==employee.id) {
      const frozen=await records.get('mail-routing',input.providerId);
      if(!frozen?.routes.some(r=>r.employeeId===employee.id && r.to===to))
        throw failMail(410,'Recipient is unavailable.');
    }
    const refs=input.allowThreading===false ? [] : (input.references??[]).filter(rfcId).slice(-10);
    const linked=await matchedThread(from,employee.id,refs);
    const id=mailHash('received',employee.id,input.providerId);
    const text=requireText(input.text,16000),subject=requireText(input.subject||'(no subject)',250,true);
    // Ingress already has the routing directory and can attribute the message
    // without granting the mail Lambda access to the factory control partition.
    const chief=roster.find(person=>person.desiredState!=='fired' && isChiefExecutive(person));
    return append({id,runId:chief?.id,actor:input.trustedOwner===true?'owner':'external',requestHash:mailHash(input.providerId,employee.id,from,subject,text),...attachmentFields(input),...linked,from,to,subject,text,members:[employee.id],
      recipient:employee.id,direction:'inbound',contact:from,rfcMessageId:rfcId(input.rfcMessageId),inReplyTo:refs.at(-1),references:refs,
      directGrant:input.directGrant,trustedOwner:input.trustedOwner===true,allowThreading:input.allowThreading!==false,canReply:input.canReply!==false,notify:input.notify!==false});
  }
  async function send(actor,op,input,completion) {
    const employeeId=actor==='owner'?input.employeeId:actor;
    if(actor!=='owner' && input.employeeId!==undefined && input.employeeId!==actor) throw failMail(403,'Sender impersonation is forbidden.');
    const user=await store.employee(employeeId);
    if(!user||user.desiredState!=='active') throw failMail(403,'Active employee required for sending mail.');
    const id=mailHash('sent',actor,employeeId,requestKey(input.requestId));
    const fingerprint=attachmentFingerprint(input.attachments);
    const text=requireText(input.text,16000,false,fingerprint.length>0),reply=op==='mail.reply';
    let target,subject,thread,from=user.handle+'@'+domain,refs=[],anchor;
    if(reply) {
      thread=await threadFor(employeeId,input.threadId);
      if(!keyPattern.test(input.messageId??'')) throw failMail(404,'Mail message not found.');
      anchor=await records.get('mail-messages',input.messageId);
      if(!anchor||anchor.threadId!==thread.id) throw failMail(404,'Mail message not found.');
      if(anchor.direction==='inbound'&&!anchor.canReply) throw failMail(403,'This automated message does not accept replies.');
      if(input.to!==undefined || input.from!==undefined) throw failMail(400,'Replies use the original correspondents.');
      target=thread.contact ?? (anchor.sender===employeeId?anchor.to:anchor.from);
      if(anchor.recipient===employeeId && mailRoute(anchor.to,domain,await people())?.id===employeeId) from=anchor.to;
      subject=/^re:/i.test(thread.subject)?thread.subject:'Re: '+thread.subject;
      const wire=anchor.rfcMessageId || (anchor.providerId ? '<'+anchor.providerId+'@email.amazonses.com>' : null);
      refs=[...new Set([...anchor.references,...(wire?[wire]:[])])].slice(-10);
    } else {
      if(input.from!==undefined) throw failMail(400,'From is derived from the employee directory.');
      target=mailAddress(input.to);subject=requireText(input.subject,250,true);
    }
    // Internal correspondence remains internal after a company domain change.
    const internal=(reply && !thread.contact) || target.endsWith('@'+domain);
    let peer;
    if(internal) {
      const roster=await people();
      peer=mailRoute(target,domain,roster);
      if(thread) {
        // The original peer owns this thread even if an alias has since
        // become ambiguous or moved to a different employee.
        const peerId=thread.members.find(id=>id!==employeeId);
        if(!peerId || thread.contact) throw failMail(404,'Company recipient is unavailable.');
        if(peer?.id!==peerId) {
          peer=roster.find(p=>p.id===peerId && p.desiredState!=='fired');
          if(peer) target=peer.handle+'@'+domain;
        }
      }
      if(!peer || peer.id===employeeId) throw failMail(404,'Company recipient is unavailable.');
    }
    if(!internal && outbound==='disabled') throw failMail(503,'External mail is disabled.');
    const resolveAttachments=fingerprint.length ? async () => {
      if (!attachments) throw failMail(503,'Mail attachment storage is unavailable.');
      return attachments.resolve(actor,input.attachments);
    } : undefined;
    const result=await append({id,actor,resolveAttachments,requestHash:mailHash(op,input.to??null,input.threadId??null,input.messageId??null,subject,text,...fingerprint),
      threadId:thread?.id,replyTo:anchor?.id,from,to:target,subject,text,members:peer?[employeeId,peer.id].sort():[employeeId],
      sender:employeeId,recipient:peer?.id,direction:peer?'internal':'outbound',contact:peer?null:target,references:refs,inReplyTo:refs.at(-1),
      notify:!completion || completion.agenda,ownerReplyRoute:!peer && isChiefExecutive(user) && !anchor?.directGrant && (anchor?.trustedOwner || anchor?.ownerReplyRoute),rfcMessageId:peer?'<'+id+'@'+domain+'>':null},completion);
    if(!peer && transport?.localCapture) {
      const {dispatchCompanyMail}=await import('./company-mail-outbox.mjs');
      await dispatchCompanyMail({records,store,domain,transport,attachments,now});
    }
    return result;
  }
  function activeLease(row,token) {
    if(!row || typeof token!=='string' || token!==row.token || row.until<=now()) throw failMail(409,'Mail delivery lease is no longer current.');
  }
  function notice(msg) {
    return {channel:'mail',threadId:msg.threadId,messageId:msg.id,at:msg.createdAt,
      urgent:msg.trustedOwner===true,...(msg.direction==='internal' && {senderId:msg.sender})};
  }
  async function peek(actor,limit,managerId) {
    const page=await records.list('mail-inbox#'+actor,{limit:100,budget:deliveryBudget()});
    const pending=page.items.filter(delivery=>!(delivery.until>now()));
    const messages=await Promise.all(directionsFirst(pending,managerId).slice(0,limit+1).map(async delivery=>{
      const item=delivery.notice ?? notice(await deliveryMessage(actor,delivery));
      return managerId && item.senderId===managerId ? {...item,urgent:true} : item;
    }));
    return {messages,more:Boolean(page.next) || pending.length>limit};
  }
  async function deliveryMessage(actor,delivery) {
    const msg=await records.get('mail-messages',delivery.messageId);
    if(!msg||msg.recipient!==actor) throw failMail(409,'Inconsistent mail delivery.');
    return currentOwnerTrust(records,msg);
  }
  async function work(actor,op,input,{checkpoint,durable=false,source,reserve,release=[]}={}) {
    if(actor==='owner') throw failMail(403,'Employee mail delivery requires a worker.');
    const pk='mail-inbox#'+actor;
    if(op==='mail.claim') {
      const lease=input.leaseMs??150000;
      if(!Number.isInteger(lease)||lease<1000||lease>300000) throw failMail(400,'Invalid mail lease.');
      const budget=deliveryBudget();
      return mailRetry(async()=>{
        if(!source && !budget.available()) return {delivery:null};
        const priority=durable && input.prioritizeDirection;
        const items=source ? [] : (await records.list(pk,{limit:priority?100:1,budget})).items;
        const d=source ? await records.get(pk,source.deliveryId)
          : (priority ? directionsFirst(items,input.managerId) : items)[0];
        if(!d || d.until>now()) return {delivery:null};
        const msg=await deliveryMessage(actor,d);
        if(!durable && !d.durable && d.attempts>=3) {
          if(await records.transact([writeMail(pk,d.sk,null,d.version),writeMail('mail-failed#'+actor,d.sk,
            {messageId:msg.id,...mailOutcome(d,new Date(now()).toISOString())})])) return {delivery:null};
          return;
        }
        const token=randomUUID(),expires=now()+lease;
        if(await commitClaim(records,[writeMail(pk,d.sk,{...mailValue(d),until:expires,token,attempts:d.attempts+1,
            claimedAt:new Date(now()).toISOString(),...(durable && {durable:true})},d.version),
            ...(reserve ? [reserve(token,expires,
              msg.trustedOwner || (input.managerId && msg.direction==='internal' && msg.sender===input.managerId)
                ? {channel:'mail',messageId:msg.id,threadId:msg.threadId,at:msg.createdAt} : null,source ? undefined : d!==items[0])] : [])]))
          return {delivery:{id:d.sk,token,threadId:msg.threadId,messageId:msg.id,createdAt:msg.createdAt,from:msg.from,to:msg.to,subject:msg.subject,text:msg.text,...attachmentFields(msg),
            senderId:msg.sender,external:msg.direction==='inbound',trustedOwner:msg.trustedOwner,canReply:msg.canReply && (msg.direction!=='inbound'||outbound!=='disabled')}};
      });
    }
    const d=await records.get(pk,input.deliveryId);
    if(!d) {
      const prior=await records.get('mail-finished#'+actor,input.deliveryId);
      if(!checkpoint && prior?.token===input.token) return {ok:true};
      throw failMail(409,'Mail delivery lease is no longer current.');
    }
    activeLease(d,input.token);
    if(op==='mail.release') {
      const ok=await records.transact([writeMail(pk,d.sk,{id:d.id,messageId:d.messageId,attempts:d.attempts,
        ...(d.claimedAt && {claimedAt:d.claimedAt}),...(d.notice && {notice:d.notice}),...(d.durable && {durable:true})},d.version),...release]);
      if(!ok) throw failMail(409,'Mail delivery lease changed.');
      return {ok:true};
    }
    const msg=checkpoint || input.replyText!==undefined ? await deliveryMessage(actor,d) : undefined;
    const outcome=mailOutcome(d,new Date(now()).toISOString());
    if (checkpoint && input.deferral) {
      // Receiving a message and processing it are distinct outcomes.
      const changes = [
        writeMail(pk,d.sk,null,d.version),
        writeMail('mail-failed#'+actor,d.sk,{messageId:msg.id,...input.deferral,...outcome}),
        writeMail(msg.pk,msg.sk,{...mailValue(msg),processingStatus:'deferred'},msg.version),
        ...checkpoint({threadId:msg.threadId,messageId:msg.id}),
      ];
      if (!await records.transact(changes)) throw failMail(409,'Mail delivery lease changed.');
      return {ok:true};
    }
    const done=[writeMail(pk,d.sk,null,d.version),writeMail('mail-finished#'+actor,d.sk,{token:d.token,...outcome,
      ...(checkpoint && input.turnId && {turnId:input.turnId}),
      ...(checkpoint && input.turnInputAt && {turnInputAt:input.turnInputAt})}),
      ...(checkpoint ? checkpoint({threadId:msg.threadId,messageId:msg.id}) : [])];
    if(input.replyText!==undefined) {
      const result=await send(actor,'mail.reply',{threadId:msg.threadId,messageId:msg.id,text:input.replyText,requestId:'inbox-'+msg.id},{changes:done,expiresAt:d.until,agenda:Boolean(checkpoint)});
      return {ok:true,...result};
    }
    if(!await records.transact(done)) throw failMail(409,'Mail delivery lease changed.');
    return {ok:true};
  }
  async function canUseSource(actor,source) {
    try {
      const thread=await threadFor(actor,source.threadId);
      const m=await currentOwnerTrust(records,await records.get('mail-messages',source.messageId));
      return Boolean(m && m.threadId===thread.id && m.direction==='inbound' && m.trustedOwner && (actor==='owner' || m.recipient===actor));
    } catch(error) { if(error.status===404) return false;throw error; }
  }
  async function routesForReceipt(id,routes,proof) {
    if(!/^[a-zA-Z0-9-]{1,200}$/.test(id)) throw failMail(400,'Invalid SES receipt ID.');
    return mailRetry(async()=>{
      const row=await records.get('mail-routing',id);
      if(row) return row.routes;
      const direct=await directMailRoutes(records,routes,proof);
      const frozen=direct?.routes ?? routes;
      if(await records.transact([writeMail('mail-routing',id,{routes:frozen}),...(direct?.checks ?? [])])) return frozen;
    });
  }
  async function ownerRead(kind,ids) {
    if(!await records.transact(eventRows(kind,{actor:'owner',...ids},randomUUID())))
      throw failMail(503,'Could not record administrative mail access.');
  }
  async function ownerDelivery(msg) {
    if (!msg.recipient) return;
    const recipientId=msg.recipient;
    const key=padded(Date.parse(msg.createdAt))+'#'+msg.id;
    const pending=await records.get('mail-inbox#'+recipientId,key);
    const done=!pending && await records.get('mail-finished#'+recipientId,key);
    const row=pending || done || msg.outcome || await records.get('mail-failed#'+recipientId,key);
    // Suppressed mail and some older records have no worker delivery.
    if (!row) return;
    const status=pending ? (pending.until>now() ? 'working' : 'queued') : done ? 'done' : msg.processingStatus || 'failed';
    return [{recipientId,status,queuedAt:msg.createdAt,...await previewTime(records,recipientId,msg.id),...(Number.isInteger(row.attempts) && {attempts:row.attempts}),
      ...(row.claimedAt && {claimedAt:row.claimedAt}),...(row.turnId && {turnId:row.turnId}),...(row.turnInputAt && {turnInputAt:row.turnInputAt}),
      ...(row.finishedAt && {finishedAt:row.finishedAt})}];
  }
  async function inspectMessage(event,run,lookup,admin=false) {
    const thread=await lookup(event.threadId,()=>threadFor('owner',event.threadId));
    if (!inCompanyRun(run,thread.createdAt,thread.runId)) return null;
    const msg=await records.get('mail-messages',event.messageId);
    if (!msg || msg.threadId!==thread.id) throw failMail(404,'Mail message not found.');
    if (!inCompanyRun(run,msg.createdAt)) return null;
    const deliveries=admin && await ownerDelivery(msg);
    return {channel:'email',id:msg.id,at:event.at ?? msg.createdAt,text:msg.text,...attachmentFields(msg),senderId:msg.sender,members:thread.members,
      ...(deliveries && {deliveries}),
      threadId:thread.id,subject:msg.subject,from:msg.from,to:msg.to,direction:msg.direction,status:msg.status,
      ...(msg.processingStatus && {processingStatus:msg.processingStatus})};
  }
  return {receive,routesForReceipt,canUseSource,inspectMessage,peek,
    async renewal(actor,source,token,expiresAt) {
      const row=await records.get('mail-inbox#'+actor,source.deliveryId);
      activeLease(row,token);
      return writeMail(row.pk,row.sk,{...mailValue(row),until:expiresAt},row.version);
    },
    claimForPulse:(actor,input,source,reserve)=>work(actor,'mail.claim',input,{durable:true,source,reserve}),
    releaseForPulse:(actor,input,release)=>work(actor,'mail.release',input,{release}),
    async checkLease(actor,source,token) {
      const delivery=await records.get('mail-inbox#'+actor,source.deliveryId);
      activeLease(delivery,token);
      const msg=await deliveryMessage(actor,delivery);
      return {threadId:msg.threadId,messageId:msg.id,restricted:msg.direction==='inbound' && !msg.trustedOwner,
        expiresAt:delivery.until,check:{pk:delivery.pk,sk:delivery.sk,expect:delivery.version,checkOnly:true,value:null}};
    },
    finishWithAgenda:(actor,input,changes)=>work(actor,'mail.finish',input,{checkpoint:changes}),
    async execute(actor,op,input={}) {
    if(op.startsWith('mail.trust.')) return ownerMailSettings({records,actor,domain,op,input,address:mailAddress,now});
    if(op==='mail.list') {
      const employeeId=actor==='owner'?(input.employeeId??'owner'):actor;
      if(actor!=='owner'&&input.employeeId!==undefined&&input.employeeId!==actor) throw failMail(403,'Private employee mailbox.');
      const opts=options(input);
      if(input.internalOnly!==undefined && typeof input.internalOnly!=='boolean') throw failMail(400,'Invalid internal mail filter.');
      if(actor==='owner') {
        if(typeof employeeId!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(employeeId)) throw failMail(400,'Invalid employee mailbox.');
        await ownerRead('admin.mail.folders.read',employeeId==='owner'?{}:{employeeId});
      }
      const page=await records.list(folder(employeeId),opts);
      if(actor==='owner' && employeeId!=='owner' && !input.after && !page.items.length && !await store.employee(employeeId))
        throw failMail(404,'Employee mailbox not found.');
      const threads=await Promise.all(page.items.map(i=>threadFor(actor,i.threadId)));
      const run=getRun && await getRun();
      return {domain,outbound,threads:threads.filter(t=>(!getRun||inCompanyRun(run,t.createdAt,t.runId)) && (!input.internalOnly||!t.contact)).map(publicThread),
        ...(page.next&&{next:page.next})};
    }
    if(op==='mail.get') {
      const thread=await threadFor(actor,input.threadId);
      const opts=options(input);
      if(input.throughMessageId!==undefined) {
        if(input.after!==undefined||!keyPattern.test(input.throughMessageId)) throw failMail(400,'Invalid mail history anchor.');
        const anchor=await records.get('mail-messages',input.throughMessageId);
        if(!anchor||anchor.threadId!==thread.id) throw failMail(404,'Mail history anchor not found.');
        if(anchor.seq>opts.limit) opts.after=padded(anchor.seq-opts.limit)+'#'+'f'.repeat(64);
        opts.limit=Math.min(opts.limit,anchor.seq);
      }
      if(actor==='owner') await ownerRead('admin.mail.thread.read',{threadId:thread.id});
      const page=await records.list('mail-thread#'+thread.id,opts);
      const messages=await Promise.all(page.items.map(async i=>currentOwnerTrust(records,await records.get('mail-messages',i.id))));
      return {domain,outbound,thread:publicThread(thread),messages:messages.map(publicMessage),...(page.next&&!input.throughMessageId&&{next:page.next})};
    }
    if(['mail.send','mail.reply'].includes(op)) return send(actor,op,input);
    if(['mail.claim','mail.finish','mail.release'].includes(op)) return work(actor,op,input);
    throw failMail(404,'Unknown mail operation.');
  }};
}
