import {createHash} from 'node:crypto';
import {savedWorkspaceNote} from './workspace-checkpoint.mjs';

// Keep the base64 request and response below the synchronous Lambda payload limit.
// Bytes use the immutable storage adapter. Only this employee's private pointer
// can address them. No corporate file index, publish entry or upload grant exists.
const limit=3*1024*1024;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const metadata=({revision,sha256,size,updatedAt})=>({version:revision,sha256,size,updatedAt});
function fail(status,message) { throw Object.assign(new Error(message),{status}); }

// The owner service authorizes and audits this read. Never return another
// checkpoint file, its object key or the raw archive to the dashboard.
export async function employeeNotebook(records,blobs,employeeId) {
  try {
    const {checkpoint}=await workspaceCheckpoint(records,blobs,employeeId,'worker.checkpoint.load',{});
    return {...await savedWorkspaceNote(checkpoint),version:checkpoint?.version ?? 0,updatedAt:checkpoint?.updatedAt ?? null};
  } catch {
    fail(503,'Saved notebook is unavailable.');
  }
}

export async function workspaceCheckpoint(records,blobs,actor,op,input) {
  if (!blobs) fail(503,'Workspace checkpoint storage is unavailable.');
  const load=op==='worker.checkpoint.load';
  const fields=load ? [] : ['contentBase64','expectedVersion','sha256'];
  if (Object.keys(input).some(key=>!fields.includes(key))) fail(400,'Unknown workspace checkpoint option.');
  const pk='workspace-checkpoint', sk=actor;
  const prior=await records.get(pk,sk);
  if (load) {
    if (!prior) return {checkpoint:null};
    if (!/^[a-f0-9]{64}$/.test(prior.sha256) || prior.size>limit) fail(503,'Invalid workspace checkpoint.');
    const body=await blobs.get(prior.sha256);
    if (body.length!==prior.size || hash(body)!==prior.sha256) fail(503,'Workspace checkpoint checksum mismatch.');
    return {checkpoint:{...metadata(prior),contentBase64:body.toString('base64')}};
  }
  const {contentBase64,expectedVersion}=input;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion<0 || typeof contentBase64!=='string' ||
      !contentBase64 || contentBase64.length>4*limit/3) fail(400,'Invalid workspace checkpoint.');
  const bytes=Buffer.from(contentBase64,'base64');
  const sha256=hash(bytes);
  if (contentBase64!==bytes.toString('base64') || (input.sha256!==undefined && input.sha256!==sha256))
    fail(400,'Invalid workspace checkpoint encoding or checksum.');
  // A retry can recover a lost successful response. Never roll back later work.
  if (prior?.sha256===sha256 && [prior.revision,prior.revision-1].includes(expectedVersion))
    return {checkpoint:metadata(prior)};
  if (expectedVersion!==(prior?.revision ?? 0)) fail(409,'Workspace checkpoint changed.');
  const next={revision:expectedVersion+1,sha256,size:bytes.length,updatedAt:new Date().toISOString()};
  await blobs.put(sha256,bytes);
  // The caller's records adapter checks the live employee generation and
  // task binding inside this transaction, including after the blob upload.
  if (await records.transact([{pk,sk,expect:prior?.version ?? null,value:next}])) return {checkpoint:metadata(next)};
  const current=await records.get(pk,sk);
  if (current?.revision===next.revision && current.sha256===sha256) return {checkpoint:metadata(current)};
  fail(409,'Workspace checkpoint changed.');
}
