import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('../../', import.meta.url);
const html = fs.readFileSync(new URL('index.html', root), 'utf8');
const envSource = fs.readFileSync(new URL('assets/aqp-env.js', root), 'utf8');
const bannerSource = fs.readFileSync(new URL('assets/aqp-banner.js', root), 'utf8');

assert.match(html, /<script src="assets\/aqp-env\.js"><\/script>/);
assert.match(html, /<script src="assets\/aqp-banner\.js"><\/script>/);
assert.match(html, /id="aqp-environment-banner" hidden/);
assert.match(html, /if \(!AQPEnv\.isProduction\) AQPEnv\.setTitle\('AQP Next'\)/);
assert.match(html, /AQPEnv\.setTitle\(tabTitle \+ ' — AQP'\)/);
assert.match(html, /@media print\s*\{#aqp-environment-banner\{display:none!important\}\}/);
assert.match(html, /var pdfWindowTitle = AQPEnv\.exportFilename\(/,
  'Printed PDF title must use the same filename boundary as downloads');
assert.match(html, /connect-src 'none'/);
assert.match(html, /form-action 'none'/);
assert.equal((html.match(/\b(?:window\.)?localStorage\s*\./g) || []).length, 0,
  'Application must not bypass namespaced storage');
assert.equal((html.match(/AQPEnv\.storage\.(?:getItem|setItem|removeItem)\(/g) || []).length, 19);
const downloads = (html.match(/\.download\s*=/g) || []).length;
const decorated = (html.match(/\.download\s*=\s*AQPEnv\.exportFilename\(/g) || []).length;
assert.equal(downloads, 10, 'Review new download call sites when this count changes');
assert.equal(decorated, downloads, 'All downloadable filenames must go through the boundary');

function element(tag) {
  return {
    tag, className: '', textContent: '', hidden: true, children: [], attributes: {},
    appendChild(child) { this.children.push(child); },
    setAttribute(name, value) { this.attributes[name] = value; }
  };
}
function render(address, meta) {
  const url = new URL(address), banner = element('div');
  const doc = {
    title: 'AQP — Assessment Quality Platform',
    createElement: element,
    getElementById(id) { return id === 'aqp-environment-banner' ? banner : null; }
  };
  const window = {
    location: {protocol: url.protocol, hostname: url.hostname, pathname: url.pathname},
    document: doc,
    AQP_RELEASE: meta,
    localStorage: {getItem: () => null, setItem: () => {}, removeItem: () => {}}
  };
  const ctx = {window, Intl, Date, APP_VERSION: '1.0.0-beta.1'};
  vm.runInNewContext(envSource, ctx);
  vm.runInNewContext(bannerSource, ctx);
  return {banner, environment: window.AQPEnv, text: banner.children.flatMap(n => n.children.map(c => c.textContent)).join(' | ')};
}
const syntheticMeta = {
  commit: '0123456789abcdef0123456789abcdef01234567',
  lastUpdatedAt: '2027-01-01T16:00:00Z',
  builtAt: '2027-01-01T16:30:00Z',
  deployedAt: '2027-01-01T17:00:00Z',
  dirty: true
};
const dev = render('file:///tmp/aqp/index.html', syntheticMeta);
assert.equal(dev.banner.hidden, false);
assert.match(dev.text, /DEVELOPMENT/);
assert.match(dev.text, /Synthetic test data only/);
assert.match(dev.text, /Uncommitted: Yes/);
assert.match(dev.text, /EST/);
const stage = render('https://abcd.aqp-staging.pages.dev/', syntheticMeta);
assert.equal(stage.banner.hidden, false);
assert.match(stage.text, /STAGING/);
assert.match(stage.text, /Code updated: .*EST/);
assert.match(stage.text, /Deployed: /);
assert.doesNotMatch(stage.text, /Uncommitted:/);
const prod = render('https://ericl-1.github.io/UG-AQP-NEXT/', syntheticMeta);
assert.equal(prod.banner.hidden, true);
assert.equal(prod.banner.children.length, 0);
const unknown = render('https://unapproved.example/', null);
assert.equal(unknown.banner.hidden, false);
assert.match(unknown.text, /UNVERIFIED LOCATION/);
assert.match(unknown.text, /Unavailable/);
console.log('Environment integration: storage/export/title/print contracts and four banner scenarios passed.');
