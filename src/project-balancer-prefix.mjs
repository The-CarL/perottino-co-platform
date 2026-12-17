import { createHash } from 'node:crypto';

// Load balancers and target groups have a 32-character name limit. Keep 15
// characters for the app suffix and share one prefix across IAM and ECS.
export function projectBalancerPrefix({ account, region, scope, prefix }) {
  const readable = typeof prefix === 'string' && prefix.length <= 32 + '-app-'.length &&
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-app-$/.test(prefix);
  if (typeof account !== 'string' || !/^\d{12}$/.test(account) ||
      typeof region !== 'string' || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) ||
      typeof scope !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,31}$/.test(scope) ||
      (!readable && (prefix !== 'factory-' + scope + '-r-work-' || prefix.length >= 64))) {
    throw new Error('Invalid project load balancer namespace');
  }
  const installation = createHash('sha256').update([account, region, scope, prefix].join('/')).digest('hex');
  return 'app-' + installation.slice(0, 12) + '-';
}
