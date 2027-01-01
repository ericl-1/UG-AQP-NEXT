/* Phase 2 environment identification: presentation only; no examination data. */
(function (root) {
  'use strict';
  var env = root.AQPEnv;
  var banner = root.document && root.document.getElementById('aqp-environment-banner');
  if (!env || !banner || env.isProduction) return;

  var release = root.AQP_RELEASE || {};
  var available = function (value) { return value == null || value === '' ? 'Unavailable' : String(value); };
  function add(parent, className, text) {
    var node = root.document.createElement('span');
    node.className = className;
    node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  banner.className = 'aqp-environment-banner';
  banner.setAttribute('role', 'note');
  banner.setAttribute('aria-label', env.label + ' environment: synthetic data only');
  banner.setAttribute('data-environment', env.name);

  var primary = root.document.createElement('div');
  primary.className = 'aqp-environment-primary';
  add(primary, 'aqp-environment-label', env.label);
  add(primary, 'aqp-environment-warning', 'Synthetic test data only');
  banner.appendChild(primary);

  var meta = root.document.createElement('div');
  meta.className = 'aqp-environment-meta';
  var version = typeof APP_VERSION === 'string' ? APP_VERSION : release.version;
  add(meta, 'aqp-env-meta-item', 'v' + available(version));
  add(meta, 'aqp-env-meta-item', 'Commit: ' + available(release.commit ? String(release.commit).slice(0, 12) : null));

  if (env.name === 'staging') {
    // The committed code date is known at build time; the Cloudflare deployment
    // completion time is not, so never substitute the build time for deployment.
    add(meta, 'aqp-env-meta-item', 'Code updated: ' + env.formatEasternTime(release.lastUpdatedAt));
    add(meta, 'aqp-env-meta-item', 'Deployed: ' + env.formatEasternTime(release.deployedAt));
    if (!release.deployedAt && release.builtAt) {
      add(meta, 'aqp-env-meta-item', 'Candidate built: ' + env.formatEasternTime(release.builtAt));
    }
  } else {
    add(meta, 'aqp-env-meta-item', 'Updated: ' + env.formatEasternTime(release.lastUpdatedAt));
    add(meta, 'aqp-env-meta-item', 'Local build: ' + env.formatEasternTime(release.builtAt));
    add(meta, 'aqp-env-meta-item', 'Uncommitted: ' +
      (release.dirty === true ? 'Yes' : release.dirty === false ? 'No' : 'Unavailable'));
  }
  banner.appendChild(meta);
  banner.hidden = false;
})(window);
