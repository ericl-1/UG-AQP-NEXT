// Test actual AQP draft recovery and cross-environment portable backup with
// built-in synthetic demonstration data. Entire browser is isolated: no live
// production/staging website is contacted and no operational data is used.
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
  ['assets/vendor/jszip.min.js', 'text/javascript']
]);
let browser;
try {
  browser = await chromium.launch({headless: true, channel: 'chrome'});
  const context = await browser.newContext({acceptDownloads: true, serviceWorkers: 'block'});
  let externalRequestCount = 0;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!['ericl-1.github.io', 'aqp-staging.pages.dev', 'localhost'].includes(url.hostname)) {
      externalRequestCount++;
      await route.abort('blockedbyclient');
      return;
    }
    const relative = url.hostname === 'ericl-1.github.io'
      ? url.pathname.replace(/^\/UG-AQP-NEXT\//, '')
      : url.pathname.replace(/^\//, '');
    const filename = relative || 'index.html';
    if (!files.has(filename)) {
      externalRequestCount++;
      await route.abort('blockedbyclient');
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: files.get(filename),
      body: await fs.readFile(path.join(root, filename))
    });
  });
  const production = await context.newPage();
  const staging = await context.newPage();
  const development = await context.newPage();
  const errors = [];
  for (const page of [production, staging, development]) {
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', async dialog => {errors.push('Unexpected dialog: ' + dialog.message()); await dialog.dismiss();});
  }
  await production.goto('https://ericl-1.github.io/UG-AQP-NEXT/', {waitUntil:'load'});
  await staging.goto('https://aqp-staging.pages.dev/', {waitUntil:'load'});
  await development.goto('http://localhost:47821/index.html', {waitUntil:'load'});

  // Legacy production storage names have no environment prefix.
  const original = await production.evaluate(() => {
    loadDemonstrationSession(true);
    saveSession();
    const raw = localStorage.getItem('aqp-draft');
    const parsed = JSON.parse(raw || 'null');
    return {raw, title: parsed?.fields?.examTitle, count: parsed?.G?._lastN,
      noNewProductionDraftKey: !localStorage.getItem('aqp-development::aqp-draft') &&
        !localStorage.getItem('aqp-staging::aqp-draft')};
  });
  assert.equal(original.title, 'AQP Synthetic Demonstration Exam');
  assert.equal(original.count, 180);
  assert.ok(original.noNewProductionDraftKey);

  // An existing unprefixed production draft remains recoverable after reload.
  await production.reload({waitUntil:'load'});
  const restoredProduction = await production.evaluate(() => {
    checkForDraft();
    const banner = document.getElementById('draft-resume-banner');
    const detected = banner?.style.display === 'block';
    resumeSession();
    return {detected, count: G._lastN, questions: G.nQ, title: document.getElementById('exam-title').value,
      sameDraft: !!localStorage.getItem('aqp-draft')};
  });
  assert.equal(restoredProduction.detected, true);
  assert.equal(restoredProduction.count, 180);
  assert.equal(restoredProduction.questions, 70);
  assert.equal(restoredProduction.title, 'AQP Synthetic Demonstration Exam');
  assert.equal(restoredProduction.sameDraft, true);

  // Staging/development do not discover or alter the production draft.
  for (const [page, prefix] of [[staging, 'aqp-staging::'], [development, 'aqp-development::']]) {
    const before = await page.evaluate(() => ({
      draft: AQPEnv.storage.getItem('aqp-draft'),
      originalKey: localStorage.getItem('aqp-draft'),
      bannerVisible: document.getElementById('draft-resume-banner')?.style.display === 'block'
    }));
    assert.equal(before.draft, null);
    assert.equal(before.originalKey, null);
    assert.equal(before.bannerVisible, false);
    assert.notEqual(await page.evaluate(() => AQPEnv.storageKey('aqp-draft')), 'aqp-draft');
    assert.equal(await page.evaluate(() => AQPEnv.storageKey('aqp-draft')), prefix + 'aqp-draft');
  }

  // A *deliberate* portable backup can be transferred to staging without
  // changing the original production draft or its stored schema.
  const waiting = production.waitForEvent('download', {timeout:30000});
  await production.evaluate(() => exportPortableSession());
  const downloaded = await waiting;
  assert.ok(downloaded.suggestedFilename().endsWith('_aqp-backup.json'));
  assert.ok(!downloaded.suggestedFilename().startsWith('DEV_'));
  assert.ok(!downloaded.suggestedFilename().startsWith('STAGING_'));
  const backup = JSON.parse(await fs.readFile(await downloaded.path(), 'utf8'));
  assert.equal(backup.fileType, 'aqp-portable-session');
  assert.equal(backup.schemaVersion, 1);
  assert.equal(backup.session.G._lastN, 180);
  assert.equal(backup.privacy.studentIdentifiersIncluded, false);

  const imported = await staging.evaluate(data => {
    importPortableSessionObject(data);
    return {
      count:G._lastN, questions:G.nQ, isDemo:G._isDemo,
      title:document.getElementById('exam-title').value,
      saved: !!localStorage.getItem('aqp-staging::aqp-draft'),
      productionKey:localStorage.getItem('aqp-draft')
    };
  }, backup);
  assert.equal(imported.count, 180);
  assert.equal(imported.questions, 70);
  assert.equal(imported.title, original.title);
  assert.equal(imported.isDemo, true);
  assert.equal(imported.saved, true);
  assert.equal(imported.productionKey, null);

  const stagingDownload = staging.waitForEvent('download', {timeout:30000});
  await staging.evaluate(() => exportPortableSession());
  const downloadedAgain = await stagingDownload;
  assert.ok(downloadedAgain.suggestedFilename().startsWith('STAGING_'));
  const stagingBackup = JSON.parse(await fs.readFile(await downloadedAgain.path(), 'utf8'));
  assert.equal(stagingBackup.fileType, backup.fileType);
  assert.equal(stagingBackup.schemaVersion, backup.schemaVersion);
  assert.equal(stagingBackup.session.G._lastN, backup.session.G._lastN);

  const prodStillSafe = await production.evaluate(() => ({
    draftPresent:!!localStorage.getItem('aqp-draft'),
    count:G._lastN,
    key: AQPEnv.storageKey('aqp-draft')
  }));
  assert.equal(prodStillSafe.draftPresent, true);
  assert.equal(prodStillSafe.count, 180);
  assert.equal(prodStillSafe.key, 'aqp-draft');
  assert.equal(externalRequestCount, 0);
  assert.deepEqual(errors, []);

  console.log('PASS: legacy production draft recovery and same-key compatibility on real browser runtime.');
  console.log('PASS: simulated development/staging cannot read production drafts; deliberate JSON backup round-trip to staging succeeds.');
  console.log('PASS: production filenames unchanged, STAGING_ backup prefix, and no live or external requests.');
} finally {
  if (browser) await browser.close();
}
