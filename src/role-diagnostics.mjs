// These static messages can cross the service boundary. Never relay provider text.
export const roleDiagnostics = Object.freeze({
  ROLE_OPERATION:'Set operation to ensure or delete.',
  ROLE_NAME:'Use a name of 1–40 lowercase letters, digits or dashes starting with a letter.',
  ROLE_SERVICE:'Choose service lambda, ecs, states or codebuild.',
  ROLE_ID:'For delete, use the roleId returned by ensure. Omit roleId on ensure.',
  ROLE_COMMIT:'Set commit to the full 40-character lowercase Git SHA from git rev-parse HEAD.',
  ROLE_BRANCH:'Set branch to the projects branch name using letters, digits, dot, underscore, slash or dash, up to 256 characters.',
  ROLE_AUTHOR:'Set author to the Git display name from git log -1 --format=%an. Omit the email address. Use letters, digits, spaces, dot, underscore or dash.',
  ROLE_DENIED:'IAM denied this application role change. Check the deployment guide and existing runtime role before escalating the specific missing permission.',
  ROLE_CONFLICT:'The existing role has different ownership or configuration. Leave it intact and verify the service, role name and deployment record.',
});
