#!/usr/bin/env node
// Use the same private connection as employee-inbox and the local test tools.
process.argv.splice(2,0,'company');
await import('./workspace.mjs');
