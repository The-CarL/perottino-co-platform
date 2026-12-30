// An employee tag must never let a second Allow bypass these services' project
// names. Resource-free discovery still works.
const reserved = {
  ecr:'repository/',dynamodb:'table/',sqs:'',kinesis:'stream/',s3vectors:'bucket/',
};

export function namespaceGuards({account,region,prefix}) {
  return Object.entries(reserved).map(([service,path])=>({
    Effect:'Deny',Action:service+':*',
    NotResource:'arn:aws:'+service+':'+region+':'+account+':'+path+prefix+'*',
    // Discovery and GetAuthorizationToken authorize against * without a resource tag.
    Condition:{Null:{'aws:ResourceTag/factory:s':'false'}},
  }));
}


// A single exclusion per key covers removal and case variants on every service.
export function ownershipKeyGuards({tags}) {
  return Object.keys(tags).map(k=>({Effect:'Deny',Action:'*',Resource:'*',Condition:{
    'ForAnyValue:StringEqualsIgnoreCase':{'aws:TagKeys':k},
    Null:{['aws:RequestTag/'+k]:'true'},
  }}));
}
