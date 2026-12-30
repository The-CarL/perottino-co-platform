import { insist, reviewSpec } from './project-source.mjs';

// Never include internal notes in the request to GitHub. Public findings are
// selected from fixed labels, including when a publication is retried.
export function publicFindings(value,decision) {
  if (value === undefined) return {};
  const labels = typeof value === 'string' && value.length <= 160 ? value.split(',').map(s=>s.trim()) : [];
  const allowed = ['tests-passed','tests-failed','missing-tests','accessibility','correctness','reliability','documentation'];
  insist(labels.length && labels.every(label=>allowed.includes(label)) && new Set(labels).size === labels.length &&
    !(labels.includes('tests-failed') && (decision === 'approve' || labels.includes('tests-passed'))),
  400,'Choose distinct public review labels from '+allowed.join(', ')+'. Failed tests cannot accompany a pass or approval.');
  return {publicSummary:labels.join(',')};
}

export function publicationSpec(value) {
  return {...reviewSpec(value),...publicFindings(value.publicSummary,value.decision)};
}
