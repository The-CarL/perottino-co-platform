import { operationEvent, operationFailure } from './telemetry.mjs';
import { timingSafeEqual } from 'node:crypto';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { createCompanyFiles, s3Blobs } from './company-files.mjs';
import { createMailAttachments } from './mail-attachments.mjs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { isChiefExecutive } from './executive.mjs';
import PostalMime, { addressParser } from 'postal-mime';
import { createCloudStore } from './cloud-store.mjs';
import { makeDynamoRecords } from './foundation-records.mjs';
import { createCompanyMail, mailAddress, mailRoute, rfcId } from './company-mail.mjs';
import { directMailProof } from './owner-mail-trust.mjs';

const inlineMailBytes = 150 * 1024;
// SES accepts raw messages of up to 40 MB for S3 delivery. Keep the text of accepted
// mail even when its decoded attachments exceed the smaller company sharing limit.
const maxRawMailBytes = 40 * 1024 * 1024;
const rawTooLarge = () => Object.assign(new Error('Raw email exceeds 40 MiB.'),{status:413});
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const clean = (v,n) => typeof v==='string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,' ').trim().slice(0,n) : '';
const header = (mime,name) => mime.headers.filter(h=>h.key.toLowerCase()===name);
function address(v) { try {return mailAddress(v);}catch{return null;} }
function secretEqual(a,b) {
  const x=Buffer.from(a),y=Buffer.from(b);
  return x.length===y.length && timingSafeEqual(x,y);
}

async function rawMessage(item,{rawBucket,rawPrefix,getRawMail}) {
  const action=item.receipt.action;
  if (action?.type==='S3') {
    const key=rawPrefix+item.mail.messageId;
    if (!rawBucket || !getRawMail || action.bucketName!==rawBucket || action.objectKey!==key)
      throw new Error('Unexpected mail object location.');
    const body=await getRawMail(key);
    if (!(body instanceof Uint8Array) || !body.length) throw new Error('Invalid raw mail object.');
    if (body.length>maxRawMailBytes) throw rawTooLarge();
    return body;
  }
  // Existing SES direct-to-SNS receipts carry small base64 MIME messages.
  if (typeof item.content!=='string' || !item.content.length || item.content.length>Math.ceil(inlineMailBytes/3)*4)
    throw new Error('Invalid mail content size.');
  const body=Buffer.from(item.content,'base64');
  if (body.length>inlineMailBytes || body.toString('base64')!==item.content) throw new Error('Invalid mail encoding.');
  return body;
}

