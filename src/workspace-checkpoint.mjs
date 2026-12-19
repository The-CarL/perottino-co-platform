import {isUtf8} from 'node:buffer';
import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,mkdir,open,opendir,realpath,unlink} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {gzip,gunzip} from 'node:zlib';

const compress=promisify(gzip), decompress=promisify(gunzip);
const packedLimit=3*1024*1024, plainLimit=8*1024*1024, fileLimit=256;
const notebook='WORKSPACE.md';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const failure=status=>Object.assign(new Error('Workspace checkpoint failed.'),{status});

// Only explicitly selected UTF-8 working files belong here. Never snapshot
// employee home directories, source checkouts or provider configuration.
function allowed(name) {
  return typeof name==='string' && name.length<=160 && safeText(name) &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_. ()@-]*$/u.test(name) &&
    !/(?:credential|password|passwd|secret|token|cookie|api[-_ ]?key|private[-_ ]?key|access[-_ ]?key|^id_(rsa|dsa|ed\d+|ecdsa)|^node_modules$|^(auth|env)([._-]|$)|\.(env|key|pem|pfx|p12|p8|jks|keystore|gpg|crt|cer|kdbx)$)/i.test(name);
}
function safeText(text) {
  return typeof text==='string' && text.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) &&
    !/(?:-----BEGIN [A-Z ]*PRIVATE KEY|github_pat_|gh[oprsu]_[a-z\d]{20}|\b(?:AKIA|ASIA)[A-Z\d]{16}|\b(?:sk|rk)[-_](?:live_|test_|proj-)|\bBearer\s+\S+|:\/\/[^\s/@:]+:[^\s/@]+@|(?:password|passwd|credential|secret|token|access[-_ ]?key(?:_id)?|api[-_ ]?key|authorization|cookie)["']?\s*[:=]\s*\S)/i.test(text);
}

// Pin each directory while opening its children. The Linux resident uses
// the descriptor path so replacing a parent with a link cannot redirect I/O.
async function directory(location,create,action) {
  if (create) {
    try { await mkdir(location,{mode:0o700}); }
    catch (error) { if (error.code!=='EEXIST') throw error; }
  }
  const handle=await open(location,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { return await action(process.platform==='linux' ? '/proc/self/fd/'+handle.fd : location); }
  finally { await handle.close(); }
}

async function readFile(location,budget,signal) {
  const handle=await open(location,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || stat.nlink!==1) return;
    if (stat.size>budget.remaining) throw failure(413);
    budget.remaining-=stat.size;
    const bytes=Buffer.alloc(stat.size);
    for(let offset=0;offset<bytes.length;) {
      signal?.throwIfAborted();
      const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
      if (!bytesRead) throw failure(409);
      offset+=bytesRead;
    }
    const after=await handle.stat();
    if (after.size!==stat.size || after.ctimeMs!==stat.ctimeMs || after.nlink!==1) throw failure(409);
    if (!isUtf8(bytes)) return;
    const text=bytes.toString();
    if (safeText(text)) return text;
  } finally { await handle.close(); }
}

// The notebook is ordinary employee-authored text. Preserve the distinction
// between a missing file (also a deliberate deletion) and a saved empty file.
function noteView(text,limit) {
  const source=Buffer.from(text ?? '');
  let end=Math.min(source.length,limit);
  while (end<source.length && (source[end]&0xc0)===0x80) end--;
  return {path:'checkpoint/'+notebook,present:text!==undefined,text:source.toString('utf8',0,end),
    bytes:source.length,truncated:end<source.length};
}

async function localNote(root,signal) {
  try {
    const text=await readFile(path.join(root,notebook),{remaining:plainLimit},signal);
    if (text===undefined) throw failure(422);
    return text;
  } catch (error) {
    if (error.code!=='ENOENT') throw error;
  }
}

async function withCheckpoint(workspace,create,action) {
  const base=path.resolve(workspace);
  if (!path.isAbsolute(workspace) || base===path.parse(base).root || await realpath(base)!==base) throw failure(400);
  return directory(base,false,root=>directory(path.join(root,'checkpoint'),create,action));
}

// Per-turn context only. A rejected local file must never reach the model,
// but the employee can still repair it before the next committed snapshot.
export async function readWorkspaceNote(workspace,signal) {
  signal?.throwIfAborted();
  try {
    return noteView(await withCheckpoint(workspace,false,root=>localNote(root,signal)),8192);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code==='ENOENT') return noteView(undefined,8192);
    return {path:'checkpoint/'+notebook,present:true,text:'',unavailable:true};
  }
}

