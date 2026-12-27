const types=['dm','group','mail'];
const limit=10;
function fail(status,message) { throw Object.assign(new Error(message),{status}); }
export function inboxChannels({channels=types}) {
  if (!Array.isArray(channels) || channels.length>types.length ||
      channels.some(channel=>!types.includes(channel)) || new Set(channels).size!==channels.length)
    fail(400,'Invalid inbox channels.');
  return channels;
}

export function residentInbox({conversations,mail,records}) {
  // Read only queues addressed to this employee. Do not fetch message bodies,
  // acknowledge notifications, claim work or tie inbox awareness to inference.
  async function peek(actor,channels=types,managerId) {
    const chat=channels.filter(channel=>channel!=='mail');
    const pending=[];
    if (chat.length) pending.push({channels:chat,read:conversations.peek(actor,chat,limit,managerId)});
    if (channels.includes('mail')) pending.push({channels:['mail'],read:mail.peek(actor,limit,managerId)});
    const result={unread:{dm:0,group:0,mail:0},messages:[],more:false,urgent:false,unavailable:[]};
    const pages=await Promise.allSettled(pending.map(item=>item.read));
    for (const [index,page] of pages.entries()) {
      if (page.status==='rejected') {
        if (page.reason?.code==='MANAGER_DENIED' || [401,403].includes(page.reason?.status)) throw page.reason;
        result.unavailable.push(...pending[index].channels);
        continue;
      }
      result.more ||= page.value.more;
      for (const item of page.value.messages) {
        if (result.unread[item.channel]>=limit) { result.more=true; continue; }
        result.unread[item.channel]++;
        result.urgent ||= item.urgent;
        result.messages.push(item);
      }
    }
    result.messages.sort((a,b)=>a.at.localeCompare(b.at) || a.messageId.localeCompare(b.messageId));
    return result;
  }

  // The delivery record and the agenda jointly fence the turn. Extend both or
  // neither, without advancing the user's agenda revision or minting a new token.
  async function renew(actor,{id,source,leaseMs=300000}) {
    if (typeof id!=='string' || !/^[a-f0-9]{64}$/.test(id) || !['chat','mail'].includes(source?.channel) ||
        typeof source.token!=='string' || !Number.isSafeInteger(leaseMs) || leaseMs<1000 || leaseMs>300000)
      fail(400,'Invalid delivery renewal.');
    const row=await records.get('agenda#'+actor,'current');
    if (!row?.activeTurn || row.activeTurnId!==id || row.activeLease?.token!==source.token ||
        Object.entries(row.activeTurn).some(([key,value])=>source[key]!==value) || !(row.activeLease.expiresAt>Date.now()))
      fail(409,'The delivery lease is no longer current.');
    const {pk,sk,version,...current}=row;
    const expiresAt=Math.max(row.activeLease.expiresAt,Date.now()+leaseMs);
    const store=source.channel==='chat'?conversations:mail;
    const delivery=await store.renewal(actor,row.activeTurn,source.token,expiresAt);
    const agenda={pk,sk,expect:version,value:{...current,activeLease:{token:source.token,expiresAt}}};
    if (row.activeLease.expiresAt<=Date.now()) fail(409,'Delivery lease expired.');
    try {
      if (await records.transact([delivery,agenda])) return {expiresAt};
    } catch (error) {
      if (error.code==='MANAGER_DENIED' || [401,403].includes(error.status)) throw error;
      // A transport timeout can follow a successful conditional commit.
      // The token is unchanged, so verify the new deadline on both records.
      const [held,pinned]=await Promise.all([records.get(delivery.pk,delivery.sk),records.get(pk,sk)]);
      if (held?.token===source.token && (held.until ?? held.expiresAt)===expiresAt && expiresAt>Date.now() &&
          pinned?.activeTurnId===id && pinned.activeLease?.token===source.token && pinned.activeLease.expiresAt===expiresAt)
        return {expiresAt};
      throw error;
    }
    fail(409,'The active turn changed during renewal.');
  }
  return {peek,renew};
}

// Select a small number of recent notices per sender and channel. Leave
// space for older work even when every message came from the same manager.
// Sender priority is a scheduling hint. It grants no additional authority.
export function directionsFirst(rows,managerId) {
  const promoted=[], counts=new Map();
  for (let i=rows.length-1;i>=0;i--) {
    const row=rows[i], {urgent,senderId,channel}=row.notice ?? row;
    const kind=urgent || senderId==='owner' ? 'owner' : managerId && senderId===managerId ? 'manager' : null;
    if (!kind) continue;
    const key=kind+'/'+channel;
    if ((counts.get(key) ?? 0)>=2) continue;
    counts.set(key,(counts.get(key) ?? 0)+1);
    promoted.push(row);
  }
  return promoted.length ? [...promoted,...rows.filter(row=>!promoted.includes(row))] : rows;
}
