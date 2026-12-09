// Background service worker for Raindrop.io bookmarks sync

// E2E encrypted bookmark backup/sync (Cloudflare R2). Loads FolioCrypto +
// FolioCloudSync into the worker scope; the options "Cloud Backup" tab drives
// these via chrome.runtime messages (action: 'cloudBackup.*').
// Classic scripts share one global scope, and their top-level code runs in this order:
// libraries first, then the sync engine, the message router, then the feature modules.
importScripts('crypto.js', 'ext-backup.js', 'sync-engine.js', 'chrome-adapter.js', 'cloud-sync.js', 'license.js', 'ai-manager.js',
  'bg-raindrop.js', 'bg-router.js', 'bg-omnibox.js', 'bg-backup.js', 'bg-deadlinks.js', 'bg-trash.js', 'bg-rules.js');
