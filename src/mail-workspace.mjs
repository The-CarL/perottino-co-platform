import { constants } from 'node:fs';
import { link, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { filePartBytes, maxMailAttachmentBytes } from './file-limits.mjs';

const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
function invalid(message, status = 400) {
  return Object.assign(new Error(message), {status});
}

// Resolve the destination's parent before opening anything. A native checkout can
// contain symlinks, and a corporate filename never selects a local destination.
async function workspacePath(workspace, actorId, localPath) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || typeof actorId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(actorId) ||
      typeof localPath !== 'string' || path.isAbsolute(localPath) || localPath.length > 1024 ||
      /[\x00-\x1f\x7f]/u.test(localPath) || localPath.split('/').some(p => !p || p === '..' || p === '.'))
    throw invalid('Choose a relative file path within your workspace.');
  const base = await realpath(workspace);
  const root = await realpath(path.join(base,actorId));
  if (root !== path.join(base,actorId)) throw invalid('Invalid employee workspace.');
  const parent = await realpath(path.join(root,path.dirname(localPath)));
  if (parent !== root && !parent.startsWith(root+path.sep)) throw invalid('File is outside the workspace.');
  return path.join(parent,path.basename(localPath));
}

async function readLocal(filePath) {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxMailAttachmentBytes) throw invalid('Choose a regular file of up to 10 MiB.');
    const size = stat.size;
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const {bytesRead} = await handle.read(bytes,offset,size-offset,offset);
      if (!bytesRead) throw invalid('File changed while being read.',409);
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== size) throw invalid('File changed while being read.',409);
    return bytes;
  } finally { await handle.close(); }
}

async function writeLocal(filePath,bytes,sha256) {
  const temporary = path.join(path.dirname(filePath),'.perottino-mail-'+randomUUID());
  const handle = await open(temporary,'wx',0o600);
  try {
    try { await handle.writeFile(bytes); } finally { await handle.close(); }
    try { await link(temporary,filePath); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (checksum(await readLocal(filePath)) !== sha256) throw invalid('A different file already exists at that path.',409);
    }
  } finally { await unlink(temporary); }
}

export async function transferWorkspaceFile(op,input,{workspace,actorId,execute,call}) {
  try {
    const filePath = await workspacePath(workspace,actorId,input.localPath);
    if (op === 'files.fromWorkspace') {
      const bytes = await readLocal(filePath);
      const parts = [];
      // One empty part represents a zero-byte file in the corporate store.
      for (let offset = 0; offset < Math.max(bytes.length,1); offset += filePartBytes) {
        const part = bytes.subarray(offset,offset+filePartBytes);
        const {sha256} = await execute('files.part',{contentBase64:part.toString('base64')});
        parts.push(sha256);
      }
      const {file} = await call('files.commit',{path:input.path,parts});
      return {file:{path:file.path,version:file.version,size:file.size,sha256:file.sha256}};
    }
    if (op !== 'files.toWorkspace' || !Number.isSafeInteger(input.version) || input.version < 1)
      throw invalid('Choose a published file version to download.');
    const selector = {path:input.path,version:input.version};
    const {file} = await execute('files.read',{...selector,part:0});
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxMailAttachmentBytes ||
        !Number.isSafeInteger(file.parts) || file.parts < 1 || file.parts > 256)
      throw invalid('Choose a corporate file of up to 10 MiB.');
    const chunks = [Buffer.from(file.contentBase64,'base64')];
    for (let part=1; part<file.parts; part++) {
      const result = await execute('files.read',{...selector,part});
      chunks.push(Buffer.from(result.file.contentBase64,'base64'));
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== file.size || checksum(bytes) !== file.sha256) throw invalid('File integrity check failed.',409);
    await writeLocal(filePath,bytes,file.sha256);
    return {localPath:input.localPath,path:file.path,version:file.version,size:file.size,sha256:file.sha256};
  } catch (error) {
    if (['ELOOP','EISDIR','ENOTDIR','ENOENT','EACCES','ENAMETOOLONG'].includes(error.code))
      throw invalid('Choose a file in an existing directory inside your workspace.');
    throw error;
  }
}
