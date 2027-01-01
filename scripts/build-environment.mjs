// Build a self-contained local preview or staging upload directory.
// Explicit allowlist; no examination fixtures, reports, repository history or tests.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const environment = process.argv[2];
if (!['development', 'staging'].includes(environment)) {
  console.error('Usage: node scripts/build-environment.mjs development|staging');
  process.exit(2);
}

function git(...args) {
  return execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
}
const commit = git('rev-parse', 'HEAD');
const lastUpdatedAt = git('show', '-s', '--format=%cI', 'HEAD');
const dirty = !!git('status', '--porcelain', '--untracked-files=all');
const builtAt = new Date().toISOString();
const release = {environment, commit, lastUpdatedAt, builtAt, dirty, deployedAt: null};

const allowlist = [
  'index.html',
  'assets/aqp-env.js',
  'assets/aqp-banner.js',
  'assets/vendor/xlsx.full.min.js',
  'assets/vendor/jszip.min.js',
  'assets/vendor/JSZip-LICENSE.txt',
  'assets/vendor/SheetJS-LICENSE.txt',
  'THIRD_PARTY_NOTICES.md'
];

const distRoot = path.join(root, 'dist');
fs.mkdirSync(distRoot, {recursive: true});
const output = fs.mkdtempSync(path.join(distRoot, environment + '-'));
for (const relative of allowlist) {
  const from = path.join(root, relative);
  if (!fs.existsSync(from)) throw new Error('Missing required deployment asset: ' + relative);
  const destination = path.join(output, relative);
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.copyFileSync(from, destination);
}

const htmlPath = path.join(output, 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');
const marker = '/* AQP_RELEASE_METADATA */ null';
if (!html.includes(marker)) throw new Error('AQP release-metadata injection marker missing');
html = html.replace(marker, JSON.stringify(release).replace(/</g, '\\u003c'));
fs.writeFileSync(htmlPath, html, 'utf8');
fs.writeFileSync(path.join(output, 'RELEASE_METADATA.json'),
  JSON.stringify(release, null, 2) + '\n', 'utf8');

console.log('AQP ' + environment.toUpperCase() + ' build prepared.');
console.log('Output: ' + output);
console.log('Commit: ' + commit);
console.log('Latest committed code change: ' + lastUpdatedAt);
console.log('Local uncommitted changes: ' + (dirty ? 'YES' : 'NO'));
console.log('Built: ' + builtAt);
if (environment === 'staging') {
  console.log('Deployment timestamp: UNAVAILABLE until a deployment is completed and verified.');
  console.log('Do NOT upload until all tests and security gates pass.');
}
