import { validBedrockId } from './bedrock-models.mjs';

// Provisional assessment assumptions. Apply only to the exact profile at read
// time so updating a price never requires rewriting or estimating raw usage.
export const modelRateCard = Object.freeze({
  version:'pilot-v1', unit:'USD per million tokens', provisional:true,
  profiles:Object.freeze({'us.openai.gpt-6.2-sol':Object.freeze({input:2.20,cachedInput:0.11,output:11})}),
});

export function rateCardFor(modelIds,overrides,dynamic=false) {
  if(overrides===undefined)return modelRateCard;
  if(!overrides||typeof overrides!=='object'||Array.isArray(overrides))throw Error('Invalid model rates.');
  const profiles={...modelRateCard.profiles};
  for(const [id,rate] of Object.entries(overrides)) {
    if(!(dynamic ? validBedrockId(id) : modelIds.includes(id))||!rate||Object.keys(rate).length!==3||
      !['input','cachedInput','output'].every(k=>Number.isFinite(rate[k])&&rate[k]>=0&&rate[k]<=10000&&
        Math.abs(Math.round(rate[k]*100)-rate[k]*100)<1e-7))throw Error('Invalid model rate for '+id);
    profiles[id]={...rate};
  }
  return {...modelRateCard,version:'deployment estimate',profiles};
}
