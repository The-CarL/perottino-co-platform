import {isExternalMail} from './company-capabilities.mjs';
import {checkCompanyDecision} from './company-decisions.mjs';

// Resolve the shorthand before checking receipts. Both the shorthand and an
// explicit send then use the same journal entry and the same delivery route.
export function replyAction(ctx,text) {
  const {kind,conversation,message}=ctx;
  let choice;
  if (kind==='mail' && message.canReply && !isExternalMail(ctx)) {
    choice={op:'mail.reply',input:{threadId:message.threadId,messageId:message.messageId,text}};
  } else if (kind==='message' && conversation.type==='dm') {
    choice={op:'dm.send',input:{peerId:message.senderId,replyTo:message.id,text}};
  } else if (kind==='message' && conversation.type==='group') {
    const responders=message.senderId==='owner' ? [] : [message.senderId];
    choice={op:'group.send',input:{conversationId:conversation.id,replyTo:message.id,text,responders}};
  } else {
    throw new Error('No reply route for this delivery.');
  }
  return checkCompanyDecision(choice,{eventDriven:true});
}
