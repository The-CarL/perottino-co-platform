import { createHash } from 'node:crypto';
import { filePartBytes, maxMailAttachments, maxMailAttachmentBytes } from './file-limits.mjs';

export { maxMailAttachments, maxMailAttachmentBytes };
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (status,message) => { throw Object.assign(new Error(message), {status}); };

function checkCount(values) {
  if (!Array.isArray(values)) fail(400, 'Supply an array of mail attachments.');
  if (values.length > maxMailAttachments) fail(413, 'Mail exceeds the ten-attachment limit.');
}
function checkSize(size) {
  if (!Number.isSafeInteger(size) || size < 0) fail(400, 'Invalid attachment size.');
  if (size > maxMailAttachmentBytes) fail(413, 'Mail attachments exceed 10 MiB.');
}
async function mapParts(count,visit) {
  const results=[];
  for(let start=0;start<count;start+=8) {
    const batch=Array.from({length:Math.min(count-start,8)},(_,i)=>visit(start+i));
    results.push(...await Promise.all(batch));
  }
  return results;
}
function displayName(value,fallback) {
  // The filename is display metadata only. S3 and DynamoDB keys never include inbound filenames.
  const name = String(value ?? '').split(/[\\/]/).at(-1).normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu,'').replace(/owner-[a-z2-7]{52}(?:@[-.a-z0-9]+)?/gi,'private-address')
    .replace(/[<>:"|?*]/g,'_').trim();
  if (!name || /^\.+$/.test(name)) return fallback;
  let limited='';
  for (const ch of name) {
    if (Buffer.byteLength(limited+ch)>180) break;
    limited+=ch;
  }
  return limited;
}

function mediaType(value,fallback) {
  return typeof value === 'string' && value.length<=127 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(value)
    ? value.toLowerCase() : fallback;
}

export function createMailAttachments(files) {
  async function storeInbound(providerId,attachments) {
    checkCount(attachments);
    if (typeof providerId !== 'string' || !/^[-a-zA-Z0-9]{1,200}$/.test(providerId)) fail(400,'Invalid receipt identifier.');
    let total=0;
    const inputs=attachments.map((input,index)=>{
      if (!(input?.content instanceof ArrayBuffer || input?.content instanceof Uint8Array)) fail(400,'Invalid incoming attachment.');
      const body=Buffer.from(input.content.buffer ?? input.content,input.content.byteOffset ?? 0,input.content.byteLength);
      total+=body.length;
      checkSize(total);
      return {body,filename:displayName(input.filename,'attachment-'+(index+1)),
        contentType:mediaType(input.mimeType,'application/octet-stream')};
    });
    const receipt=hash(providerId);
    const saved=[];
    for (const [index,{body,filename,contentType}] of inputs.entries()) {
      const path='mail/attachments/'+receipt+'/'+(index+1);
      const requestId='mail-'+receipt+'-'+(index+1);
      const actor='mail-ingress';
      let result;
      if (body.length<=filePartBytes) {
        result=await files.execute(actor,'files.write',{path,requestId,expectedVersion:0,contentBase64:body.toString('base64')});
      } else {
        const parts=await mapParts(Math.ceil(body.length/filePartBytes),async index=>{
          const bytes=body.subarray(index*filePartBytes,(index+1)*filePartBytes);
          const {sha256}=await files.execute(actor,'files.part',{contentBase64:bytes.toString('base64')});
          return sha256;
        });
        result=await files.execute(actor,'files.commit',{path,requestId,expectedVersion:0,parts});
      }
      saved.push({path,version:result.file.version,filename,contentType,size:result.file.size});
    }
    return saved;
  }

  async function resolve(actor,refs) {
    checkCount(refs);
    const attachments=[];
    let total=0;
    for (const ref of refs) {
      if (!ref || typeof ref.path!=='string') fail(400,'Specify a corporate file path for each attachment.');
      const {file}=await files.execute(actor,'files.read',{path:ref.path,version:ref.version});
      checkSize(file.size);
      total+=file.size;
      checkSize(total);
      attachments.push({path:file.path,version:file.version,filename:displayName(ref.filename ?? file.path,'attachment'),
        contentType:mediaType(ref.contentType,file.encoding==='utf8'?'text/plain':'application/octet-stream'),size:file.size});
    }
    return attachments;
  }

  async function load(descriptor) {
    const {path,version,size}=descriptor;
    if (!Number.isSafeInteger(version) || version<1) fail(400,'Mail attachment requires a pinned version.');
    checkSize(size);
    const {file}=await files.execute('mail-outbox','files.read',{path,version});
    if (file.size!==size) fail(503,'Attachment metadata does not match the stored version.');
    const chunks=[];
    if (file.parts===1) {
      chunks.push(file.encoding==='utf8' ? Buffer.from(file.text) : Buffer.from(file.contentBase64,'base64'));
    } else {
      chunks.push(...await mapParts(file.parts,async part=>{
        const result=await files.execute('mail-outbox','files.read',{path,version,part});
        return Buffer.from(result.file.contentBase64,'base64');
      }));
    }
    const body=Buffer.concat(chunks);
    if (body.length!==size || hash(body)!==file.sha256) fail(503,'Mail attachment checksum mismatch.');
    return body;
  }

  return {storeInbound,resolve,load};
}
