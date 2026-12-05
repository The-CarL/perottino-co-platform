import { insist, projectFormat } from './project-source.mjs';

export const paymentIdFormat = /^pm-[a-f0-9]{32}$/;

function businessReason(value) {
  insist(typeof value === 'string' && value.trim().length >= 4 && value.length <= 500 &&
    !/[\x00-\x1f\x7f]/.test(value),400,'Describe the business need in 4–500 characters.');
  // Reasons are visible to the owner and requester. Reject common pasted payment details.
  insist(!/(?:\d[ -]?){13,19}|\b(?:cvc2?|cvv2?|security code)\W*\d{3,4}\b|-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk|rk)_(?:test|live)_\w+/i.test(value),
    400,'Provide a business reason only. Enter payment credentials directly in Secrets Manager.');
  return value.trim();
}

// Applied at both model and journal boundaries before a payment decision becomes durable.
export function paymentDecisionInput(op, input) {
  const fields = { 'payment.request': ['reason','projectId'], 'payment.get': ['paymentId'], 'payment.list': ['after'] };
  insist(Object.hasOwn(fields,op) && input && typeof input==='object' && !Array.isArray(input) &&
    Object.keys(input).every(key=>fields[op].includes(key)),400,'Invalid payment decision fields.');
  if (op==='payment.request') {
    const reason=businessReason(input.reason);
    insist(input.projectId==null || (typeof input.projectId==='string' && projectFormat.test(input.projectId)),400,'Invalid project ID.');
    return {reason,...(input.projectId!=null && {projectId:input.projectId})};
  }
  if (op==='payment.get') {
    insist(typeof input.paymentId==='string' && paymentIdFormat.test(input.paymentId),400,'Invalid payment request ID.');
    return {paymentId:input.paymentId};
  }
  insist(input.after==null || (typeof input.after==='string' && paymentIdFormat.test(input.after)),400,'Invalid payment request page.');
  return input.after==null ? {} : {after:input.after};
}
