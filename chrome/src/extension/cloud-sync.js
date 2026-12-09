// Folio cloud sync — Chrome wiring.
//
// The engine itself (GUID mapping, signature adoption, 3-way merge, conflict
// retry, blob v2 / profiles) lives in sync-engine.js and is browser-independent;
// chrome-adapter.js is the chrome.bookmarks side. This file only plugs the two
// together so the rest of the extension keeps using self.FolioCloudSync as before.
//
// Load order (importScripts): crypto.js, ext-backup.js, sync-engine.js,
// chrome-adapter.js, cloud-sync.js.

(function (root) {
  'use strict';

  root.FolioCloudSync = root.FolioSyncEngine.create({
    crypto: root.FolioCrypto,
    ext: root.FolioExtBackup || null,
    adapter: root.FolioChromeAdapter,
    storage: {
      get: (keys) => chrome.storage.local.get(keys),
      set: (obj) => chrome.storage.local.set(obj),
      remove: (keys) => chrome.storage.local.remove(keys),
    },
  });
})(typeof self !== 'undefined' ? self : this);
