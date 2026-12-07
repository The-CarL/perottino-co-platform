import { operationEvent, operationFailure } from './telemetry.mjs';
import { timingSafeEqual } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { isChiefExecutive } from './executive.mjs';
import PostalMime, { addressParser } from 'postal-mime';
import { createCloudStore } from './cloud-store.mjs';
import { makeDynamoRecords } from './foundation-records.mjs';
import { createCompanyMail, mailAddress, mailRoute, rfcId } from './company-mail.mjs';

const maxBytes = 150 * 1024;
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const clean = (v,n) => typeof v==='string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,' ').trim().slice(0,n) : '';
const header = (mime,name) => mime.headers.filter(h=>h.key.toLowerCase()===name);
function address(v) { try {return mailAddress(v);}catch{return null;} }
function secretEqual(a,b) {
  const x=Buffer.from(a),y=Buffer.from(b);
  return x.length===y.length && timingSafeEqual(x,y);
}

export function createEmailIngress({store,mail,mailForChief,domain,topicArn,readOwnerIdentity}) {
  if(!domainPattern.test(domain??'')||!topicArn||(!mail && !mailForChief)) throw new Error('Incomplete email configuration.');
  return async event=>{
    if(!Array.isArray(event?.Records)||!event.Records.length) throw new Error('Expected an SNS delivery.');
    let delivered=0,ignored=0;
    const reasons=new Map();
    function ignore(reason) { ignored++;reasons.set(reason,(reasons.get(reason)??0)+1); }
    for(const record of event.Records) {
      if(record.EventSource!=='aws:sns'||record.Sns?.TopicArn!==topicArn) throw new Error('Unexpected mail event source.');
      if(record.Sns.Subject==='Amazon SES Setup Notification'){ignore('setup_notice');continue;}
      const item=JSON.parse(record.Sns.Message),proof=item.receipt;
      if(item.notificationType!=='Received'||!Array.isArray(proof?.recipients)||!/^[-a-zA-Z0-9]{1,200}$/.test(item.mail?.messageId??''))
        throw new Error('Malformed receipt.');
      if(proof.virusVerdict?.status!=='PASS'||proof.spamVerdict?.status!=='PASS'){ignore('mail_filtered');continue;}
      if(typeof item.content!=='string'||!item.content.length||item.content.length>Math.ceil(maxBytes/3)*4) throw new Error('Invalid mail content size.');
      const raw=Buffer.from(item.content,'base64');
      if(raw.length>maxBytes||raw.toString('base64')!==item.content) throw new Error('Invalid mail encoding.');
      const directory=await store.listEmployees();
      const chief=directory.find(person=>isChiefExecutive(person) && person.desiredState!=='fired');
      if (!chief) {ignore('company_inactive');continue;}
      // SES timestamps its receipt before SNS delivery or redelivery. MIME Date,
      // SNS publish time and the Lambda clock can all refer to a different run.
      const receivedAt=Date.parse(item.mail.timestamp ?? proof.timestamp);
      const appointment=Date.parse(chief.createdAt);
      if ((Number.isFinite(appointment) && !(receivedAt>=appointment)) ||
          (chief.id!=='ceo' && !Number.isFinite(appointment))) {ignore('stale_receipt');continue;}
      const mailbox=mailForChief ? mailForChief(chief) : mail;
      const mime=await PostalMime.parse(raw);
      const fromLines=header(mime,'from');
      const mailboxes=fromLines.length===1 ? addressParser(fromLines[0].value) : [];
      const envelope=address(item.mail.source);
      const singleFrom=mailboxes.length===1 && !mailboxes[0].group ? address(mailboxes[0].address) : null;
      const dmarc=proof.dmarcVerdict?.status==='PASS' && proof.dkimVerdict?.status==='PASS';
      const from=(dmarc && singleFrom)||envelope;
      if(!from){ignore('invalid_sender');continue;}
      const authenticatedSender=dmarc && !!singleFrom || proof.spfVerdict?.status==='PASS'&&envelope===singleFrom;
      const auto=header(mime,'auto-submitted').some(h=>h.value.trim().toLowerCase()!=='no')||
        header(mime,'x-auto-response-suppress').length>0 || header(mime,'list-id').length>0 ||
        /^multipart\/report/i.test(header(mime,'content-type')[0]?.value??'');
      const recipients=new Map();
      for(const rawTo of proof.recipients) {
        if(typeof rawTo!=='string') continue;
        let to=rawTo.toLowerCase(),employee,trustedOwner=false;
        // The bearer alias is never copied into company mail records, model inputs or public From.
        // SES can lowercase recipients: use only lowercase base32 for newly provisioned owner capabilities.
        if(/^owner-[a-z2-7]{52}@/.test(to) && to.endsWith('@'+domain) && readOwnerIdentity && dmarc && singleFrom && !auto) {
          const identity=await readOwnerIdentity();
          if(identity && /^[a-z2-7]{52}$/.test(identity.token??'') && address(identity.address)===singleFrom &&
             secretEqual(to,'owner-'+identity.token+'@'+domain)) {
            employee=mailRoute('ceo@'+domain,domain,directory);
            if(employee){to=employee.handle+'@'+domain;trustedOwner=true;}
          }
        } else employee=mailRoute(to,domain,directory);
        if (employee?.createdAt && !(receivedAt >= Date.parse(employee.createdAt))) continue;
        if(employee && (!recipients.has(employee.id)||trustedOwner)) recipients.set(employee.id,{to,trustedOwner});
      }
      // Freeze alias ownership on first processing, including an unknown recipient. An SNS
      // retry after a promotion or hire must not deliver old correspondence to a new holder.
      const snapshot=[...recipients].map(([employeeId,route])=>({employeeId,...route}));
      let routes;
      try { routes=mailbox.routesForReceipt ? await mailbox.routesForReceipt(item.mail.messageId,snapshot) : snapshot; }
      catch(error) {
        if(error.code!=='FOUNDATION_GUARD_DENIED') throw error;
        ignore('company_inactive');continue;
      }
      if(!routes.length){ignore('unknown_recipient');continue;}
      const refs=[...new Set([...header(mime,'references'),...header(mime,'in-reply-to')]
        .flatMap(h=>h.value.match(/<[^<>\s]{1,252}>/g)??[]).filter(v=>rfcId(v)&&!/owner-[a-z2-7]{52}/i.test(v)))].slice(-10);
      const messageId=header(mime,'message-id').length===1 && !/owner-[a-z2-7]{52}/i.test(mime.messageId??'') ? rfcId(mime.messageId) : null;
      const subject=clean(mime.subject,250).replace(/[\r\n]/g,' ')||'(no subject)';
      const text=clean(mime.text,12000)||'[Message has no plain-text part.]';
      for(const rcpt of routes) {
        // Suppress leaked capability aliases even when a client quotes the delivery address in the body.
        const scrub=s=>s.replace(/owner-[a-z2-7]{52}(?:@[-.a-z0-9]+)?/gi,'[private owner address]');
        try {
          const receipt=await mailbox.receive({employeeId:rcpt.employeeId,to:rcpt.to,from,subject:scrub(subject),text:scrub(text),providerId:item.mail.messageId,
            rfcMessageId:messageId,references:refs,trustedOwner:rcpt.trustedOwner,canReply:!auto,allowThreading:Boolean(authenticatedSender),
            notify:!auto && Boolean(authenticatedSender)});
          operationEvent('mail.ingress',{agentId:rcpt.employeeId,messageId:receipt?.messageId,threadId:receipt?.threadId,
            outcome:'success',status:'received'});
          delivered++;
        } catch(error) {
          if (error.code==='FOUNDATION_GUARD_DENIED') {ignore('company_inactive');break;}
          if (error.status!==410) throw error;
          ignore('unknown_recipient');
        }
      }
    }
    for(const [reason,ignoredCount] of reasons) operationEvent('mail.ingress',{outcome:'ignored',reason,ignoredCount});
    return {delivered,ignored};
  };
}
// Fence both routing snapshots and message transactions against the same
// appointment. Retirement between the directory lookup and a write wins atomically.
export function hostedIngressMail({tableName,client,store,domain,chief}) {
  const guard={Key:{pk:'DIRECTORY',sk:'AGENT#'+chief.id},
    ConditionExpression:'attribute_exists(pk) AND (attribute_not_exists(desiredState) OR desiredState <> :fired)',
    ExpressionAttributeValues:{':fired':'fired'}};
  if (chief.createdAt) {
    guard.ConditionExpression+=' AND createdAt = :appointment';
    guard.ExpressionAttributeValues[':appointment']=chief.createdAt;
  }
  const records=makeDynamoRecords({tableName,client,conditions:[{ConditionCheck:guard}]});
  return createCompanyMail({records,store,domain});
}

