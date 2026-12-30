#!/usr/bin/env node
if (!process.argv[2] || ['help','--help'].includes(process.argv[2])) {
  console.log('employee-inbox summary | list | read MESSAGE_ID (read-only, personal pending deliveries)');
} else {
  process.argv.splice(2,0,'inbox');
  await import('./workspace.mjs');
}
