import { CreateSecretCommand, DescribeSecretCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { insist, projectFormat } from './project-source.mjs';
import { checkoutTemplateId, templateStage } from './credential-templates.mjs';

const purpose = 'employee-payment-method';

function slotKey(request) {
  insist(/^pm-[a-f0-9]{32}$/.test(request.id) &&
    (request.projectId === null || projectFormat.test(request.projectId)),400,'Invalid payment reference.');
  return (request.projectId ?? 'company')+'/'+request.id;
}

// Only these two AWS APIs are used. Enrollment is checked using version stages without retrieving a value.
export function hostedPaymentSlots({scope,region,label,account,sharedArn,client=new SecretsManagerClient({region,maxAttempts:2})}) {
  insist(/^[a-z0-9][a-z0-9-]{0,64}$/.test(scope) && /^[a-z]{2}-[a-z]+-\d+$/.test(region),500,'Invalid payment enrollment scope.');
  const prefix='/factory/'+scope+'/payment-methods/';
  const consoleUrl=name=>'https://'+region+'.console.aws.amazon.com/secretsmanager/secret?name='+encodeURIComponent(name)+'&region='+region;
  const isCurrent=stages=>Array.isArray(stages) && stages.includes('AWSCURRENT');

  // The stack owns this slot. Never follow a name to a replacement secret or
  // accept a caller-provided reference, including one from a payment request.
  async function shared() {
    if (!sharedArn) return {state:'unprovisioned'};
    const name='/factory/'+scope+'/projects/finance/checkout';
    const arnPrefix='arn:aws:secretsmanager:'+region+':'+account+':secret:'+name+'-';
    if (!/^\d{12}$/.test(account) || !sharedArn.startsWith(arnPrefix) || !/^[A-Za-z0-9]{6}$/.test(sharedArn.slice(arnPrefix.length)))
      return {state:'unavailable'};
    let result;
    try { result=await client.send(new DescribeSecretCommand({SecretId:sharedArn})); }
    catch (error) { return {state:error.name==='ResourceNotFoundException' ? 'unprovisioned' : 'unavailable'}; }
    const tags=Object.fromEntries((result.Tags ?? []).map(tag=>[tag.Key,tag.Value]));
    if (result.ARN!==sharedArn || result.Name!==name || result.DeletedDate ||
        tags['factory:s']!==scope || tags['perottino:assessment']!==scope ||
        tags['perottino:purpose']!=='project-workload' || tags['perottino:checkout']!=='shared' ||
        Object.keys(tags).some(key=>key.toLowerCase()==='perottino:application')) return {state:'unavailable'};
    // The initial editable template can be AWSCURRENT. Only an owner version
    // replacing it counts as stored, even if the earlier version keeps its tag.
    const active=Object.entries(result.VersionIdsToStages ?? {}).filter(([,stages])=>isCurrent(stages));
    const stored=active.length===1 && active[0][0]!==checkoutTemplateId && !active[0][1].includes(templateStage);
    return {state:stored ? 'configured' : 'awaiting_value',name,consoleUrl:consoleUrl(name)};
  }
  async function describe(request) {
    const name=prefix+slotKey(request);
    let result;
    try { result=await client.send(new DescribeSecretCommand({SecretId:name})); }
    catch (e) {
      if (e.name==='ResourceNotFoundException') return {state:'unprovisioned',name,provider:'aws'};
      throw Object.assign(new Error('Payment enrollment metadata is unavailable.'),{status:503});
    }
    const tags=Object.fromEntries((result.Tags ?? []).map(tag=>[tag.Key,tag.Value]));
    insist(result.Name===name && !result.DeletedDate && tags['factory:s']===scope && tags['perottino:assessment']===scope && tags['perottino:purpose']===purpose,
      409,'That payment slot is unavailable or has different ownership.');
    const stored=Object.values(result.VersionIdsToStages ?? {}).some(isCurrent);
    return {state:stored ? 'enrolled' : 'awaiting_value',name,provider:'aws',consoleUrl:consoleUrl(name)};
  }
  async function prepare(request) {
    const name=prefix+slotKey(request);
    try {
      await client.send(new CreateSecretCommand({Name:name,Description:'Owner-managed payment method for '+request.id,
        Tags:[...(label ? [{Key:'Name',Value:label+'-'+request.id}] : []),{Key:'factory:s',Value:scope},{Key:'perottino:assessment',Value:scope},{Key:'perottino:purpose',Value:purpose}]}));
    } catch (e) {
      if (e.name!=='ResourceExistsException') throw Object.assign(new Error('Could not create the payment enrollment slot.'),{status:503});
    }
    return describe(request);
  }
  return {describe,prepare,shared};
}

// A directory marker models the provider's current version. No credential material is accepted or read.
export function localPaymentSlots(directory) {
  async function describe(request) {
    const key=slotKey(request);
    let state='unprovisioned';
    try { if ((await stat(join(directory,key))).isDirectory()) state='simulated'; }
    catch(e) { if(e.code!=='ENOENT') throw e; }
    return {provider:'local',state,name:key};
  }
  async function prepare(request) {
    await mkdir(join(directory,slotKey(request)),{recursive:true,mode:0o700});
    return describe(request);
  }
  return {describe,prepare,shared:async()=>({state:'local'})};
}
