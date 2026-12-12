import {browserSessionSeconds} from './browser.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {eventRows} from './company-events.mjs';
import {spanAttributes} from './telemetry.mjs';

const digest=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex');
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const id=(v)=>typeof v==='string'&&/^[\w.-]{1,160}$/.test(v);
const write=(pk,sk,row,value)=>({pk,sk,expect:row?.version??null,value});
const clean=({pk,sk,version,...data})=>data;
const ttl=browserSessionSeconds.interactive*1000;
const keys=new Set(['Enter','Tab','Escape','Backspace','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown']);
function origin(raw) {
  let u;try {u=new URL(raw);}catch{fail(400,'Invalid browser origin.');}
  if(u.protocol!=='https:'||u.username||u.password||u.origin!==raw) fail(400,'Supply a complete HTTPS origin.');
  return u.origin;
}
const profileKey=id=>'profile#'+id;
const seatKey=id=>'employee#'+id;
function summary(s,now) {
  return {id:s.id,employeeId:s.employeeId,profileId:s.profileId,controller:s.controller,
    takeoverPath:'/chat#browsers?sessionId='+encodeURIComponent(s.id),
    status:s.expiresAt<=now && !['failed','stopped'].includes(s.status)?'expired':s.status,expiresAt:s.expiresAt};
}

