// Only these messages can cross the employee API boundary.
export const ecsDiagnostics = Object.freeze({
  ECS_INPUT: 'For deregister supply only the exact taskDefinitionArn with its revision. For create or update include prefixed cluster and service names, taskDefinitionArn, desiredCount, subnets and securityGroups. Supply commit, branch and author on create. Include all three load balancer fields together.',
  ECS_NETWORK: 'Use explicitly tagged subnets and security groups from one owned application VPC.',
  ECS_TARGET: 'Check the owned IP target group, attached load balancer, VPC and task container port.',
  ECS_TASK: 'Use an exact tagged FARGATE revision with awsvpc networking and application ECS roles. Deploy only active revisions.',
  ECS_SERVICE: 'Verify the active application cluster and service ownership. Update only an existing Fargate service.',
  ECS_READ: 'A required AWS resource could not be verified. No change was submitted. Check resource IDs and availability.',
  ECS_REFERENCES: 'The project service and task inventory could not be verified. No revision was deregistered.',
  ECS_IN_USE: 'A project service, deployment or task still references this revision. Move or retire it before deregistering.',
  ECS_DEREGISTER_UNKNOWN: 'Deregistration could not be confirmed. Verify this exact revision in the inactive inventory before retrying.',
  ECS_DENIED: 'AWS denied the ECS deployment or a dependency check. Check permissions and resource ownership.',
  ECS_UNKNOWN: 'The service change could not be confirmed. Inspect DescribeServices and reconcile the deployment before retrying.',
});
