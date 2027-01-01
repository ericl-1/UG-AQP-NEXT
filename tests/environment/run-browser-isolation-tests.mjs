// Browser-level environment isolation smoke test, using ONLY synthetic content.
// All HTTP(S) requests are fulfilled from the local Phase 2 checkout.
// Production and staging hostnames are simulated in a fresh, isolated browser
// context; this test never contacts or changes either live website.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const files = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['assets/aqp-env.js', 'text/javascript'],
  ['assets/aqp-banner.js', 'text/javascript'],
  ['assets/vendor/xlsx.full.min.js', 'text/javascript'],
  ['assets/vendor/jszip.min.js', 'text/javascript'],
]);
const cases = [
  {
    name: 'development', url: 'http://localhost:47821/index.html',
    prefix: 'DEV_', draftKey: 'aqp-development::aqp-draft',
    titlePrefix: '[DEV] ', banner: 'DEVELOPMENT',
  },
  {
    name: 'staging', url: 'https://aqp-staging.pages.dev/',
    prefix: 'STAGING_', draftKey: 'aqp-staging::aqp-draft',
    titlePrefix: '[STAGING] ', banner: 'STAGING',
  },
  {
    name: 'production', url: 'https://ericl-1.github.io/UG-AQP-NEXT/',
    prefix: '', draftKey: 'aqp-draft',
    titlePrefix: '', banner: null,
  },
];
const allowedHosts = new Set(['localhost', 'aqp-staging.pages.dev', 'ericl-1.github.io']);
let browser;
try {
  browser = await chromium.launch({headless: true, channel: 'chrome'});
  const context = await browser.newContext({acceptDownloads: true, serviceWorkers: 'block'});
  let preventedRequests = 0;
  let fulfilledRequests = 0;
  await context.route('**/*', async route => {
    const address = new URL(route.request().url());
    if (!allowedHosts.has(address.hostname)) {
      preventedRequests++;
      await route.abort('blockedbyclient');
      return;
    }
    const relative = address.hostname === 'ericl-1.github.io'
      ? address.pathname.replace(/^\/UG-AQP-NEXT\//, '')
      : address.pathname.replace(/^\//, '');
    const filename = relative || 'index.html';
    if (!files.has(filename)) {
      preventedRequests++;
      await route.abort('blockedbyclient');
      return;
    }
    fulfilledRequests++;
    await route.fulfill({
      status: 200, contentType: files.get(filename),
      body: await fs.readFile(path.join(root, filename)),
    });
  });

  const pages = [];
  const templateBytes = [];
  for (const c of cases) {
    const page = await context.newPage();
    pages.push(page);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(c.url, {waitUntil: 'load'});
    await page.waitForFunction(() => typeof AQPEnv !== 'undefined' && typeof APP_VERSION !== 'undefined');

    const snapshot = await page.evaluate(() => {
      const banner = document.getElementById('aqp-environment-banner');
      const initialTitle = document.title;
      const env = AQPEnv;
      const titleBase = 'Synthetic item analysis — AQP';
      env.setTitle(titleBase);
      const dynamicTitle = document.title;
      const rawKeys = Object.keys(localStorage);
      return {
        environment: env.name, title: initialTitle, dynamicTitle,
        bannerHidden: banner.hidden, bannerText: banner.innerText || '',
        rawKeys,
      };
    });
    assert.equal(snapshot.environment, c.name, c.url);
    assert.ok(snapshot.title.startsWith(c.titlePrefix), c.name + ' initial tab title');
    assert.equal(snapshot.dynamicTitle, c.titlePrefix + 'Synthetic item analysis — AQP');
    assert.equal(snapshot.bannerHidden, !c.banner, c.name + ' banner visibility');
    if (c.banner) {
      assert.match(snapshot.bannerText, new RegExp(c.banner));
      assert.match(snapshot.bannerText, /Synthetic test data only/);
    }
    assert.deepEqual(pageErrors, [], c.name + ' page errors');

    // Test real browser localStorage, via the same API used by AQP.
    const syntheticValue = JSON.stringify({synthetic: true, origin: c.name});
    const stored = await page.evaluate(value => {
      AQPEnv.storage.setItem('aqp-draft', value);
      applyTheme('elentra');
      applyAppearance('dark');
      return {
        raw: localStorage.getItem(AQPEnv.storageKey('aqp-draft')),
        productionKey: localStorage.getItem('aqp-draft'),
        savedTheme: AQPEnv.storage.getItem('ugme-theme'),
        savedAppearance: AQPEnv.storage.getItem('ugme-appearance'),
        allKeys: Object.keys(localStorage),
      };
    }, syntheticValue);
    assert.equal(stored.raw, syntheticValue);
    assert.equal(stored.productionKey, c.name === 'production' ? syntheticValue : null);
    assert.equal(stored.savedTheme, 'elentra');
    assert.equal(stored.savedAppearance, 'dark');
    assert.ok(stored.allKeys.includes(c.draftKey));
    assert.ok(!stored.allKeys.includes(c.name === 'production' ? 'aqp-development::aqp-draft' : 'aqp-draft'));

    await page.reload({waitUntil: 'load'});
    const restored = await page.evaluate(() => ({
      raw: AQPEnv.storage.getItem('aqp-draft'),
      theme: AQPEnv.storage.getItem('ugme-theme'),
      appearance: AQPEnv.storage.getItem('ugme-appearance'),
    }));
    assert.equal(restored.raw, syntheticValue, c.name + ' draft survives reload');
    assert.equal(restored.theme, 'elentra', c.name + ' theme survives reload');
    assert.equal(restored.appearance, 'dark', c.name + ' appearance survives reload');

    // Verify an actual download is prefixed but its binary payload is intact.
    const waiting = page.waitForEvent('download', {timeout: 30000});
    await page.evaluate(() => downloadTemplate('results'));
    const download = await waiting;
    assert.equal(download.suggestedFilename(), c.prefix + 'UGME_Template_Results.xlsx');
    const buffer = await fs.readFile(await download.path());
    templateBytes.push(buffer);
  }

  // Using the same browser context proves distinct actual origins do not
  // overwrite each other's drafts and appearance preferences.
  for (let index = 0; index < cases.length; index++) {
    const page = pages[index], c = cases[index];
    const state = await page.evaluate(() => ({
      draft: AQPEnv.storage.getItem('aqp-draft'),
      keys: Object.keys(localStorage),
    }));
    assert.equal(JSON.parse(state.draft).origin, c.name);
    assert.ok(state.keys.includes(c.draftKey));
    for (const other of cases) if (other.name !== c.name) {
      assert.ok(!state.keys.includes(other.draftKey),
        c.name + ' unexpectedly contains ' + other.name + ' draft');
    }
  }
  assert.deepEqual(templateBytes[0], templateBytes[1], 'development/staging template bytes');
  assert.deepEqual(templateBytes[1], templateBytes[2], 'staging/production template bytes');
  assert.equal(preventedRequests, 0, 'Unexpected request was blocked (possible unsupported asset or network attempt)');
  assert.ok(fulfilledRequests >= 12, 'Expected all application assets to be served locally');
  console.log('PASS: browser runtime environment identification, banner/title, independent drafts and preferences, reload persistence, export filenames and binary identity.');
  console.log('PASS: production/staging hosts simulated with local files only; no live site accessed or modified.');
} finally {
  if (browser) await browser.close();
}
