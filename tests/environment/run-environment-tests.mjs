// Environment boundary tests. Run: node tests/environment/run-environment-tests.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../assets/aqp-env.js', import.meta.url), 'utf8');

function instantiate(url) {
  const address = new URL(url);
  const contents = new Map();
  const storage = {
    getItem: key => contents.has(key) ? contents.get(key) : null,
    setItem: (key, value) => contents.set(key, String(value)),
    removeItem: key => contents.delete(key)
  };
  const window = {
    location: {
      protocol: address.protocol,
      hostname: address.hostname,
      pathname: address.pathname
    },
    document: {title: 'AQP — Assessment Quality Platform'},
    localStorage: storage
  };
  vm.runInNewContext(source, {window, Intl, Date});
  return {env: window.AQPEnv, window, contents};
}

const cases = [
  ['https://ericl-1.github.io/UG-AQP-NEXT/', 'production', '', 'aqp-draft'],
  ['https://ericl-1.github.io/UG-AQP-NEXT/index.html', 'production', '', 'aqp-draft'],
  ['https://aqp-staging.pages.dev/', 'staging', 'STAGING_', 'aqp-staging::aqp-draft'],
  ['https://3326d070.aqp-staging.pages.dev/', 'staging', 'STAGING_', 'aqp-staging::aqp-draft'],
  ['http://localhost:8000/', 'development', 'DEV_', 'aqp-development::aqp-draft'],
  ['http://127.0.0.1:5500/', 'development', 'DEV_', 'aqp-development::aqp-draft'],
  ['file:///Users/test/AQP/index.html', 'development', 'DEV_', 'aqp-development::aqp-draft'],
  ['https://ericl-1.github.io/other/', 'unverified', 'DEV_', 'aqp-unverified::aqp-draft'],
  ['https://example.com/UG-AQP-NEXT/', 'unverified', 'DEV_', 'aqp-unverified::aqp-draft'],
  ['https://aqp-staging.pages.dev.attacker.example/', 'unverified', 'DEV_', 'aqp-unverified::aqp-draft']
];
for (const [url, kind, prefix, draftKey] of cases) {
  const {env, contents, window} = instantiate(url);
  assert.equal(env.name, kind, url);
  assert.equal(env.prefix, prefix, url);
  assert.equal(env.storageKey('aqp-draft'), draftKey, url);
  env.storage.setItem('aqp-draft', 'synthetic-only');
  assert.equal(contents.get(draftKey), 'synthetic-only');
  assert.equal(env.storage.getItem('aqp-draft'), 'synthetic-only');
  env.storage.removeItem('aqp-draft');
  assert.equal(contents.has(draftKey), false);
  assert.equal(env.exportFilename('MCQ_Item_Analysis_2027-01-01.docx'),
               prefix + 'MCQ_Item_Analysis_2027-01-01.docx');
  assert.equal(env.exportFilename('STAGING_DEV_Report.xlsx'), kind === 'production' ? 'STAGING_DEV_Report.xlsx' : prefix + 'Report.xlsx');
  if (kind === 'production') {
    assert.equal(env.decorateTitle('MCQ Results — AQP'), 'MCQ Results — AQP');
  } else {
    assert.notEqual(env.decorateTitle('MCQ Results — AQP'), 'MCQ Results — AQP');
    assert.equal(env.exportFilename(env.exportFilename('report.csv')), prefix + 'report.csv');
  }
  env.setTitle('Results — AQP');
  assert.equal(window.document.title, env.decorateTitle('Results — AQP'));
}
const {env: formatter} = instantiate('file:///tmp/index.html');
assert.match(formatter.formatEasternTime('2027-01-01T16:00:00Z'), /EST/);
assert.match(formatter.formatEasternTime('2027-07-01T16:00:00Z'), /EDT/);
assert.equal(formatter.formatEasternTime(null), 'Unavailable');
console.log('Environment boundary: ' + cases.length + ' URL scenarios and storage/title/export/date assertions passed.');
