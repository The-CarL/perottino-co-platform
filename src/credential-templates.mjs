// Public setup examples only. Never put credentials in this module.
export const checkoutTemplate = Object.freeze({
  type:'card',cardholderName:'',cardNumber:'',expiryMonth:'',expiryYear:'',billingPostalCode:'',billingCountry:'',
});
export const tokenTemplate = Object.freeze({type:'token',provider:'',token:''});
export const writerTemplate = 'REPLACE_WITH_GITHUB_PAT';

// These stable Secrets Manager version IDs make retries idempotent and let
// metadata-only checks recognize a template even after its stage is removed.
export const checkoutTemplateId = '29e136ab-1ba8-45b3-a699-3ec22be77d0d';
export const writerTemplateId = '57147399-7f43-411a-af10-4882d1a7b5d4';
export const templateStage = 'PEROTTINO_TEMPLATE';