let receive;
async function receiveEvent(event) {
  if(!receive) {
    const {PEROTTINO_STATE_TABLE:tableName,PEROTTINO_MAIL_DOMAIN:domain,PEROTTINO_MAIL_TOPIC_ARN:topicArn,
      PEROTTINO_MAIL_OWNER_SECRET_ARN:ownerArn}=process.env;
    const client=DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const store=createCloudStore({tableName,client,resident:true});
    const mailForChief=chief=>hostedIngressMail({tableName,client,store,domain,chief});
    let readOwnerIdentity;
    if(ownerArn) {
      const {SecretsManagerClient,GetSecretValueCommand}=await import('@aws-sdk/client-secrets-manager');
      const client=new SecretsManagerClient({});
      readOwnerIdentity=async()=>JSON.parse((await client.send(new GetSecretValueCommand({SecretId:ownerArn,VersionStage:'AWSCURRENT'}))).SecretString);
    }
    receive=createEmailIngress({store,mailForChief,domain,topicArn,readOwnerIdentity});
  }
  return receive(event);
}

export async function handler(event) {
  try { return await receiveEvent(event); }
  catch(error) {
    operationFailure('mail.ingress',{reason:'failed',httpStatus:error?.status ?? error?.$metadata?.httpStatusCode});
    // Malformed SNS JSON and provider exceptions can quote private mail in their message.
    throw new Error('Inbound mail processing failed.');
  }
}
