// Preserve only opaque action references through the hosted API, employee
// broker and local HTTP adapter. Never forward provider exceptions or inputs.
export function browserOutcome(value) {
  const {code,actionId,sessionId}=value;
  if (!['BROWSER_ACTION_UNCERTAIN','BROWSER_ACTION_REJECTED'].includes(code)) return {};
  const valid=id=>typeof id==='string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(id);
  return {code,outcome:code==='BROWSER_ACTION_UNCERTAIN'?'unknown':'rejected',
    ...(valid(actionId) && {actionId}),...(valid(sessionId) && {sessionId})};
}
