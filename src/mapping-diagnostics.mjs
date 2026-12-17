// Provider messages can contain credentials or infrastructure identifiers.
export const mappingDiagnostics = Object.freeze({
  MAPPING_INPUT: 'Use prefixed queue and functionName. Supply enabled and batchSize for create or update, commit, branch and author for create, and the current mappingId for update or delete.',
  MAPPING_ENDPOINT: 'Verify both ownership tags, the function state and its application Lambda execution role.',
  MAPPING_CONFLICT: 'Inspect the current SQS and Lambda pair. Verify the mapping identity, ownership and status before changing it.',
  MAPPING_READ: 'The mapping or its endpoints could not be checked. No change was submitted.',
  MAPPING_DENIED: 'AWS denied the mapping operation or a prerequisite read. Verify the application role and resource ownership.',
  MAPPING_REJECTED: 'Lambda rejected the request. Inspect the mapping, check the queue visibility timeout and verify the execution role can poll it.',
  MAPPING_UNKNOWN: 'The write may have succeeded. Use application.mapping with operation inspect for this pair before deciding whether to retry.',
});
