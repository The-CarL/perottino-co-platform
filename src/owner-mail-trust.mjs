import {randomUUID, createHash} from 'node:crypto';
import {eventRows} from './company-events.mjs';

// Owner-managed, installation-scoped policy, kept separate from runtime settings.
// Mail ingress already has conditional access to this partition. RFC reference
// keys are SHA-256 hex, so these literal keys cannot overlap message references.
const policyKey = {pk:'mail-references',sk:'owner-direct-v1'};
const policy = records => records.get(policyKey.pk,policyKey.sk);
const hash = (...items) => createHash('sha256').update(JSON.stringify(items)).digest('hex');
function fail(status,message) { throw Object.assign(new Error(message),{status}); }

export async function ownerMailSettings({records,actor,domain,op,input,address,now}) {
  if(actor!=='owner') fail(403,'Only the owner can manage trusted senders.');
  const row=await policy(records);
  const version=row?.version ?? 0;
  const entries=row?.entries ?? [];
  if(op==='mail.trust.get') return {version,senders:entries.map(({sender,since})=>({sender,since}))};
  if(!['mail.trust.add','mail.trust.revoke'].includes(op)) fail(404,'Unknown sender operation.');
  const sender=address(input.sender);
  if(sender.endsWith('@'+domain) || sender.includes('*') || /^owner-[a-z2-7]{52}@/i.test(sender))
    fail(400,'Use an exact external mailbox address.');
  if(typeof input.requestId!=='string' || !/^[a-zA-Z0-9._:-]{1,160}$/.test(input.requestId))
    fail(400,'Supply a unique requestId.');
  const signature=hash(op,sender,input.expectedVersion);
  if(row?.requestId===input.requestId) {
    if(row.signature!==signature) fail(409,'Request already used.');
    return {version};
  }
  if(input.expectedVersion!==version) fail(409,'Sender settings changed. Refresh and retry.');
  const add=op==='mail.trust.add';
  const others=entries.filter(e=>e.sender!==sender);
  if(add) {
    if(input.providerEnforcesMailbox!==true)
      fail(400,'Confirm the provider verifies individual sender identities.');
    if(others.length!==entries.length) fail(409,'Sender already enrolled.');
    if(entries.length>=20) fail(400,'At most 20 owner mailboxes can be enrolled.');
    others.push({sender,since:now(),grant:randomUUID()});
  } else if(others.length===entries.length) fail(404,'Sender is not enrolled.');
  const value={entries:others,requestId:input.requestId,signature};
  const changed=await records.transact([{...policyKey,value,expect:row?.version??null},
    ...eventRows('admin.mail.trust',{actor,status:add?'enrolled':'revoked'},randomUUID())]);
  if(!changed) fail(409,'Sender settings changed. Refresh and retry.');
  return {version:version+1};
}

// SES verifies the signature. Require a single, exact-domain signature so a
// passing verdict cannot be attributed to another signer. An owner attestation
// that the domain enforces individual senders is required separately.
export function directMailProof({mime,from,envelope,recipients,proof,auto,receivedAt,messageId,to,appointedAt,hiredAt}) {
  if(!from || envelope!==from || !to || auto || !messageId || recipients.length!==1 ||
     typeof recipients[0]!=='string' || recipients[0].toLowerCase()!==to || !Number.isFinite(receivedAt) ||
     !['spfVerdict','dkimVerdict','dmarcVerdict'].every(key=>proof[key]?.status==='PASS')) return;
  const lines=name=>mime.headers.filter(h=>h.key.toLowerCase()===name);
  if(mime.headers.some(h=>/^(?:resent-|x-forwarded-|list-|sender$|cc$|bcc$|reply-to$|x-original-to$)/i.test(h.key))) return;
  const signed=['from','to','subject','date','message-id'];
  if(![...signed,'dkim-signature'].every(name=>lines(name).length===1)) return;
  const tags=new Map();
  for(const pair of lines('dkim-signature')[0].value.split(';')) {
    if(!pair.trim()) continue;
    const split=pair.indexOf('=');
    if(split<1) return;
    const key=pair.slice(0,split).trim().toLowerCase();
    if(tags.has(key)) return;
    tags.set(key,pair.slice(split+1).trim());
  }
  const names=tags.get('h')?.toLowerCase().split(':').map(s=>s.trim()) ?? [];
  if(tags.get('d')?.toLowerCase()!==from.split('@')[1] || tags.has('l') ||
     !signed.every(name=>names.includes(name))) return;
  const sentAt=Date.parse(lines('date')[0].value);
  if(!Number.isFinite(sentAt) || receivedAt-sentAt>3600000 || sentAt-receivedAt>60000 ||
     sentAt<appointedAt || sentAt<hiredAt) return;
  return {from,to,sentAt,receivedAt,messageId};
}

// The grant and signed message ID are fenced with the first SES routing
// snapshot. A delivery retry may finish the same write but cannot change the
// recipient, upgrade a message, or run the same instruction a second time.
export async function directMailRoutes(records,routes,proof) {
  if(!proof || routes.length!==1 || routes[0].trustedOwner || routes[0].to!==proof.to) return;
  const row=await policy(records);
  const match=row?.entries.find(e=>e.sender===proof.from);
  if(!match || proof.receivedAt<match.since || proof.sentAt<match.since) return;
  const key='owner-seen#'+hash(proof.from,proof.messageId);
  if(await records.get(policyKey.pk,key)) return {routes:[],checks:[]};
  return {
    routes:[{...routes[0],directGrant:match.grant,trustedOwner:true}],
    checks:[{...policyKey,expect:row.version,checkOnly:true,value:null},
      {pk:policyKey.pk,sk:key,value:{received:true},expect:null}],
  };
}

export async function currentOwnerTrust(records,message) {
  if(!message?.directGrant || !message.trustedOwner) return message;
  const row=await policy(records);
  if(row?.entries.some(e=>e.grant===message.directGrant && e.sender===message.from)) return message;
  return {...message,trustedOwner:false};
}
