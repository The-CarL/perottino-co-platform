import { handler as execute } from './delivery-executor.mjs';
import { operationEvent, operationFailure } from './telemetry.mjs';

// Keep the standalone local executor dependency-free. The hosted broker supplies
// correlation outside the project snapshot; guest code only sees its own files.
export async function handler(event) {
  const {agentId,projectId,taskId,commitSha,buildId}=event?.observation ?? {};
  const ids={agentId,projectId,taskId,commitSha,buildId};
  const start=performance.now();
  try {
    const result=await execute({template:event?.template,files:event?.files});
    const elapsed=Math.round(performance.now()-start);
    const fields={...ids,testsPassed:result.testsPassed,status:result.status};
    if(result.status==='passed') operationEvent('build.execute',{...fields,outcome:'success'},elapsed);
    else operationFailure('build.execute',{...fields,reason:result.reason},elapsed);
    return result;
  } catch {
    operationFailure('build.execute',{...ids,reason:'service_unavailable'},performance.now()-start);
    throw new Error('Build executor unavailable.');
  }
}