async function collect(root,signal) {
  const files=[], budget={remaining:plainLimit};
  let visited=0, skipped=0;
  async function walk(parent,parts) {
    for await (const item of await opendir(parent)) {
      signal?.throwIfAborted();
      if (++visited>1024) throw failure(413);
      if (!allowed(item.name)) { skipped++; continue; }
      const names=[...parts,item.name];
      const name=names.join('/'), location=path.join(parent,item.name);
      if (names.length>8 || Buffer.byteLength(name)>1024) throw failure(413);
      if (name===notebook && !item.isFile()) throw failure(422);
      if (item.isDirectory()) await directory(location,false,child=>walk(child,names));
      else {
        const text=item.isFile() ? await readFile(location,budget,signal) : undefined;
        if (text===undefined && name===notebook) throw failure(422);
        if (text===undefined) { skipped++; continue; }
        if (files.length>=fileLimit) throw failure(413);
        files.push([name,text]);
      }
    }
  }
  await walk(root,[]);
  files.sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0);
  return {files,skipped};
}

// Validate the entire manifest before touching any destination. There are no
// archived file modes, link targets, executable metadata or absolute paths.
async function unpack(checkpoint) {
  const {version,sha256,size,contentBase64}=checkpoint;
  if (!Number.isSafeInteger(version) || version<1 || !Number.isSafeInteger(size) || size<1 || size>packedLimit ||
      typeof contentBase64!=='string' || contentBase64.length>packedLimit*4/3) throw failure(400);
  const bytes=Buffer.from(contentBase64,'base64');
  if (bytes.length!==size || bytes.toString('base64')!==contentBase64 || hash(bytes)!==sha256) throw failure(400);
  const json=await decompress(bytes,{maxOutputLength:plainLimit});
  if (!isUtf8(json)) throw failure(400);
  const payload=JSON.parse(json.toString());
  if (payload?.format!==1 || !Array.isArray(payload.files) || payload.files.length>fileLimit) throw failure(400);
  const names=new Set(), folders=new Set();
  for (const file of payload.files) {
    if (!Array.isArray(file) || file.length!==2 || typeof file[0]!=='string' || !safeText(file[1])) throw failure(400);
    const name=file[0],parts=name.split('/');
    if (parts.length>8 || (parts.length>1 && parts[0]===notebook) || Buffer.byteLength(name)>1024 ||
        !parts.every(allowed) || names.has(name) || folders.has(name))
      throw failure(400);
    names.add(name);
    for(let i=1;i<parts.length;i++) {
      const prefix=parts.slice(0,i).join('/');
      if (names.has(prefix)) throw failure(400);
      folders.add(prefix);
    }
  }
  return payload.files;
}

const noteIn=files=>files.find(([name])=>name===notebook)?.[1];

// Extract only the named file after validating the complete archived snapshot.
export async function savedWorkspaceNote(checkpoint) {
  return noteView(checkpoint===null ? undefined : noteIn(await unpack(checkpoint)),65536);
}

// Publish a fully written file with no replacement. An existing local copy
// always wins, including after an interrupted restore or a concurrent edit.
async function install(parent,[name,...rest],text,signal) {
  signal?.throwIfAborted();
  const target=path.join(parent,name);
  if (rest.length) return directory(target,true,child=>install(child,rest,text,signal));
  const temp=path.join(parent,'.restore-'+randomUUID());
  const handle=await open(temp,'wx',0o600);
  try {
    try { await handle.writeFile(text,{signal}); }
    finally { await handle.close(); }
    try { await link(temp,target); return true; }
    catch(error) { if (error.code==='EEXIST') return false; throw error; }
  } finally { await unlink(temp); }
}