export function createEmailIngress({store,mail,mailForChief,domain,topicArn,readOwnerIdentity,attachments,
  rawBucket,rawPrefix='incoming/',getRawMail}) {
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
      // SES can probe an S3 receipt rule using a reserved ID instead of an SNS subject.
      if(item.notificationType==='Received' && item.mail?.messageId==='AMAZON_SES_SETUP_NOTIFICATION'){
        ignore('setup_notice');continue;
      }
      if(item.notificationType!=='Received'||!Array.isArray(proof?.recipients)||!/^[-a-zA-Z0-9]{1,200}$/.test(item.mail?.messageId??''))
        throw new Error('Malformed receipt.');
      if(proof.virusVerdict?.status!=='PASS'||proof.spamVerdict?.status!=='PASS'){ignore('mail_filtered');continue;}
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
      let raw;
      try {raw=await rawMessage(item,{rawBucket,rawPrefix,getRawMail});}
      catch(error) {
        if (error.status!==413) throw error;
        ignore('mail_too_large');continue;
      }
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
      const messageId=header(mime,'message-id').length===1 && !/owner-[a-z2-7]{52}/i.test(mime.messageId??'') ? rfcId(mime.messageId) : null;
      const toLines=header(mime,'to');
      const addresses=toLines.length===1 ? addressParser(toLines[0].value) : [];
      const direct=directMailProof({mime,from:singleFrom,envelope,recipients:proof.recipients,proof,auto,receivedAt,messageId,
        appointedAt:appointment,hiredAt:Date.parse(directory.find(p=>p.id===snapshot[0]?.employeeId)?.createdAt),
        to:addresses.length===1 && !addresses[0].group ? address(addresses[0].address) : null});
      let routes;
      try { routes=mailbox.routesForReceipt ? await mailbox.routesForReceipt(item.mail.messageId,snapshot,direct) : snapshot; }
      catch(error) {
        if(error.code!=='FOUNDATION_GUARD_DENIED') throw error;
        ignore('company_inactive');continue;
      }
      if(!routes.length){ignore('unknown_recipient');continue;}
      const refs=[...new Set([...header(mime,'references'),...header(mime,'in-reply-to')]
        .flatMap(h=>h.value.match(/<[^<>\s]{1,252}>/g)??[]).filter(v=>rfcId(v)&&!/owner-[a-z2-7]{52}/i.test(v)))].slice(-10);
      const subject=clean(mime.subject,250).replace(/[\r\n]/g,' ')||'(no subject)';
      let text=clean(mime.text,12000)||'[Message has no plain-text part.]';
      let attached=[];
      if (mime.attachments.length) {
        const storage=mailbox.attachments ?? attachments;
        if (!storage) throw new Error('Mail attachment storage is unavailable.');
        try {attached=await storage.storeInbound(item.mail.messageId,mime.attachments);}
        catch(error) {
          if (error.code==='FOUNDATION_GUARD_DENIED') {ignore('company_inactive');continue;}
          if (error.status!==413) throw error;
          const notice='[Attachments omitted: this mailbox accepts up to ten attachments totaling 10 MiB.]';
          text=text.slice(0,12000-notice.length-2)+'\n\n'+notice;
          operationEvent('mail.ingress',{outcome:'ignored',reason:'attachment_limit'});
        }
      }
      for(const rcpt of routes) {
        // Suppress leaked capability aliases even when a client quotes the delivery address in the body.
        const scrub=s=>s.replace(/owner-[a-z2-7]{52}(?:@[-.a-z0-9]+)?/gi,'[private owner address]');
        try {
          const receipt=await mailbox.receive({employeeId:rcpt.employeeId,to:rcpt.to,from,subject:scrub(subject),text:scrub(text),providerId:item.mail.messageId,
            ...(rcpt.directGrant && {directGrant:rcpt.directGrant}),
            ...(attached.length && {attachments:attached}),rfcMessageId:messageId,references:refs,trustedOwner:rcpt.trustedOwner,canReply:!auto,allowThreading:Boolean(authenticatedSender),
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
export function hostedIngressMail({tableName,client,store,domain,chief,blobs}) {
  const guard={Key:{pk:'DIRECTORY',sk:'AGENT#'+chief.id},
    ConditionExpression:'attribute_exists(pk) AND (attribute_not_exists(desiredState) OR desiredState <> :fired)',
    ExpressionAttributeValues:{':fired':'fired'}};
  if (chief.createdAt) {
    guard.ConditionExpression+=' AND createdAt = :appointment';
    guard.ExpressionAttributeValues[':appointment']=chief.createdAt;
  }
  const records=makeDynamoRecords({tableName,client,conditions:[{ConditionCheck:guard}]});
  const attachments=blobs && createMailAttachments(createCompanyFiles({records,blobs}));
  return {...createCompanyMail({records,store,domain}),attachments};
}

let receive;
async function receiveEvent(event) {
  if(!receive) {
    const {PEROTTINO_STATE_TABLE:tableName,PEROTTINO_MAIL_DOMAIN:domain,PEROTTINO_MAIL_TOPIC_ARN:topicArn,
      PEROTTINO_MAIL_OWNER_SECRET_ARN:ownerArn,PEROTTINO_FILES_BUCKET:filesBucket,
      PEROTTINO_MAIL_RAW_BUCKET:rawBucket,PEROTTINO_MAIL_RAW_PREFIX:rawPrefix}=process.env;
    const client=DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const store=createCloudStore({tableName,client,resident:true});
    const s3=new S3Client({maxAttempts:3});
    const blobs=filesBucket && s3Blobs(filesBucket,s3);
    const mailForChief=chief=>hostedIngressMail({tableName,client,store,domain,chief,blobs});
    const getRawMail=async key=>{
      const {Body,ContentLength}=await s3.send(new GetObjectCommand({Bucket:rawBucket,Key:key}));
      if (!Number.isSafeInteger(ContentLength) || ContentLength>maxRawMailBytes) {
        Body.destroy();
        throw rawTooLarge();
      }
      const bytes=await Body.transformToByteArray();
      if (bytes.length!==ContentLength) throw new Error('Incomplete raw mail object.');
      return bytes;
    };
    let readOwnerIdentity;
    if(ownerArn) {
      const {SecretsManagerClient,GetSecretValueCommand}=await import('@aws-sdk/client-secrets-manager');
      const client=new SecretsManagerClient({});
      readOwnerIdentity=async()=>JSON.parse((await client.send(new GetSecretValueCommand({SecretId:ownerArn,VersionStage:'AWSCURRENT'}))).SecretString);
    }
    receive=createEmailIngress({store,mailForChief,domain,topicArn,readOwnerIdentity,rawBucket,rawPrefix,getRawMail});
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
