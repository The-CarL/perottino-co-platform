export const maxCompanyEmployees = 100;

export function isValidEmployeeLimit(limit) {
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= maxCompanyEmployees;
}

export function reorgPeople(rows) {
  return rows.filter(person => ['active','paused'].includes(person.desiredState))
    .map(({id,managerId,name,handle,role,desiredState}) => ({id,managerId:managerId ?? null,name,handle,role,desiredState}));
}

// Each directory row may appear only once in a DynamoDB transaction. Combine
// the expected reporting line and state with the optional move for that row.
export function reorgProfiles(guards, moves) {
  const profiles = new Map();
  for (const {id,managerId,desiredState} of guards) {
    if (!id || !['active','paused'].includes(desiredState) || profiles.has(id)) return null;
    profiles.set(id, {id,managerId,desiredState});
  }
  for (const {employeeId,fromManagerId,toManagerId} of moves) {
    const row = profiles.get(employeeId);
    if (!row || row.toManagerId || !fromManagerId || row.managerId !== fromManagerId ||
        !profiles.has(toManagerId) || toManagerId === employeeId || toManagerId === fromManagerId) return null;
    row.toManagerId = toManagerId;
  }
  return profiles;
}

// Follow current reporting lines, including any transfers since hiring.
export function retirementTeam(rows, rootId, expectedEmployeeIds) {
  const reports = new Map(), current = new Set();
  for (const person of rows) {
    if (person.desiredState !== 'fired') current.add(person.id);
    if (!reports.has(person.managerId)) reports.set(person.managerId, []);
    reports.get(person.managerId).push(person.id);
  }
  const team = new Set([rootId]);
  for (const id of team) {
    for (const child of reports.get(id) ?? []) team.add(child);
  }
  const ids = [...team].filter(id => current.has(id));
  if (expectedEmployeeIds !== undefined) {
    if (!Array.isArray(expectedEmployeeIds) || expectedEmployeeIds.length > maxCompanyEmployees ||
        expectedEmployeeIds.some(id => typeof id !== 'string') || new Set(expectedEmployeeIds).size !== expectedEmployeeIds.length)
      throw Object.assign(new Error('Invalid team confirmation.'), {status:400});
    if (expectedEmployeeIds.length !== ids.length || ids.some(id => !expectedEmployeeIds.includes(id)))
      throw Object.assign(new Error('Team changed. Review the affected employees and try again.'), {status:409});
  }
  // Retire children before parents if the team needs two transactions.
  return ids.reverse();
}
