import {
  checkoutTemplate, checkoutTemplateId, templateStage, writerTemplate, writerTemplateId,
} from '../src/credential-templates.mjs';

function requireState(condition) {
  if (!condition) throw new Error('Cannot verify credential version history. Inspect the secret metadata before retrying.');
}

// The caller verifies ownership, scope and the full ARN before invoking this
// deployment step. Inspect all versions, including those with no staging labels.
export async function ensureTemplate({kind,arn,region},request) {
  const match = /^arn:aws:secretsmanager:([a-z0-9-]+):[0-9]{12}:secret:([a-zA-Z0-9/_+=.@-]+)-[a-zA-Z0-9]{6}$/.exec(arn);
  requireState(match && match[1] === region && (kind === 'checkout' || kind === 'writer'));
  const id = kind === 'checkout' ? checkoutTemplateId : writerTemplateId;
  const example = kind === 'checkout' ? JSON.stringify(checkoutTemplate) : writerTemplate;
  const call = (operation,...args) => request('secretsmanager',operation,'--region',region,'--secret-id',arn,...args);

  async function inspect() {
    let page;
    try { page = await call('list-secret-version-ids','--include-deprecated'); }
    catch { throw new Error('Credential version metadata unavailable. Setup stopped.'); }
    requireState(Array.isArray(page?.Versions) && !page.NextToken && !page.IsTruncated &&
      (page.ARN === undefined || page.ARN === arn) && (page.Name === undefined || page.Name === match[2]));
    if (!page.Versions.length) return 'empty';
    const ids = new Set(), labels = new Map();
    for (const version of page.Versions) {
      const {VersionId:key,VersionStages:stages = []} = version ?? {};
      requireState(typeof key === 'string' && key.length > 0 && !ids.has(key) && Array.isArray(stages));
      ids.add(key);
      for (const stage of stages) {
        requireState(typeof stage === 'string' && stage.length > 0 && !labels.has(stage));
        labels.set(stage,key);
      }
    }
    requireState(!labels.has(templateStage) || labels.get(templateStage) === id);
    requireState(!ids.has(kind === 'checkout' ? writerTemplateId : checkoutTemplateId));
    if (labels.has('AWSCURRENT')) return labels.get('AWSCURRENT') === id ? 'placeholder' : 'configured';
    // Resume only our own interrupted initialization. Never resurrect a
    // template after a credential has been rotated, removed or staged.
    requireState(ids.size === 1 && labels.size === 1 && labels.get(templateStage) === id);
    return 'staged';
  }

  async function writeAndInspect(operation,...args) {
    // A timed-out write may already have succeeded, or the owner may have
    // saved a real value concurrently. Only the observed version state counts.
    try { await call(operation,...args); } catch { /* reconcile below */ }
    return inspect();
  }

  let state = await inspect();
  if (state === 'empty') {
    // First versions may receive AWSCURRENT automatically. For an existing
    // secret the explicit custom stage leaves its current version alone.
    state = await writeAndInspect('put-secret-value','--client-request-token',id,
      '--version-stages',templateStage,'--secret-string',example);
  }
  if (state === 'staged') {
    // Never specify RemoveFromVersionId. AWS must reject the move if another
    // version acquired AWSCURRENT after the last read.
    state = await writeAndInspect('update-secret-version-stage','--version-stage','AWSCURRENT',
      '--move-to-version-id',id);
  }
  requireState(state === 'placeholder' || state === 'configured');
  return state;
}
