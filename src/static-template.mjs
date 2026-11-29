import { sourceFiles } from './project-source.mjs';

export const templateId = 'static-site-v1';
export const mediaTypes = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.csv': 'text/csv; charset=utf-8',
}));

// Also returned with failed build receipts so an already-running employee can recover.
export const buildContract = {
  template:templateId, runtime:'QuickJS', maxFiles:64, maxSourceBytes:65_536,
  entry:'public/index.html', publicExtensions:[...mediaTypes.keys()],
  imports:{relative:['.js','.mjs','.json'], helpers:['node:test','node:assert/strict']},
  tests:'Include at least one synchronous test in test/*.test.mjs or test/*.test.js. Import project logic or a pure HTML renderer using relative module paths. The test runtime has no node:fs, filesystem, npm dependencies, DOM or network.',
  build:'Commit the public files directly, or export a synchronous default function from build.mjs returning an array of {path,content} under public/. Only public files are published.',
  exampleFiles:[
    {path:'build.mjs',content:`export default function build() {
  return [{path:'public/index.html', content:'<!doctype html><title>Example</title><main><h1>Example</h1></main>'}];
}`},
    {path:'test/home.test.mjs',content:`import test from 'node:test';
import assert from 'node:assert/strict';
import build from '../build.mjs';
test('home page renders its heading', () => {
  const home = build().find(file => file.path === 'public/index.html');
  assert.ok(home.content.includes('<h1>Example</h1>'));
});`},
  ],
  repair:'Read project.get and the current project.snapshot. Keep the project and task, commit the corrected files with the latest handoff SHA as baseSha, then build the returned SHA. A new commit job produces a new branch and PR. Use its returned URLs.',
};

export function publicFiles(files) {
  const result = sourceFiles(files).filter(file => file.path.startsWith('public/'));
  if (!result.some(file => file.path === 'public/index.html') ||
      result.some(file => !mediaTypes.has(file.path.slice(file.path.lastIndexOf('.'))))) {
    throw new Error('invalid_public_files');
  }
  if (Buffer.byteLength(JSON.stringify(result))>230_000) throw new Error('invalid_public_files');
  return result;
}

export const buildReasons = new Set(['invalid_source', 'invalid_public_files', 'invalid_module',
  'build_failed', 'missing_tests', 'test_failed', 'time_limit', 'invalid_result']);

export function validateReport(report) {
  if (report?.status === 'failed' && buildReasons.has(report.reason)) {
    return { status: 'failed', testsPassed: 0, reason: report.reason };
  }
  if (report?.status !== 'passed' || !Number.isInteger(report.testsPassed) ||
      report.testsPassed < 1 || report.testsPassed > 1024) throw new Error('Invalid executor report.');
  return { status: 'passed', testsPassed: report.testsPassed, files: publicFiles(report.files) };
}
