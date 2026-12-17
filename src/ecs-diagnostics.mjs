// Only these messages can cross the employee API boundary.
export const ecsDiagnostics = Object.freeze({
  ECS_INPUT: 'Use create or update with prefixed cluster and service names, an exact task revision ARN, desiredCount, subnets and securityGroups. Supply commit, branch and author on create. Include all three load balancer fields together.',
  ECS_NETWORK: 'Use explicitly tagged subnets and security groups from one owned application VPC.',
  ECS_TARGET: 'Check the owned IP target group, attached load balancer, VPC and task container port.',
  ECS_TASK: 'Use a tagged, active FARGATE revision with awsvpc networking and application ECS roles.',
  ECS_SERVICE: 'Verify the active application cluster and service ownership. Update only an existing Fargate service.',
  ECS_READ: 'A required AWS resource could not be verified. No service change was submitted. Check resource IDs and availability.',
  ECS_DENIED: 'AWS denied the ECS deployment or a dependency check. Check permissions and resource ownership.',
  ECS_UNKNOWN: 'The service change could not be confirmed. Inspect DescribeServices and reconcile the deployment before retrying.',
});