export function createManagedBrowser({records,employee,ceoId=()=>'ceo',provider,profiles=[],files,now=Date.now}) {
  const pk='browser-sessions',locks='browser-locks';
  function audit(kind,actor,employeeId,{sessionId,profileId,status},key) {
    // Profile names can identify a customer or service. Only correlate their
    // opaque fingerprint. Never pass browser input, URLs or provider references.
    const ids={...(sessionId && {browserSessionId:sessionId}),
      ...(profileId && {browserProfileId:'bp-'+digest(profileId).slice(0,32)})};
    spanAttributes(ids);
    return eventRows(kind,{actor,employeeId,status,...ids},key);
  }
  async function reconcileExpiry(row) {
    if(!row||row.expiresAt>now()||row.busyUntil>now()||!['active','starting'].includes(row.status))return row;
    if(await records.transact([write(pk,row.id,row,{...clean(row),status:'expired'}),
      ...audit('browser.expired','system',row.employeeId,{sessionId:row.id,profileId:row.profileId,status:'expired'},row.id)]))
      return {...row,status:'expired'};
    return records.get(pk,row.id);
  }
  const catalog=new Map(profiles.map(p=>{
    if(typeof p.id!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(p.id))fail(400,'Invalid configured browser profile.');
    return [p.id,{id:p.id,label:p.label??p.id,origins:(p.origins??[]).map(origin)}];
  }));
  async function person(actor,requested) {
    const target=requested??(actor==='owner'?await ceoId():actor);
    if(actor!=='owner' && target!==actor) fail(403,'Private employee browser.');
    if(!id(target) || !await employee(target)) fail(404,'Employee not found.');
    return target;
  }
  const lockNamesFor=({employeeId,profileId})=>[seatKey(employeeId),...(profileId?[profileKey(profileId)]:[])];
  async function unlock(row) {
    const changes=[];
    for(const name of lockNamesFor(row)) {
      const lock=await records.get(locks,name);
      if(lock?.sessionId===row.id)changes.push(write(locks,name,lock,null));
    }
    return changes;
  }
  async function finishFailedStart(row,actor,receipt=[]) {
    const {busyUntil,busyId,cancelling,providerId,...rest}=clean(row);
    if(!await records.transact([write(pk,row.id,row,{...rest,status:'failed'}),...await unlock(row),...receipt,
      ...audit('browser.start_failed',actor,row.employeeId,{sessionId:row.id,profileId:row.profileId,status:'failed'},row.id)]))
      fail(409,'Browser start changed. Check the current session.');
  }
  // A timeout can follow a successful remote allocation. A different request
  // must not take either lock until the original provider session is closed.
  async function cancelStart(row,actor,receipt) {
    if(row.busyUntil>now() || !provider.discardStart)fail(409,'Browser start pending. Retry the original request.');
    if(!row.providerId && row.profileId &&
        (await records.get('browser-grants#'+row.employeeId,row.profileId))?.version!==row.grantVersion)
      fail(409,'Profile grant changed. Wait for the previous start to expire.');
    const busyId=randomUUID();
    if(!await records.transact([write(pk,row.id,row,{...clean(row),cancelling:true,busyId,busyUntil:now()+60_000})]))
      fail(409,'Browser start changed. Check the current session.');
    const held=await records.get(pk,row.id);
    if(held.busyId!==busyId)fail(409,'Browser cleanup changed. Check the current session.');
    try {await provider.discardStart(held);}
    catch {
      // Keep both locks if the provider still cannot confirm cleanup.
      await records.transact([write(pk,row.id,held,{...clean(held),busyUntil:0})]);
      fail(409,'Browser start still uncertain. Retry cleanup.');
    }
    await finishFailedStart(held,actor,receipt);
  }
  async function execute(actor,op,input={}) {
    if(op==='browser.list') {
      const all=actor==='owner'&&input.employeeId==null;
      const employeeId=all?null:await person(actor,input.employeeId);
      const page=await records.list(all?'browser-catalog':'browser-list#'+employeeId,{limit:40});
      const sessions=await Promise.all(page.items.map(async x=>reconcileExpiry(await records.get(pk,x.id))));
      const grants=await records.list(all?'browser-grants-catalog':'browser-grants#'+employeeId,{limit:100});
      return {sessions:sessions.filter(Boolean).map(s=>summary(s,now())),profiles:grants.items.filter(g=>catalog.has(g.id)).map(clean),
        ...(actor==='owner'&&{catalog:[...catalog.values()]})};
    }
    if(!['browser.frame','browser.read','browser.view'].includes(op)&&!id(input.requestId)) fail(400,'Supply a unique browser requestId.');
    if(['browser.profile.grant','browser.profile.revoke'].includes(op)) {
      if(actor!=='owner') fail(403,'Only the owner grants browser profiles.');
      const employeeId=await person(actor,input.employeeId),p=catalog.get(input.profileId);
      if(!p?.origins.length)fail(400,'Select a configured browser profile.');
      const grantPk='browser-grants#'+employeeId,prior=await records.get(grantPk,p.id);
      const allowed=(input.allowedOrigins??p.origins).map(origin);
      if(!allowed.length || allowed.some(o=>!p.origins.includes(o)))fail(403,'Profile origin outside configured policy.');
      const key='profile-change#'+input.requestId,receipt=await records.get('browser-controls',key);
      const signature=digest(op,employeeId,p.id,[...allowed].sort());
      if(receipt){if(receipt.signature!==signature)fail(409,'Request already used.');return {ok:true};}
      const value=op.endsWith('revoke')?null:{id:p.id,employeeId,label:p.label,allowedOrigins:allowed};
      const indexKey=employeeId+'#'+p.id;
      const index=await records.get('browser-grants-catalog',indexKey);
      if(!await records.transact([write(grantPk,p.id,prior,value),write('browser-grants-catalog',indexKey,index,value),write('browser-controls',key,null,{signature}),
        ...audit(op==='browser.profile.grant'?'browser.profile.granted':'browser.profile.revoked',actor,employeeId,
          {profileId:p.id,status:value?'granted':'revoked'},input.requestId)]))fail(409,'Grant changed.');
      return {ok:true};
    }
    if(op==='browser.start') {
      const employeeId=await person(actor,input.employeeId),profileId=input.profileId??null;
      const sessionId='bs-'+digest(actor,input.requestId).slice(0,32);
      const signature=digest(employeeId,profileId,input.url??null);
      let row=await reconcileExpiry(await records.get(pk,sessionId));
      if(row && row.signature!==signature)fail(409,'Browser request already used.');
      let origins,grantVersion;
      if(profileId) {
        const grant=await records.get('browser-grants#'+employeeId,profileId);
        if(!grant||!catalog.has(profileId))fail(403,'Profile not granted.');
        grantVersion=grant.version;
        origins=grant.allowedOrigins.filter(o=>catalog.get(profileId).origins.includes(o));
        if(!origins.length)fail(403,'Profile has no enabled origins.');
      }
      if(input.url)await provider.validate(input.url,origins);
      const firstAttempt=!row,busyId=randomUUID();
      if(firstAttempt) {
        const at=now(),expiresAt=at+ttl;
        const s={id:sessionId,employeeId,profileId,origins:origins??[],...(grantVersion && {grantVersion}),expiresAt,controller:'agent',status:'starting',signature,busyId,busyUntil:at+60_000};
        const lockNames=lockNamesFor(s);
        const held=await Promise.all(lockNames.map(k=>records.get(locks,k)));
        const released=new Set();
        for(const [i,lock] of held.entries()) {
          if(!lock)continue;
          if(released.has(lock.sessionId)){held[i]=null;continue;}
          const previous=await reconcileExpiry(await records.get(pk,lock.sessionId));
          if(lock.expiresAt<=at)continue;
          if(previous?.status!=='starting' || previous.employeeId!==employeeId || at<previous.expiresAt-ttl+30_000)
            fail(409,'An employee or profile session is already open.');
          await cancelStart(previous,actor);
          released.add(lock.sessionId);
          held[i]=null;
        }
        const changes=lockNames.map((k,i)=>write(locks,k,held[i],{sessionId,expiresAt}));
        const creation=[write(pk,sessionId,null,s),write('browser-list#'+employeeId,String(1e14-at)+sessionId,null,{id:sessionId}),write('browser-catalog',String(1e14-at)+sessionId,null,{id:sessionId}),...changes];
        if(!await records.transact(creation))
          fail(409,'Session start raced another request. Retry.');
        row=await records.get(pk,sessionId);
      }
      if(row.status==='failed')fail(409,'Browser start failed. Use a new request.');
      if(row.status==='starting'&&row.expiresAt>now()) {
        if(row.grantVersion!==grantVersion)fail(403,'The profile grant changed. Start a new session.');
        if(!firstAttempt) {
          if(row.cancelling || row.busyUntil>now())fail(409,'Session start is being reconciled. Retry.');
          if(row.expiresAt<=now()+60_000)fail(409,'Session start is expiring. Use a new request.');
          // A replay after a lost response must own the reservation before contacting the provider.
          if(!await records.transact([write(pk,row.id,row,{...clean(row),busyId,busyUntil:now()+60_000})]))
            fail(409,'Browser start changed. Check the current session.');
          row=await records.get(pk,row.id);
        }
        const held=row;
        if(held.busyId!==busyId)fail(409,'Browser start changed. Check the current session.');
        let providerId;
        try {
          providerId=await provider.start({...held,url:input.url,origins});
          if(!providerId)throw new Error('Browser provider did not confirm the session.');
        } catch(error) {
          const rejected=error.startRejected || [400,401,403,404,422,429].includes(error.status);
          if(error.startStopped || (firstAttempt && rejected)) {
            await finishFailedStart(held,actor);
            fail(409,'Browser start failed. Use a new request.');
          }
          await records.transact([write(pk,row.id,held,{...clean(held),busyUntil:0,
            ...(error.pendingStop && {providerId:error.pendingStop,cancelling:true})})]);
          throw error;
        }
        const {busyUntil,busyId:claim,...session}=clean(held);
        if(!await records.transact([write(pk,row.id,held,{...session,providerId,status:'active'}),
          ...audit('browser.started',actor,employeeId,{sessionId,profileId,status:'active'},sessionId)]))
          fail(409,'Session start could not be confirmed. Retry the same request.');
        row=await records.get(pk,sessionId);
      }
      return {session:summary(row,now())};
    }
    if(!id(input.sessionId)) fail(400,'Invalid browser session.');
    const stored=await records.get(pk,input.sessionId);
    if(!stored||actor!=='owner'&&actor!==stored.employeeId)fail(404,'Browser session not found.');
    const row=await reconcileExpiry(stored);
    if(op==='browser.view')return {session:summary(row,now()),path:summary(row,now()).takeoverPath};
    if(op==='browser.frame'&&actor!=='owner')fail(403,'Owner view required.');
    let origins;
    if(row.profileId && op!=='browser.stop') {
      const grant=await records.get('browser-grants#'+row.employeeId,row.profileId);
      if(grant?.version!==row.grantVersion)fail(403,'The profile grant changed. Start a new session.');
      origins=(grant?.allowedOrigins??[]).filter(o=>row.origins.includes(o)&&catalog.get(row.profileId)?.origins.includes(o));
      if(!origins.length)fail(403,'The profile grant has been revoked.');
    }
    const mutation=!['browser.frame','browser.read'].includes(op);
    const receiptPk='browser-actions#'+row.id;
    const signature=digest(op,actor,input.kind??null,input.url??null,input.path??null,input.key??null,input.x??null,input.y??null,Boolean(input.saveProfile));
    if(mutation){
      const old=await records.get(receiptPk,input.requestId);
      if(old){if(old.signature!==signature)fail(409,'Browser request already used.');
        if(!old.done)fail(409,'Browser action outcome is uncertain. Refresh before issuing another input.');
        return {ok:true,session:summary(row,now()),...(old.file&&{file:old.file})};}
    }
    if(op==='browser.stop' && row.status==='starting') {
      if(input.saveProfile)fail(409,'A starting session cannot save a profile.');
      await cancelStart(row,actor,[write(receiptPk,input.requestId,null,{signature,done:true})]);
      return {ok:true,session:summary({...row,status:'failed'},now())};
    }
    if(row.status!=='active'||row.expiresAt<=now())fail(409,'Browser session is not active.');
    if(['browser.takeover','browser.release'].includes(op) && actor!=='owner')fail(403,'Owner control required.');
    if(['browser.read','browser.input','browser.navigate','browser.stop','browser.download','browser.screenshot'].includes(op) &&
        !(actor==='owner'&&op==='browser.stop') && ((actor==='owner')!==(row.controller==='owner'))) fail(409,'Browser is controlled by another operator.');
    if(row.busyUntil>now())fail(409,'A browser action is in progress. Retry.');
    if(op==='browser.input') {
      const valid=input.kind==='click'?Number.isInteger(input.x)&&Number.isInteger(input.y)&&input.x>=0&&input.y>=0&&input.x<1280&&input.y<800
        :input.kind==='type'?typeof input.text==='string'&&input.text.length<=2000:input.kind==='key'&&keys.has(input.key);
      if(!valid)fail(400,'Invalid input for this browser.');
    }
    if(op==='browser.navigate'||op==='browser.download')await provider.validate(input.url,origins);
    if(op==='browser.frame'||op==='browser.read') {
      const result=await provider.action(row.providerId,op,{},origins);
      const latest=await records.get(pk,row.id);
      if(latest.status!=='active'||latest.controller!==row.controller)fail(409,'Browser control changed.');
      if(row.profileId && (await records.get('browser-grants#'+row.employeeId,row.profileId))?.version!==row.grantVersion)
        fail(403,'The profile grant changed. Start a new session.');
      return {...result,controller:row.controller};
    }
    if(!['browser.takeover','browser.release','browser.stop','browser.input','browser.navigate','browser.download','browser.screenshot'].includes(op))fail(404,'Unknown browser operation.');
    const busyId=randomUUID();
    if(!await records.transact([write(pk,row.id,row,{...clean(row),busyId,busyUntil:now()+45_000}),write(receiptPk,input.requestId,null,{signature,done:false})]))
      fail(409,'Browser control changed.');
    let stopped=false,success=false,saved;
    try {
      if(op==='browser.stop') {
        if(input.saveProfile && row.profileId) {
          if(actor!=='owner')fail(403,'Only the owner may publish authenticated profile state.');
          const grant=await records.get('browser-grants#'+row.employeeId,row.profileId);
          if(!grant||grant.version!==row.grantVersion||!catalog.has(row.profileId))fail(403,'Profile grant has been revoked.');
          await provider.save(row.providerId,row.profileId,input.requestId);
        }
        await provider.stop(row.providerId);stopped=true;
      } else if(['browser.screenshot','browser.download'].includes(op)) {
        if(!files)fail(503,'File storage unavailable.');
        // A signed-in profile can show private documents. Only its owner may
        // explicitly publish pixels or imported documents to company-wide files.
        if(row.profileId && actor!=='owner')fail(403,'Owner is required to publish authenticated profile data.');
        const blob=await provider.action(row.providerId,op,input,origins);
        const requestId=digest(row.id,input.requestId),bytes=Buffer.from(blob.contentBase64,'base64');
        if(bytes.length>512*1024)fail(400,'Evidence exceeds the import limit.');
        if(bytes.length<=60*1024) {
          saved=(await files.execute(actor,'files.write',{path:input.path,contentBase64:blob.contentBase64,requestId})).file;
        } else {
          const parts=[];
          for(let offset=0;offset<bytes.length;offset+=60*1024) {
            const {sha256}=await files.execute(actor,'files.part',{contentBase64:bytes.subarray(offset,offset+60*1024).toString('base64')});
            parts.push(sha256);
          }
          saved=(await files.execute(actor,'files.commit',{path:input.path,parts,requestId})).file;
        }
      } else if(['browser.input','browser.navigate'].includes(op))await provider.action(row.providerId,op,input,origins);
      success=true;
    } finally {
      const [locked,action]=await Promise.all([records.get(pk,row.id),records.get(receiptPk,input.requestId)]);
      if(locked.busyId!==busyId)fail(409,'Browser lease expired while operating.');
      const next={...clean(locked)};delete next.busyId;delete next.busyUntil;
      if(op==='browser.takeover')next.controller='owner';
      if(op==='browser.release')next.controller='agent';
      if(stopped)next.status='stopped';
      const changes=[write(pk,row.id,locked,next)];
      const kind=stopped?'browser.stopped':op==='browser.takeover'?'browser.taken_over':op==='browser.release'?'browser.handed_back':null;
      if(success && kind)changes.push(...audit(kind,actor,row.employeeId,{sessionId:row.id,profileId:row.profileId,
        status:stopped?'stopped':next.controller},digest(row.id,input.requestId)));
      // A failed input may already have reached the page. Keep the receipt
      // ambiguous instead of replaying a click or password submission.
      if(stopped||op!=='browser.stop'&&success)changes.push(write(receiptPk,input.requestId,action,{signature,done:true,...(saved&&{file:saved})}));
      if(stopped)changes.push(...await unlock(row));
      if(!await records.transact(changes))fail(409,'Browser action could not be confirmed.');
    }
    return {ok:true,session:summary(await records.get(pk,row.id),now()),...(saved&&{file:saved})};
  }
  return {execute};
}
