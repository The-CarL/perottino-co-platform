import { managedPolicy, projectDeploymentAccess } from './project-permissions.mjs';
import { projectEcsBrokerStatements } from './project-compute.mjs';
import { projectMappingBrokerStatements } from './project-events.mjs';

// These APIs need to check multiple endpoints together. Only the employee API
// role receives the grants. Staging re-derives each document from the destination
// and verifies its hash and scope before CloudFormation can attach it.
export function employeeApiPolicies(options) {
  const project = { ...options, ...projectDeploymentAccess(options) };
  return [
    managedPolicy(options, 'service-placement', projectEcsBrokerStatements(project)),
    managedPolicy(options, 'queue-integration', projectMappingBrokerStatements(project)),
  ];
}
