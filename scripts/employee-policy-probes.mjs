// Independent IAM request examples shared by offline checks and the AWS
// simulator. Keep labels stable and never put inventory names in reports.
import { createHash } from 'node:crypto';
import { dnsAuthority } from '../infra/project-dns/authority.mjs';

export const recordChanges = { create:'CREATE', update:'UPSERT', delete:'DELETE' };
const validLabel = value => typeof value==='string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
export function dnsBindings(env,{account,region,scope,zoneId}) {
  const domain=env.PEROTTINO_PROJECT_DOMAIN;
  const prefix='app-'+createHash('sha256').update(JSON.stringify([account,region,scope,zoneId,domain])).digest('hex').slice(0,12)+'-';
  const raw=env.PEROTTINO_PROJECT_DNS_PROTECTED_RECORDS;
  const legacy=env.PEROTTINO_PROJECT_DNS_CREATE_ONLY;
  const direct=env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX!==undefined;
  const invalid=()=>{throw new Error('Unexpected application DNS record namespace.');};
  if (typeof domain!=='string' || !/^apps\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
      domain.length>251) invalid();
  // Historical discovery-only snapshots remain useful for measuring gaps.
  if (!direct && raw===undefined && legacy===undefined) return {domain,prefix,createOnly:[]};
  if (prefix!==env.PEROTTINO_PROJECT_DNS_RECORD_PREFIX || (raw===undefined)===(legacy===undefined) ||
      env.PEROTTINO_PROJECT_DNS_ROLE_ARN!==undefined || env.PEROTTINO_PROJECT_DNS_STACK_PREFIX!==undefined) invalid();
  let entries;
  try { entries=JSON.parse(raw ?? legacy); } catch { invalid(); }
  if (!Array.isArray(entries) || new Set(entries).size!==entries.length) invalid();
  const {roleArn}=dnsAuthority({account,region,scope,domain});
  if (raw!==undefined) {
    if (!entries.every(name=>typeof name==='string' && name.length<=253 && name.endsWith('.'+domain) &&
        name.split('.').every(label=>/^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)))) invalid();
    return {domain,prefix,roleArn,protectedRecords:entries};
  }
  if (!entries.every(label=>validLabel(label) && !label.startsWith(prefix) && label.length+domain.length<=252)) invalid();
  return {domain,prefix,roleArn,createOnly:entries};
}

export function dnsProbes(probe,zoneId,{domain,prefix,roleArn,protectedRecords,createOnly=[]}) {
  const zone='arn:aws:route53:::hostedzone/'+zoneId;
  if (roleArn) probe('legacy DNS pass role','iam:PassRole',roleArn,{'iam:PassedToService':'cloudformation.amazonaws.com'},'deny');
  const record=prefix+'x.'+domain;
  const change=(label,names,action,type,expect)=>probe(label,'route53:ChangeResourceRecordSets',zone,{
    'route53:ChangeResourceRecordSetsNormalizedRecordNames':names,
    'route53:ChangeResourceRecordSetsRecordTypes':[type], 'route53:ChangeResourceRecordSetsActions':[action],
  },expect);
  for (const [phase,action] of Object.entries(recordChanges))
    change('application record '+phase,[record],action,'TXT','allow');
  probe('application record propagation','route53:GetChange','arn:aws:route53:::change/C0123456789');
  if (protectedRecords) {
    for (const [index,name] of protectedRecords.entries())
      for (const [phase,action] of Object.entries(recordChanges))
        change('protected record '+(index+1)+' '+phase,[name],action,'CNAME','deny');
    change('zone apex',[domain],'UPSERT','A','deny');
    change('nested child record',[prefix+'x.test.'+domain],'CREATE','TXT','allow');
    change('mixed record batch',[record,protectedRecords[0] ?? domain],'UPSERT','TXT','deny');
  } else {
    for (const [index,label] of createOnly.entries())
      for (const [phase,action] of Object.entries(recordChanges))
        change('reserved alias '+(index+1)+' '+phase,[label+'.'+domain],action,'CNAME',phase==='create'?'allow':'deny');
    change('unrelated child record',['unrelated.'+domain],'DELETE','TXT','deny');
    change('mixed record batch',[record,'unrelated.'+domain],'UPSERT','TXT','deny');
    change('nested child record',[prefix+'x.test.'+domain],'CREATE','TXT','deny');
  }
  change('certificate validation',['_validation.'+domain],'UPSERT','CNAME','deny');
  change('child delegation',[record],'CREATE','NS','deny');
}

export function gatewayProbes(probe,region,create,owned) {
  // API Gateway's management ARNs have an empty account component.
  const apis='arn:aws:apigateway:'+region+'::/apis';
  const api=apis+'/testapi001';
  probe('API v2 creation','apigateway:POST',apis,create);
  probe('API v2 update','apigateway:PATCH',api,owned);
  probe('API v2 routes','apigateway:POST',api+'/routes',owned);
  probe('API v2 deletion','apigateway:DELETE',api,owned);
  probe('untagged API v2 creation','apigateway:POST',apis,{},'deny');
  probe('unowned API v2 deletion','apigateway:DELETE',api,{},'deny');
}
