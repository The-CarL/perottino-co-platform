import { eventRows } from './company-events.mjs';
import { fileRequest } from './company-files.mjs';
import { paymentDecisionInput, paymentIdFormat } from './payment-request-input.mjs';
import { insist, stableId } from './project-source.mjs';

const requests = 'payment:requests';
const employeeRequests = actor => 'payment:employee#' + actor;
const decisions = { 'payment.approve': 'approved', 'payment.decline': 'declined', 'payment.revoke': 'revoked' };
const fields = {
  'payment.request': ['projectId', 'reason'], 'payment.list': ['limit', 'after'],
  'payment.get': ['paymentId'], 'payment.setup': ['paymentId'], 'payment.shared': [],
  'payment.approve': ['paymentId'], 'payment.decline': ['paymentId'], 'payment.revoke': ['paymentId'],
};
const clean = ({pk, sk, version, ...value}) => value;

export function createPayments({records, projects, slots}) {
  async function request(actor,input) {
    insist(actor !== 'owner',403,'Payment method requests must come from an employee.');
    const {requestId, ...details}=input;
    const {reason,projectId=null}=paymentDecisionInput('payment.request',details);
    if (projectId !== null) {
      await projects.execute(actor,'project.get',{projectId});
    }
    const id = stableId('pm',actor,fileRequest(requestId));
    const row = {id,employeeId:actor,projectId,reason,status:'requested',createdAt:new Date().toISOString()};
    const changes = [
      {pk:requests,sk:id,expect:null,value:row},
      {pk:employeeRequests(actor),sk:id,expect:null,value:{id}},
      ...eventRows('payment.requested',{actor,resourceId:id,projectId,employeeId:actor,status:row.status},id),
    ];
    if (await records.transact(changes)) return {request:row};
    const previous = await records.get(requests,id);
    insist(previous?.reason===reason && previous.projectId===projectId,409,'Payment request ID already used.');
    return {request:clean(previous)};
  }

  async function execute(actor,op,input) {
    const allowed = Object.hasOwn(fields,op) && fields[op];
    insist(allowed,404,'Unknown payment operation.');
    insist(Object.keys(input).every(key => (key==='requestId' && op!=='payment.shared') || allowed.includes(key)),400,'Unsupported payment request field.');
    const owner = actor==='owner';
    if (op==='payment.request') return request(actor,input);
    if (op==='payment.list') {
      const limit=input.limit ?? 40;
      insist(Number.isInteger(limit) && limit>=1 && limit<=100 && (input.after===undefined || paymentIdFormat.test(input.after)),400,'Invalid payment request page.');
      const batch=await records.list(owner ? requests : employeeRequests(actor),{limit,after:input.after});
      const rows=owner ? batch.items : await Promise.all(batch.items.map(r=>records.get(requests,r.id)));
      return {requests:rows.map(clean),...(batch.next && {next:batch.next})};
    }

    if (op!=='payment.get') insist(owner,403,'Owner access required.');
    if (op==='payment.shared') {
      try { return {method:await slots.shared()}; }
      catch { return {method:{state:'unavailable'}}; }
    }
    const id = input.paymentId;
    insist(typeof id==='string' && paymentIdFormat.test(id),400,'Invalid payment request ID.');
    const row = await records.get(requests,id);
    insist(row && (owner || row.employeeId===actor),404,'Payment request not found.');
    if (op==='payment.get' || op==='payment.setup') {
      if (row.status!=='approved') {
        insist(op==='payment.get',409,'Approve the request before setting up a payment method.');
        return {request:clean(row)};
      }
      let enrollment;
      if (op==='payment.setup') {
        insist(slots,503,'Payment method enrollment is unavailable.');
        enrollment=await slots.prepare(row);
      } else {
        try { enrollment=slots ? await slots.describe(row) : {state:'unavailable'}; }
        catch { enrollment={state:'unavailable'}; }
      }
      // Revocation wins if it occurs while provider metadata is being read or initialized.
      const latest = await records.get(requests,id);
      if (latest.status!=='approved') return {request:clean(latest)};
      return {request:clean(latest),enrollment:owner ? enrollment : {state:enrollment.state,reference:id}};
    }

    const status = decisions[op];
    const requestId = fileRequest(input.requestId);
    const receiptKey = stableId('decision',actor,requestId);
    const previous = await records.get('payment:decisions',receiptKey);
    if (previous) {
      insist(previous.id===id && previous.status===status,409,'Payment decision request ID already used.');
      return {request:clean(row)};
    }
    insist(row.status===(op==='payment.revoke' ? 'approved' : 'requested'),409,'The payment request already has a different decision.');
    const next={...clean(row),status,updatedAt:new Date().toISOString()};
    const changes=[
      {pk:requests,sk:id,expect:row.version,value:next},
      {pk:'payment:decisions',sk:receiptKey,expect:null,value:{id,status}},
      ...eventRows('payment.'+status,{actor,employeeId:row.employeeId,projectId:row.projectId,resourceId:id,status},receiptKey),
    ];
    if (await records.transact(changes)) return {request:next};
    const replay=await records.get('payment:decisions',receiptKey);
    insist(replay?.id===id && replay.status===status,409,'The payment request changed. Refresh its status.');
    return {request:clean(await records.get(requests,id))};
  }
  return {execute};
}