export function createWorkspaceCheckpoint({workspace,execute}) {
  if (!path.isAbsolute(workspace) || path.resolve(workspace)===path.parse(workspace).root) throw failure(400);
  let version, digest, pending;
  const withRoot=action=>withCheckpoint(workspace,true,action);
  async function restore(signal) {
    version=pending=undefined;
    const {checkpoint}=await execute('worker.checkpoint.load',{},signal);
    const files=checkpoint===null ? [] : await unpack(checkpoint);
    let restored=0;
    await withRoot(async root=>{
      for (const [name,text] of files)
        if (await install(root,name.split('/'),text,signal)) restored++;
      // A partial restore can leave a pre-existing file. Do not silently
      // adopt a conflicting local copy as the employee's saved notebook.
      if (noteIn(files)!==undefined && await localNote(root,signal)!==noteIn(files)) throw failure(409);
    });
    version=checkpoint?.version ?? 0;
    digest=checkpoint?.sha256;
    return {restored,skipped:files.length-restored};
  }
  async function save(signal) {
    if (version===undefined) throw failure(409);
    const {files,skipped}=await withRoot(root=>collect(root,signal));
    const included=noteIn(files);
    async function confirm(saved) {
      // A rename or removal while a snapshot was in flight must not let
      // a turn finish with a receipt for different notes.
      if (await withRoot(root=>localNote(root,signal))!==included) throw failure(409);
      return {saved,files:files.length,skipped,version};
    }
    if (!files.length && !version && !pending) return confirm(false);
    const json=JSON.stringify({format:1,files});
    if (Buffer.byteLength(json)>plainLimit) throw failure(413);
    const bytes=await compress(json,{maxOutputLength:packedLimit});
    const sha256=hash(bytes);
    // A previous upload may have committed even if the response was lost.
    // The broker handles an exact retry. If local work has since advanced,
    // verify the pending digest before moving our compare-and-set cursor.
    if (pending && pending!==sha256) {
      const {checkpoint}=await execute('worker.checkpoint.load',{},signal);
      if (checkpoint?.version===version+1 && checkpoint.sha256===pending) {
        await unpack(checkpoint);
        version=checkpoint.version;
        digest=pending;
      } else if ((checkpoint?.version ?? 0)!==version || checkpoint?.sha256!==digest) throw failure(409);
      pending=undefined;
    }
    if (sha256===digest) return confirm(false);
    signal?.throwIfAborted();
    if (await withRoot(root=>localNote(root,signal))!==included) throw failure(409);
    pending=sha256;
    const {checkpoint}=await execute('worker.checkpoint.save',{
      expectedVersion:version,sha256,contentBase64:bytes.toString('base64'),
    },signal);
    if (checkpoint?.version!==version+1 || checkpoint.sha256!==sha256 || checkpoint.size!==bytes.length)
      throw failure(409);
    version=checkpoint.version;
    digest=sha256;
    pending=undefined;
    return confirm(true);
  }

  // A periodic snapshot and shutdown can coincide. Serialize their CAS writes.
  // Never send file paths or archive data to the resident's error logger.
  let tail=Promise.resolve();
  function run(action,signal) {
    const result=tail.then(async()=>{
      signal?.throwIfAborted();
      try { return await action(signal); }
      catch (error) {
        signal?.throwIfAborted();
        if (error.code==='MANAGER_DENIED') throw error;
        throw failure(error.code==='ERR_BUFFER_TOO_LARGE' ? 413 : error.status ?? 503);
      }
    });
    tail=result.catch(()=>{});
    return result;
  }
  return {restore:signal=>run(restore,signal),save:signal=>run(save,signal)};
}
