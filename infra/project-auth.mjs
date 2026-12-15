// Only verified public client outputs are copied to the employee workspace.
// The operator retains the user pool, social provider and any client secrets.
export function customerAuthEnvironment(settings,region,domain,sites) {
  if (settings===undefined) return {};
  const fields=['ClientId','LoginOrigin','Issuer','CallbackUrl','LogoutUrl','GoogleEnabled'];
  const reject=()=>{throw new Error('Supply only verified public Cognito client outputs for one delegated application hostname.');};
  if (!settings || typeof settings!=='object' || Object.keys(settings).length!==fields.length ||
      !fields.every(k=>Object.hasOwn(settings,k) && typeof settings[k]==='string')) reject();
  const {ClientId,LoginOrigin,Issuer,CallbackUrl,LogoutUrl,GoogleEnabled}=settings;
  const label=LogoutUrl.match(/^https:\/\/([a-z][a-z0-9-]{0,62})\./)?.[1];
  const prefix=LoginOrigin.match(/^https:\/\/([a-z0-9][a-z0-9-]{0,62})\./)?.[1];
  const pool=Issuer.split('/').at(-1);
  if (!domain || !label || label.endsWith('-') || !prefix || prefix.endsWith('-') ||
    (sites && !sites.some(site=>site.host===label)) ||
    LogoutUrl!=='https://'+label+'.'+domain+'/' || CallbackUrl!==LogoutUrl+'auth/callback' ||
    !/^[a-z0-9]{1,128}$/i.test(ClientId) || !['true','false'].includes(GoogleEnabled) ||
    !pool.startsWith(region+'_') || !/^[a-z0-9]{1,55}$/i.test(pool.slice(region.length+1)) ||
    Issuer!=='https://cognito-idp.'+region+'.amazonaws.com/'+pool ||
    LoginOrigin!=='https://'+prefix+'.auth.'+region+'.amazoncognito.com') reject();
  return {PEROTTINO_PROJECT_CUSTOMER_AUTH:JSON.stringify(Object.fromEntries(fields.map(k=>[k,settings[k]])))};
}
