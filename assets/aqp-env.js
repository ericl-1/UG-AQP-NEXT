/* AQP environment boundary. No network calls or examination data processing.
 * Classification comes from the actual URL, never from release metadata.
 * Unknown origins fail closed into a visibly non-production environment.
 */
(function (root) {
  'use strict';

  function detect(location) {
    var protocol = String(location.protocol || '').toLowerCase();
    var host = String(location.hostname || '').toLowerCase();
    var path = String(location.pathname || '');
    if (protocol === 'file:') return 'development';
    if (protocol !== 'http:' && protocol !== 'https:') return 'unverified';
    if (host === 'aqp-staging.pages.dev' || host.endsWith('.aqp-staging.pages.dev')) return 'staging';
    if (host === 'ericl-1.github.io' && /^\/UG-AQP-NEXT(?:\/(?:index\.html)?)?$/i.test(path)) return 'production';
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' ||
        host.endsWith('.localhost')) return 'development';
    return 'unverified';
  }

  var environment = detect(root.location || {});
  var production = environment === 'production';
  var labels = {
    development: 'DEVELOPMENT',
    staging: 'STAGING',
    production: 'PRODUCTION',
    unverified: 'UNVERIFIED LOCATION'
  };
  var prefixes = {
    development: 'DEV_',
    staging: 'STAGING_',
    production: '',
    unverified: 'DEV_'
  };
  var titlePrefixes = {
    development: '[DEV] ',
    staging: '[STAGING] ',
    production: '',
    unverified: '[UNVERIFIED] '
  };
  var namespace = {
    development: 'aqp-development::',
    staging: 'aqp-staging::',
    production: '',
    unverified: 'aqp-unverified::'
  };

  function storageKey(key) {
    return namespace[environment] + String(key);
  }
  function getStorage() {
    // Direct-file and privacy-restricted browsers may disable localStorage.
    try { return root.localStorage || null; } catch (_) { return null; }
  }
  var storage = {
    getItem: function (key) {
      var s = getStorage();
      return s ? s.getItem(storageKey(key)) : null;
    },
    setItem: function (key, value) {
      var s = getStorage();
      if (!s) throw new Error('Local browser storage is unavailable.');
      s.setItem(storageKey(key), String(value));
    },
    removeItem: function (key) {
      var s = getStorage();
      if (s) s.removeItem(storageKey(key));
    }
  };

  function exportFilename(filename) {
    var name = String(filename);
    if (production) return name;
    // Avoid duplicate or stale environment markers on non-production exports.
    return prefixes[environment] + name.replace(/^(?:(?:DEV|STAGING)_)+/i, '');
  }

  function decorateTitle(title) {
    var core = String(title).replace(/^\[(?:DEV|STAGING|UNVERIFIED)\]\s*/i, '');
    return titlePrefixes[environment] + core;
  }

  function setTitle(title) {
    if (root.document) root.document.title = decorateTitle(title);
  }

  function formatEasternTime(value) {
    if (!value) return 'Unavailable';
    var date = new Date(value);
    if (isNaN(date.getTime())) return 'Unavailable';
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Toronto', year: 'numeric', month: 'short',
      day: 'numeric', hour: 'numeric', minute: '2-digit',
      timeZoneName: 'short'
    }).format(date);
  }

  root.AQPEnv = Object.freeze({
    detect: detect,
    name: environment,
    label: labels[environment],
    isProduction: production,
    isVerifiedLocation: environment !== 'unverified',
    prefix: prefixes[environment],
    storageKey: storageKey,
    storage: Object.freeze(storage),
    exportFilename: exportFilename,
    decorateTitle: decorateTitle,
    setTitle: setTitle,
    formatEasternTime: formatEasternTime
  });
})(typeof window === 'undefined' ? this : window);
