// Commissioning a successor after workforce retirement starts a new run. Deployments,
// task generations and pause/resume change independently of that identity.
export async function currentCompanyRun(store) {
  const id = store.ceoId ? await store.ceoId() : 'ceo';
  if (!id) return null;
  const chief = await store.employee(id);
  if (!chief || chief.desiredState === 'fired') return null;
  return {id, startedAt: id === 'ceo' ? null : chief.createdAt ?? null, indexedWork:chief.workIndexVersion === 1};
}

export function inCompanyRun(run, createdAt, runId) {
  if (!run) return false;
  if (runId != null) return runId === run.id;
  // Bootstrap predates timestamped appointments. Successors always have an ISO
  // creation time; use it to classify rows written before run IDs were recorded.
  if (!run.startedAt) return run.id === 'ceo';
  return typeof createdAt === 'string' && createdAt >= run.startedAt;
}
